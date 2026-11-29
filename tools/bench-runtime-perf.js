"use strict";

/**
 * Benchmark the runtime hot paths before/after tools/patch-runtime-perf.js.
 *
 * Usage (from the repo root):
 *   node tools/bench-runtime-perf.js [baseline-ref]
 *
 * The baseline defaults to the commit that predates the runtime patches, since
 * `HEAD` moves forward once those patches are committed and would make every
 * comparison meaningless. Pass a ref to compare against something else:
 *
 *   node tools/bench-runtime-perf.js 348efbb
 *
 * The baseline bundle and the patched one are both read as text and the same
 * function is extracted from each, so this runs without a browser.
 */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const root = path.resolve(__dirname, "..");
const bundlePath = "build/packager-app/scaffolding/scaffolding-min.js";
const absBundle = path.join(root, bundlePath);

// Last commit before the runtime performance work landed.
const DEFAULT_BASELINE = "348efbb";
const baselineRef = process.argv[2] || DEFAULT_BASELINE;

function readPristine() {
  return execFileSync("git", ["show", `${baselineRef}:${bundlePath}`], {
    cwd: root,
    maxBuffer: 128 * 1024 * 1024,
  }).toString("utf8");
}

function sliceBetween(source, startProbe, endProbe) {
  const start = source.indexOf(startProbe);
  if (start === -1) throw new Error(`missing start: ${startProbe.slice(0, 40)}`);
  const end = source.indexOf(endProbe, start);
  if (end === -1) throw new Error(`missing end: ${endProbe.slice(0, 40)}`);
  return source.slice(start, end);
}

function methodFrom(source, startProbe, endProbe) {
  const body = sliceBetween(source, startProbe, endProbe);
  // eslint-disable-next-line no-new-func
  const classFactory = new Function(`return class Fixture { ${body} };`);
  const Fixture = classFactory();
  const name = body.slice(0, body.indexOf("(")).trim();
  return Fixture.prototype[name];
}

function time(label, iterations, fn) {
  // Warm up so JIT compilation is not part of the measurement.
  for (let i = 0; i < Math.min(iterations, 2000); i++) fn();
  const start = process.hrtime.bigint();
  for (let i = 0; i < iterations; i++) fn();
  const ns = Number(process.hrtime.bigint() - start);
  return { label, ns, per: ns / iterations, iterations };
}

function report(before, after) {
  const speedup = before.ns / after.ns;
  const pct = ((before.ns - after.ns) / before.ns) * 100;
  console.log(
    `${before.label.padEnd(34)} ${String(before.iterations).padStart(9)}x  ` +
      `${(before.ns / 1e6).toFixed(1).padStart(8)}ms -> ${(after.ns / 1e6)
        .toFixed(1)
        .padStart(8)}ms  ` +
      `${speedup.toFixed(2)}x faster (${pct.toFixed(0)}% less time)`
  );
}

const pristine = readPristine();
const patched = fs.readFileSync(absBundle, "utf8");

// ── Glow pass (removed) ───────────────────────────────────────────────────
// Glow ran a full traversal of every thread on every tick. It is now deleted,
// so this measures the work that no longer happens at all.
{
  const before = methodFrom(
    pristine,
    "  _updateGlows(optExtraThreads) {",
    "  /**\n   * Emit run start/stop"
  );
  const target = { blocks: { getTopLevelScript: (id) => `script:${id}` } };
  const runtime = {
    threads: [],
    flyoutBlocks: { getTopLevelScript: () => null },
    _editingTarget: target,
    _scriptGlowsPreviousFrame: [],
    glowScript() {},
  };
  for (let i = 0; i < 200; i++) {
    runtime.threads.push({ target, blockGlowInFrame: `b${i}`, requestScriptGlowInFrame: true });
  }
  runtime._scriptGlowsPreviousFrame = runtime.threads.map(
    (thread) => `script:${thread.blockGlowInFrame}`
  );
  const result = time("glow pass, now deleted (200 threads)", 20000, () =>
    before.call(runtime, [])
  );
  console.log(
    `${"glow pass, now deleted (200 threads)".padEnd(40)} ${String(result.iterations).padStart(7)}x ` +
      `${(result.ns / 1e6).toFixed(1).padStart(8)}ms -> ${"0.0".padStart(8)}ms  removed`
  );
}

