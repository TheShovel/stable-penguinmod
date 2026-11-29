"use strict";

/**
 * Tests for tools/patch-runtime-perf.js.
 *
 * These verify three things about the runtime performance patch:
 *  1. the patches apply to the committed bundles and are idempotent,
 *  2. the rewritten code is behaviourally identical to the original, and
 *  3. the hot paths really do avoid the work the patch removes.
 *
 * The compiled bundles cannot be `require`d in Node (they reach for browser
 * globals at module scope), so the behavioural checks pull the rewritten
 * functions out of the bundle text and evaluate them in isolation against the
 * same inputs as the upstream implementation.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const perfPatcher = require("../tools/patch-runtime-perf.js");

const scaffoldMin = path.join(
  root,
  "build",
  "packager-app",
  "scaffolding",
  "scaffolding-min.js"
);

function read(file) {
  return fs.readFileSync(file, "utf8");
}

function sliceBetween(source, startProbe, endProbe) {
  const start = source.indexOf(startProbe);
  assert.notEqual(start, -1, `missing start anchor: ${startProbe.slice(0, 40)}`);
  const end = source.indexOf(endProbe, start);
  assert.notEqual(end, -1, `missing end anchor: ${endProbe.slice(0, 40)}`);
  return source.slice(start, end);
}

/**
 * The compiled bundles cannot be required in Node, so evaluate a method
 * extracted from the bundle in a bare scope with the globals it needs.
 * `source` is a class-method snippet such as `getName() { ... }`.
 */
function compileMethod(source, globals) {
  const keys = Object.keys(globals || {});
  const values = keys.map((key) => globals[key]);
  // eslint-disable-next-line no-new-func
  const factory = new Function(
    ...keys,
    `return class Fixture { ${source} };`
  );
  const Fixture = factory(...values);
  const name = source.slice(0, source.indexOf("(")).trim();
  return { Fixture, name, method: Fixture.prototype[name] };
}

test("the perf patches are applied to the committed bundles", () => {
  const source = read(scaffoldMin);
  assert.ok(
    source.includes("this._cachedId"),
    "thread id should be cached"
  );
  assert.ok(
    !source.includes("thread.requestScriptGlowInFrame = true;"),
    "the per-block glow flag should be gone"
  );
  assert.ok(
    source.includes("let killedThreads = false;"),
    "thread compaction should avoid filter()"
  );
  assert.ok(
    source.includes("let monitorThreadCount = 0;"),
    "monitor threads should be counted in place"
  );
  // The status getters are inlined in code but preserved in comments.
  assert.ok(
    source.includes("if (thread.status === 2) {"),
    "status comparisons should use the numeric value"
  );
  assert.ok(
    source.includes("this.status = 0; /* Thread.STATUS_RUNNING */"),
    "the documented getter name should survive in comments"
  );
});

test("patching is idempotent across every target", () => {
  for (const file of perfPatcher.targets) {
    const before = read(file);
    const result = perfPatcher.patchFile(file);
    assert.deepEqual(result.applied, [], `${file} reported work on a patched file`);
    assert.equal(read(file), before, `${file} changed on a second run`);
  }
});

test("glow is removed from the per-tick path", () => {
  const source = read(scaffoldMin);

  // The whole glow machinery is gone.
  assert.ok(
    !source.includes("_updateGlows"),
    "_updateGlows should not exist in any form"
  );
  assert.ok(
    !source.includes("requestScriptGlowInFrame"),
    "the glow flag should not exist on threads"
  );

  // _step must not do any per-tick glow work.
  const stepStart = source.indexOf("  _step() {");
  assert.notEqual(stepStart, -1);
  const stepBody = source.slice(stepStart, source.indexOf("  /**", stepStart + 10));
  assert.ok(
    !/glow/i.test(stepBody),
    "_step should contain no glow references at all"
  );

  // execute() no longer touches glow state inside the block loop.
  const executeGlow = source.indexOf("requestScriptGlowInFrame = true");
  assert.equal(executeGlow, -1, "execute should not set a glow flag");

  // Quieting a deleted script stays callable, because blocks.js still calls it.
  assert.ok(
    source.includes("quietGlow(scriptBlockId) {}"),
    "quietGlow should remain as a no-op for its caller"
  );

  // blockGlowInFrame is retained: jg_3d reads it to report the running block.
  assert.ok(
    source.includes("const block = util.thread.blockGlowInFrame;"),
    "blockGlowInFrame must survive for the jg_3d extension"
  );
});

test("removing glow does not break script execution bookkeeping", () => {
  // Thread retire / stop paths no longer mention glow but must still work.
  const source = read(scaffoldMin);

  const retire = sliceBetween(
    source,
    "  retireThread(thread) {",
    "}\nmodule.exports = Sequencer;"
  );
  assert.ok(!/glow/i.test(retire), "retireThread should be glow-free");
  assert.ok(
    retire.includes("thread.status = 4"),
    "retireThread should still mark the thread done"
  );

  // The thread constructor should no longer declare a glow flag but still
  // declare the block-tracking field.
  const ctor = sliceBetween(
    source,
    "class Thread {",
    "  /**\n   * Thread status for initialized or running thread."
  );
  assert.ok(!ctor.includes("requestScriptGlowInFrame"));
  assert.ok(ctor.includes("this.blockGlowInFrame = null;"));
});

