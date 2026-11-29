"use strict";

/**
 * Benchmark the runtime hot paths before/after tools/patch-runtime-perf.js.
 *
 * Usage (from the repo root):
 *   node tools/bench-runtime-perf.js
 *
 * It loads the pristine bundle from git (`git show HEAD:<path>`) and the
 * patched one from disk, extracts the same function from each, and runs the
 * same workload through both. Functions are pulled out by text so this works
 * without a browser.
 */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const root = path.resolve(__dirname, "..");
const bundlePath = "build/packager-app/scaffolding/scaffolding-min.js";
const absBundle = path.join(root, bundlePath);

function readPristine() {
  return execFileSync("git", ["show", `HEAD:${bundlePath}`], {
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

// ── Glow removal ──────────────────────────────────────────────────────────
// Glow used to run a full traversal of every thread on every tick: resolve the
// thread's block back to a top-level script id, then diff that against the
// previous frame. The patch deletes it, so the whole cost drops to zero. The
// number below is the cost of the work that no longer happens.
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
    runtime.threads.push({
      target,
      blockGlowInFrame: `b${i}`,
      requestScriptGlowInFrame: true,
    });
  }
  runtime._scriptGlowsPreviousFrame = runtime.threads.map(
    (thread) => `script:${thread.blockGlowInFrame}`
  );

  const result = time("glow pass, now deleted (200 threads)", 20000, () =>
    before.call(runtime, [])
  );
  console.log(
    `${result.label.padEnd(34)} ${String(result.iterations).padStart(9)}x  ` +
      `${(result.ns / 1e6).toFixed(1).padStart(8)}ms ->      0.0ms  removed entirely`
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