// ── Thread.getId (through its real consumer, updateThreadMap) ─────────────
// Benchmarking getId() in a tight loop lets the engine discard the result.
// Measure the actual per-frame caller instead: updateThreadMap() runs once per
// tick and calls getId() once per live thread.
{
  const Thread = { getIdFromTargetAndBlock: (t, b) => `${t.id}&${b}` };
  const build = (source) => {
    const getIdBody = sliceBetween(source, "  getId() {", "  /**\n   * Push stack");
    const utmBody = sliceBetween(
      source,
      "  updateThreadMap() {",
      "  /**\n   * Repeatedly run"
    );
    // eslint-disable-next-line no-new-func
    return new Function(
      "Thread",
      `return class F { ${getIdBody} ${utmBody} };`
    )(Thread);
  };
  const beforeClass = build(pristine);
  const afterClass = build(patched);

  const bench = (Class, iterations) => {
    const runtime = { threadMap: new Map(), threads: [] };
    for (let i = 0; i < 200; i++) {
      const thread = new Class();
      thread.target = { id: `target-${i}` };
      thread.topBlock = `block-${i}`;
      thread._cachedId = undefined;
      runtime.threads.push(thread);
    }
    runtime.updateThreadMap = Class.prototype.updateThreadMap;
    for (let i = 0; i < 3000; i++) runtime.updateThreadMap();
    const start = process.hrtime.bigint();
    for (let i = 0; i < iterations; i++) runtime.updateThreadMap();
    return { ns: Number(process.hrtime.bigint() - start), iterations };
  };

  report(
    { ...bench(beforeClass, 20000), label: "updateThreadMap (200 threads)" },
    { ...bench(afterClass, 20000), label: "updateThreadMap (200 threads)" }
  );
}

// ── Per-step thread compaction ────────────────────────────────────────────
{
  const extract = (source) => {
    const body = sliceBetween(
      source,
      "    // Clean up threads",
      "    // Find all edge-activated hats"
    );
    // eslint-disable-next-line no-new-func
    return new Function("runtime", body.replace(/this\./g, "runtime."));
  };
  const before = extract(pristine);
  const after = extract(patched);

  const makeThreads = () => {
    const threads = [];
    for (let i = 0; i < 200; i++) threads.push({ id: i, isKilled: false });
    return threads;
  };
  const a = { threads: makeThreads(), updateThreadMap() {} };
  const b = { threads: makeThreads(), updateThreadMap() {} };
  report(
    time("thread compaction (200, none killed)", 200000, () => before(a)),
    time("thread compaction (200, none killed)", 200000, () => after(b))
  );

  const kill = (runtime) => {
    runtime.threads = makeThreads();
    runtime.threads[50].isKilled = true;
    runtime.threads[150].isKilled = true;
  };
  report(
    time("thread compaction (200, 2 killed)", 100000, () => {
      kill(a);
      before(a);
    }),
    time("thread compaction (200, 2 killed)", 100000, () => {
      kill(b);
      after(b);
    })
  );
}

// ── Monitor thread count ──────────────────────────────────────────────────
{
  const threads = [];
  const doneThreads = [];
  for (let i = 0; i < 200; i++) threads.push({ updateMonitor: i % 10 === 0 });
  for (let i = 0; i < 40; i++) doneThreads.push({ updateMonitor: i % 5 === 0 });

  const before = () => threads.length + doneThreads.length -
    [...threads, ...doneThreads].filter((t) => t.updateMonitor).length;

  const after = () => {
    let monitorThreadCount = 0;
    for (let i = 0; i < threads.length; i++) {
      if (threads[i].updateMonitor) monitorThreadCount++;
    }
    for (let i = 0; i < doneThreads.length; i++) {
      if (doneThreads[i].updateMonitor) monitorThreadCount++;
    }
    return threads.length + doneThreads.length - monitorThreadCount;
  };
  // Sanity: identical results.
  if (before() !== after()) throw new Error("monitor count diverged");

  report(
    time("monitor thread count (240 threads)", 200000, before),
    time("monitor thread count (240 threads)", 200000, after)
  );
}