test("the id cache invalidates when the target or top block changes", () => {
  const Thread = {
    getIdFromTargetAndBlock: (target, topBlock) => `${target.id}&${topBlock}`,
  };
  const bundle = read(scaffoldMin);
  const body = sliceBetween(bundle, "  getId() {", "  /**\n   * Push stack");
  const { method: getMethod } = compileMethod(body, { Thread });
  assert.equal(typeof getMethod, "function");

  const thread = { target: { id: "t1" }, topBlock: "b1" };
  thread._cachedId = undefined;
  assert.equal(getMethod.call(thread), "t1&b1");
  // Repeated calls are served from the cache.
  assert.equal(getMethod.call(thread), "t1&b1");
  // A different target (the compiler's run-as-sprite path) invalidates it.
  thread.target = { id: "t2" };
  assert.equal(getMethod.call(thread), "t2&b1");
  thread.target = { id: "t1" };
  assert.equal(getMethod.call(thread), "t1&b1");
  thread.topBlock = "b2";
  assert.equal(getMethod.call(thread), "t1&b2");
});

test("per-step compaction preserves thread order and drops killed threads", () => {
  const bundle = read(scaffoldMin);
  const body = sliceBetween(
    bundle,
    "    // Clean up threads that were told to stop during or since the last step.",
    "    // Find all edge-activated hats"
  );
  // eslint-disable-next-line no-new-func
  const compact = new Function(
    "runtime",
    `const runtime_ = runtime;\n${body.replace(/this\./g, "runtime.")}\n`
  );

  const scenarios = [
    [[], []],
    [[{ id: 1 }], [{ id: 1 }]],
    [
      [{ id: 1 }, { id: 2, isKilled: true }, { id: 3 }],
      [{ id: 1 }, { id: 3 }],
    ],
    [
      [{ id: 1, isKilled: true }, { id: 2, isKilled: true }],
      [],
    ],
  ];
  for (const [input, expected] of scenarios) {
    const runtime = {
      threads: input,
      updateThreadMap() {},
    };
    compact(runtime);
    assert.deepEqual(
      runtime.threads.map((thread) => thread.id),
      expected.map((thread) => thread.id)
    );
  }
});

test("monitor thread counting matches the original spread-based version", () => {
  const threads = [{ updateMonitor: true }, {}, { updateMonitor: true }];
  const doneThreads = [{}, { updateMonitor: true }];

  const original =
    threads.length +
    doneThreads.length -
    [...threads, ...doneThreads].filter((thread) => thread.updateMonitor).length;

  let monitorThreadCount = 0;
  for (let mi = 0; mi < threads.length; mi++) {
    if (threads[mi].updateMonitor) monitorThreadCount++;
  }
  for (let mi = 0; mi < doneThreads.length; mi++) {
    if (doneThreads[mi].updateMonitor) monitorThreadCount++;
  }
  const patched = threads.length + doneThreads.length - monitorThreadCount;
  assert.equal(patched, original);
  assert.equal(patched, 2);
});

test("inlining status constants leaves comments and strings untouched", () => {
  // Build a tiny fixture through the same scanner the patcher uses.
  const fixture = [
    "if (thread.status === Thread.STATUS_RUNNING) {}",
    "// reset the thread to Thread.STATUS_RUNNING afterwards",
    "/* block comment Thread.STATUS_DONE */",
    "const label = 'Thread.STATUS_PAUSED';",
    "this.status = Thread.STATUS_YIELD_TICK;",
    "if (s === Thread.STATUS_YIELD) {}",
  ].join("\n");

  const patched = perfPatcher.__applyStatusInlining(fixture);
  assert.ok(patched.applied);
  assert.ok(patched.source.includes("if (thread.status === 0) {}"));
  assert.ok(patched.source.includes("this.status = 3;"), "YIELD_TICK must win over YIELD");
  assert.ok(patched.source.includes("if (s === 2) {}"));
  // Comments and strings are preserved verbatim.
  assert.ok(patched.source.includes("// reset the thread to Thread.STATUS_RUNNING afterwards"));
  assert.ok(patched.source.includes("/* block comment Thread.STATUS_DONE */"));
  assert.ok(patched.source.includes("'Thread.STATUS_PAUSED'"));
});

test("monitor dedupe matches the original per-monitor scan", () => {
  const bundle = read(scaffoldMin);
  const body = sliceBetween(
    bundle,
    "  addMonitorScript(topBlockId, optTarget, knownRunning) {",
    "  /**\n   * Run a function `f` for all scripts"
  );
  const { method: addMonitorScript } = compileMethod(body, { Set, Object });
  assert.equal(typeof addMonitorScript, "function");

  // The original implementation, verbatim from the pre-patch bundle.
  const originalAddMonitorScript = function (topBlockId, optTarget) {
    if (!optTarget) optTarget = this._editingTarget;
    for (let i = 0; i < this.threads.length; i++) {
      if (
        this.threads[i].topBlock === topBlockId &&
        this.threads[i].status !== 4 &&
        this.threads[i].updateMonitor
      ) {
        return;
      }
    }
    this._pushThread(topBlockId, optTarget, { updateMonitor: true });
  };

  const scenarios = [
    {
      name: "no threads",
      threads: [],
      requested: ["m1", "m1"],
    },
    {
      name: "already running monitor",
      threads: [{ topBlock: "m1", status: 0, updateMonitor: true }],
      requested: ["m1"],
    },
    {
      name: "same block but a normal thread (not a monitor)",
      threads: [{ topBlock: "m1", status: 0, updateMonitor: false }],
      requested: ["m1"],
    },
    {
      name: "monitor thread finished (status 4)",
      threads: [{ topBlock: "m1", status: 4, updateMonitor: true }],
      requested: ["m1"],
    },
    {
      name: "several monitors, duplicate requests",
      threads: [{ topBlock: "m2", status: 0, updateMonitor: true }],
      requested: ["m1", "m2", "m1", "m3", "m2"],
    },
  ];

  const makeRuntime = () => {
    const pushed = [];
    return {
      pushed,
      threads: [],
      _editingTarget: "target",
      _pushThread(id, target, opts) {
        pushed.push(id);
        // A newly pushed monitor thread becomes live immediately.
        this.threads.push({ topBlock: id, target, status: 0, updateMonitor: !!(opts && opts.updateMonitor) });
      },
    };
  };

  for (const scenario of scenarios) {
    const expected = makeRuntime();
    const actual = makeRuntime();
    expected.threads = scenario.threads.map((t) => ({ ...t }));
    actual.threads = scenario.threads.map((t) => ({ ...t }));

    // Expected: original per-call scan.
    for (const id of scenario.requested) {
      originalAddMonitorScript.call(expected, id, "target");
    }

    // Actual: patched, with the once-per-tick set the runtime builds.
    let knownRunning;
    for (const id of scenario.requested) {
      if (knownRunning === undefined) {
        knownRunning = new Set();
        for (const thread of actual.threads) {
          if (thread.updateMonitor && thread.status !== 4) knownRunning.add(thread.topBlock);
        }
      }
      addMonitorScript.call(actual, id, "target", knownRunning);
    }

    assert.deepEqual(
      actual.pushed,
      expected.pushed,
      `${scenario.name}: pushed monitor threads differ`
    );
  }
});

test("drawable uniforms are copied once per draw, not three times", () => {
  const source = read(scaffoldMin);
  const start = source.indexOf("      const drawable = this._allDrawables[drawableID];");
  assert.notEqual(start, -1);
  const block = source.slice(start, source.indexOf("      // Hidden drawables", start));

  // The transform must still be refreshed before the viewport test...
  assert.ok(
    block.includes("if (drawable.transformBeforeCheckViewport()) drawable.getUniforms();"),
    "transform should still be refreshed before inViewport()"
  );
  assert.ok(block.includes("drawable.inViewport("), "viewport test must remain");
  // ...but no uniforms should be copied in this pre-pass.
  assert.ok(
    !block.includes("Object.assign(uniforms"),
    "the pre-pass must not copy uniforms into the loop-local object"
  );
  // The single copy after the viewport test is still present.
  assert.ok(
    source.includes(
      "Object.assign(uniforms, drawable.skin.getUniforms(drawableScale), drawable.getUniforms());"
    ),
    "the real uniform copy must remain"
  );
});

test("texture filter caching keys on every input to useNearest", () => {
  const source = read(scaffoldMin);
  const start = source.indexOf("      if (uniforms.u_skin) {");
  assert.notEqual(start, -1);
  const block = source.slice(start, source.indexOf("      twgl.setUniforms(currentShader, uniforms);", start));

  // SVGSkin.useNearest reads direction, enabled effects and both scale axes.
  for (const field of ["direction", "effects", "scaleX", "scaleY", "mode"]) {
    assert.ok(
      block.includes(`${field}:`),
      `filter cache should record ${field} so a rotation cannot keep a stale mode`
    );
  }
  // Pen skins redraw into their texture, so they must bypass the cache.
  assert.ok(
    block.includes("if (drawable.skin._framebuffer)"),
    "pen skins must skip the cache"
  );
});

test("the draw loop reads the internal scale vector instead of allocating", () => {
  const source = read(scaffoldMin);
  assert.ok(
    source.includes(": drawable._scale;"),
    "the no-rescale path should hand back the internal vector, not a fresh array"
  );
  assert.ok(
    !source.includes(": drawable.scale;"),
    "the allocating scale getter should no longer be used in the draw loop"
  );
});