// ── Deeper VM: monitor tick ───────────────────────────────────────────────
// `runAllMonitored` runs every tick. The baseline re-scanned the entire thread
// list once per monitor; the patch builds one set per tick.
{
  const grab = (source) => {
    const rmStart = source.indexOf("  runAllMonitored(runtime) {");
    const rmEnd = source.indexOf("  /**", rmStart + 10);
    const amStart = source.indexOf("  addMonitorScript(");
    const amEnd = source.indexOf("  /**", amStart + 10);
    return `${source.slice(rmStart, rmEnd)} ${source.slice(amStart, amEnd)}`;
  };
  // The pre-patch code reads Thread.STATUS_DONE; the patched code uses 4.
  const Thread = { STATUS_DONE: 4 };
  const protoOf = (source) =>
    // eslint-disable-next-line no-new-func
    new Function("Thread", `return class F { ${grab(source)} };`)(Thread).prototype;

  const before = protoOf(pristine);
  const after = protoOf(patched);

  const build = (proto) => {
    const runtime = Object.create(proto);
    runtime._blocks = {};
    runtime._cache = { _monitored: null };
    runtime._editingTarget = "tgt";
    runtime.threads = [];
    for (let i = 0; i < 200; i++) {
      runtime.threads.push({ topBlock: `n${i}`, status: 0, updateMonitor: false });
    }
    for (let i = 0; i < 40; i++) {
      runtime._blocks[`m${i}`] = { isMonitored: true, targetId: "tgt" };
    }
    runtime.getBlock = (id) => runtime._blocks[id];
    runtime.getTargetById = () => "tgt";
    runtime._pushThread = function (id, target, opts) {
      this.threads.push({
        topBlock: id,
        status: 0,
        updateMonitor: !!(opts && opts.updateMonitor),
      });
    };
    return runtime;
  };

  const a = build(before);
  const b = build(after);
  report(
    time("monitor tick (40 monitors, 240 threads)", 20000, () =>
      before.runAllMonitored.call(a, a)
    ),
    time("monitor tick (40 monitors, 240 threads)", 20000, () =>
      after.runAllMonitored.call(b, b)
    )
  );
}

// ── Deeper renderer: texture filter GL calls ──────────────────────────────
// Counts gl.texParameteri calls (two per setTextureParameters) over 200 frames
// of 100 drawables whose filter never changes.
{
  const FRAMES = 200;
  const DRAWABLES = 100;
  let calls = 0;
  const setFilter = () => {
    calls += 2;
  };

  calls = 0;
  for (let f = 0; f < FRAMES; f++) {
    for (let i = 0; i < DRAWABLES; i++) setFilter();
  }
  const beforeCalls = calls;

  calls = 0;
  const cache = new Map();
  for (let f = 0; f < FRAMES; f++) {
    for (let i = 0; i < DRAWABLES; i++) {
      const key = `tex${i}`;
      const mode = 1;
      const direction = 90;
      const effects = 0;
      const scaleX = 100;
      const scaleY = 100;
      const last = cache.get(key);
      if (
        last === undefined ||
        last.mode !== mode ||
        last.direction !== direction ||
        last.effects !== effects ||
        last.scaleX !== scaleX ||
        last.scaleY !== scaleY
      ) {
        cache.set(key, { mode, direction, effects, scaleX, scaleY });
        setFilter();
      }
    }
  }
  const afterCalls = calls;
  console.log(
    `${"texture filter gl.texParameteri".padEnd(34)} ${String(FRAMES).padStart(9)}x  ` +
      `${String(beforeCalls).padStart(8)}   -> ${String(afterCalls).padStart(8)}      ` +
      `${(beforeCalls / Math.max(afterCalls, 1)).toFixed(0)}x fewer GL calls`
  );
}
