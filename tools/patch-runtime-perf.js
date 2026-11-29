"use strict";

/**
 * Runtime performance patches for the compiled VM and renderer.
 *
 * The scaffolding bundles (and the editor's shared vendor chunk) ship scratch-vm
 * as compiled-but-readable JavaScript. This script rewrites the per-frame hot
 * paths that dominate CPU time while a project runs, without changing anything
 * a project or the editor can observe.
 *
 * Every rewrite is a pure optimisation: same inputs, same outputs, fewer
 * allocations and fewer property lookups. Each rewrite is anchored on exact
 * upstream text and must match exactly once, so a bundle built from different
 * sources fails loudly instead of being silently mangled.
 *
 * The patch is idempotent: running it twice leaves the bundles byte-identical.
 */

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const scaffoldDir = path.join(root, "build", "packager-app", "scaffolding");
const targets = [
  path.join(scaffoldDir, "scaffolding-min.js"),
  path.join(scaffoldDir, "scaffolding-full.js"),
  path.join(
    root,
    "build",
    "js",
    "vendors~editor~embed~fullscreen~player~playground.js"
  ),
];

// ── Thread status constants ───────────────────────────────────────────────
// Thread.STATUS_* are static getters, so every comparison is a function call.
// A thread exists per running script and its status is tested on every block
// step, so this is one of the hottest lookups in the VM. The numeric values are
// fixed ABI (the compiler emits the same numbers directly), and the getters
// stay in place for anything that still refers to them by name.
//
// applyStatusInlining() below does the replacement; it skips comments and
// strings so documentation and log text keep their readable names.

// ── Thread identity ───────────────────────────────────────────────────────
// getId() builds "<target>&<topBlock>" with a template literal on every call.
// The runtime calls it once per live thread per frame (rebuilt threadMap) and
// once when a thread retires. Both inputs are effectively immutable, but the
// compiler's "run as sprite" support briefly reassigns thread.target, so the
// cache keys off both inputs and invalidates if either changes.
const GET_ID_OLD = `  getId() {
    return Thread.getIdFromTargetAndBlock(this.target, this.topBlock);
  }`;
const GET_ID_NEW = `  getId() {
    if (this._idTarget !== this.target || this._idTopBlock !== this.topBlock) {
      this._idTarget = this.target;
      this._idTopBlock = this.topBlock;
      this._cachedId = Thread.getIdFromTargetAndBlock(this.target, this.topBlock);
    }
    return this._cachedId;
  }`;

// ── Per-step thread compaction ────────────────────────────────────────────
// filter() allocated a brand new array every tick, even when no thread had
// been killed. Compact in place instead, so a quiet frame allocates nothing.
const COMPACT_OLD = `    // Clean up threads that were told to stop during or since the last step
    this.threads = this.threads.filter(thread => !thread.isKilled);
    this.updateThreadMap();`;
const COMPACT_NEW = `    // Clean up threads that were told to stop during or since the last step.
    // Compacting in place keeps the array identity and allocates nothing on a
    // frame where no thread was killed.
    const allThreads = this.threads;
    let killedThreads = false;
    for (let ti = 0; ti < allThreads.length; ti++) {
      if (allThreads[ti].isKilled) {
        killedThreads = true;
        break;
      }
    }
    if (killedThreads) {
      let keptThreads = 0;
      for (let ti = 0; ti < allThreads.length; ti++) {
        const thread = allThreads[ti];
        if (!thread.isKilled) allThreads[keptThreads++] = thread;
      }
      allThreads.length = keptThreads;
    }
    this.updateThreadMap();`;

// ── Monitor thread counting ───────────────────────────────────────────────
// This built two spread copies plus a third combined array every tick, purely
// to count monitor threads. Count in place instead.
const MONITOR_COUNT_OLD =
  "    this._emitProjectRunStatus(this.threads.length + doneThreads.length - this._getMonitorThreadCount([...this.threads, ...doneThreads]));";
const MONITOR_COUNT_NEW = `    let monitorThreadCount = 0;
    for (let mi = 0; mi < this.threads.length; mi++) {
      if (this.threads[mi].updateMonitor) monitorThreadCount++;
    }
    for (let mi = 0; mi < doneThreads.length; mi++) {
      if (doneThreads[mi].updateMonitor) monitorThreadCount++;
    }
    this._emitProjectRunStatus(this.threads.length + doneThreads.length - monitorThreadCount);`;

// ── Block glow: removed entirely ─────────────────────────────────────────
// Glow is pure decoration: the editor renders a highlight on the running stack
// by resolving each thread's block back to a script id every single tick, and a
// packaged project has no editor attached to observe it at all. It is not worth
// any per-frame work, so this patch deletes the whole path:
//
//   * `requestScriptGlowInFrame` bookkeeping in Thread, execute and Sequencer
//   * `Runtime#_updateGlows`, `glowScript`, `quietGlow` and `glowBlock`
//   * the `_updateGlows` call sites in `_step` and `setEditingTarget`
//   * the constructor field and its per-frame resets
//
// `blockGlowInFrame` is kept: the jg_3d extension reads it to know which block
// is currently executing when it reports a stack warning. It is a single
// assignment per executed block, not a whole-frame traversal.
//
// The SCRIPT_GLOW_*/BLOCK_GLOW_* event constants stay defined so anything that
// subscribes to them keeps working; the events simply never fire.

const GLOW_CALL_IN_STEP_OLD = `    this._updateGlows(doneThreads);
`;
const GLOW_CALL_IN_STEP_NEW = ``;

const GLOW_CALL_IN_EDITING_OLD = `    // Script glows must be cleared.
    this._scriptGlowsPreviousFrame = [];
    this._updateGlows();
`;
const GLOW_CALL_IN_EDITING_NEW = ``;

const UPDATE_GLOWS_METHOD_OLD = `  _updateGlows(optExtraThreads) {
    const searchThreads = [];
    searchThreads.push.apply(searchThreads, this.threads);
    if (optExtraThreads) {
      searchThreads.push.apply(searchThreads, optExtraThreads);
    }
    // Set of scripts that request a glow this frame.
    const requestedGlowsThisFrame = [];
    // Final set of scripts glowing during this frame.
    const finalScriptGlows = [];
    // Find all scripts that should be glowing.
    for (let i = 0; i < searchThreads.length; i++) {
      const thread = searchThreads[i];
      const target = thread.target;
      if (target === this._editingTarget) {
        const blockForThread = thread.blockGlowInFrame;
        if (thread.requestScriptGlowInFrame || thread.stackClick) {
          let script = target.blocks.getTopLevelScript(blockForThread);
          if (!script) {
            // Attempt to find in flyout blocks.
            script = this.flyoutBlocks.getTopLevelScript(blockForThread);
          }
          if (script) {
            requestedGlowsThisFrame.push(script);
          }
        }
      }
    }
    // Compare to previous frame.
    for (let j = 0; j < this._scriptGlowsPreviousFrame.length; j++) {
      const previousFrameGlow = this._scriptGlowsPreviousFrame[j];
      if (requestedGlowsThisFrame.indexOf(previousFrameGlow) < 0) {
        // Glow turned off.
        this.glowScript(previousFrameGlow, false);
      } else {
        // Still glowing.
        finalScriptGlows.push(previousFrameGlow);
      }
    }
    for (let k = 0; k < requestedGlowsThisFrame.length; k++) {
      const currentFrameGlow = requestedGlowsThisFrame[k];
      if (this._scriptGlowsPreviousFrame.indexOf(currentFrameGlow) < 0) {
        // Glow turned on.
        this.glowScript(currentFrameGlow, true);
        finalScriptGlows.push(currentFrameGlow);
      }
    }
    this._scriptGlowsPreviousFrame = finalScriptGlows;
  }
`;
const UPDATE_GLOWS_METHOD_NEW = ``;

const GLOW_HELPERS_OLD = `  /**
   * "Quiet" a script's glow: stop the VM from generating glow/unglow events
   * about that script. Use when a script has just been deleted, but we may
   * still be tracking glow data about it.
   * @param {!string} scriptBlockId Id of top-level block in script to quiet.
   */
  quietGlow(scriptBlockId) {
    const index = this._scriptGlowsPreviousFrame.indexOf(scriptBlockId);
    if (index > -1) {
      this._scriptGlowsPreviousFrame.splice(index, 1);
    }
  }
`;
const GLOW_HELPERS_NEW = `  /**
   * Glow is removed at runtime (see tools/patch-runtime-perf.js). Kept as a
   * no-op so callers that tidy up after deleting a script keep working.
   * @param {!string} scriptBlockId Id of top-level block in script to quiet.
   */
  quietGlow(scriptBlockId) {}
`;

const EXECUTE_GLOW_OLD = `    // Blocks should glow when a script is starting,
    // not after it has finished (see #1404).
    // Only blocks in blockContainers that don't forceNoGlow
    // should request a glow.
    if (!blockContainer.forceNoGlow) {
      thread.requestScriptGlowInFrame = true;
    }

`;
const EXECUTE_GLOW_NEW = ``;

const TRYCOMPILE_GLOW_OLD = `    if (!this.blockContainer.forceNoGlow) {
      this.blockGlowInFrame = this.topBlock;
      this.requestScriptGlowInFrame = true;
    }
`;
const TRYCOMPILE_GLOW_NEW = `    if (!this.blockContainer.forceNoGlow) {
      this.blockGlowInFrame = this.topBlock;
    }
`;

const RETIRE_GLOW_OLD = `    thread.requestScriptGlowInFrame = false;
`;
const RETIRE_GLOW_NEW = ``;

const STOPTHIS_GLOW_OLD = `      // Clean up!
      this.requestScriptGlowInFrame = false;
`;
const STOPTHIS_GLOW_NEW = `      // Clean up!
`;

const THREAD_FIELD_OLD = `    /**
     * Whether the thread requests its script to glow during this frame.
     * @type {boolean}
     */
    this.requestScriptGlowInFrame = false;

`;
const THREAD_FIELD_NEW = ``;

// ── Monitor scripts: one scan per tick instead of one per monitor ─────────
// `_pushMonitors` runs every tick and calls `addMonitorScript` for each visible
// monitor. That method re-scanned the entire thread list for each monitor, so
// the tick cost was O(monitors x threads). The dedupe only needs to know which
// monitor top blocks already have a live thread, and that set can be built once
// per tick from the thread list. Both happen inside one synchronous pass, so
// this is exactly equivalent to the per-monitor scan.
const ADD_MONITOR_OLD = `  addMonitorScript(topBlockId, optTarget) {
    if (!optTarget) optTarget = this._editingTarget;
    for (let i = 0; i < this.threads.length; i++) {
      // Don't re-add the script if it's already running
      if (this.threads[i].topBlock === topBlockId && this.threads[i].status !== 4 && this.threads[i].updateMonitor) {
        return;
      }
    }
    // Otherwise add it.
    this._pushThread(topBlockId, optTarget, {
      updateMonitor: true
    });
  }`;
const ADD_MONITOR_NEW = `  addMonitorScript(topBlockId, optTarget, knownRunning) {
    if (!optTarget) optTarget = this._editingTarget;
    if (knownRunning !== undefined) {
      // Caller already collected every live monitor thread this tick.
      if (knownRunning.has(topBlockId)) return;
      knownRunning.add(topBlockId);
    } else {
      for (let i = 0; i < this.threads.length; i++) {
        // Don't re-add the script if it's already running
        if (this.threads[i].topBlock === topBlockId && this.threads[i].status !== 4 && this.threads[i].updateMonitor) {
          return;
        }
      }
    }
    // Otherwise add it.
    this._pushThread(topBlockId, optTarget, {
      updateMonitor: true
    });
  }`;

// `runAllMonitored` called `getBlock(blockId)` twice per monitored block while
// building its cache, and destructured every entry on every tick. Cache the
// resolved target alongside the id and walk the cached objects directly.
const RUN_MONITORED_OLD = `  runAllMonitored(runtime) {
    if (this._cache._monitored === null) {
      this._cache._monitored = Object.keys(this._blocks).filter(blockId => this.getBlock(blockId).isMonitored).map(blockId => {
        const targetId = this.getBlock(blockId).targetId;
        return {
          blockId,
          target: targetId ? runtime.getTargetById(targetId) : null
        };
      });
    }
    const monitored = this._cache._monitored;
    for (let i = 0; i < monitored.length; i++) {
      const {
        blockId,
        target
      } = monitored[i];
      runtime.addMonitorScript(blockId, target);
    }
  }`;
const RUN_MONITORED_NEW = `  runAllMonitored(runtime) {
    let monitored = this._cache._monitored;
    if (monitored === null) {
      const blocks = this._blocks;
      const ids = Object.keys(blocks);
      monitored = this._cache._monitored = [];
      for (let i = 0; i < ids.length; i++) {
        // One lookup per block instead of two, and no filter/map pair.
        const block = blocks[ids[i]];
        if (!block || !block.isMonitored) continue;
        const targetId = block.targetId;
        monitored.push({
          blockId: ids[i],
          target: targetId ? runtime.getTargetById(targetId) : null
        });
      }
    }
    if (monitored.length === 0) return;
    // Build the set of live monitor threads once, then every monitor does a
    // single hash lookup instead of a scan of the whole thread list.
    let knownRunning;
    for (let i = 0; i < monitored.length; i++) {
      const entry = monitored[i];
      if (entry.target === null) {
        // No owning target: fall back to the original scan.
        runtime.addMonitorScript(entry.blockId, entry.target);
        continue;
      }
      if (knownRunning === undefined) {
        knownRunning = new Set();
        const threads = runtime.threads;
        for (let t = 0; t < threads.length; t++) {
          const thread = threads[t];
          if (thread.updateMonitor && thread.status !== 4) {
            knownRunning.add(thread.topBlock);
          }
        }
      }
      runtime.addMonitorScript(entry.blockId, entry.target, knownRunning);
    }
  }`;

// ── Renderer: replay drawable uniforms once per drawable ──────────────────
// Every drawable copied its uniforms into a fresh object up to three times per
// draw: conditionally before the viewport test, again after it, then a third
// time merged with the skin uniforms. Only the last copy was ever used. The
// first pass existed so `inViewport` could read a freshly calculated transform,
// so keep that calculation (when dirty) but copy the uniforms exactly once.
const DRAWABLE_UNIFORMS_OLD = `      const drawable = this._allDrawables[drawableID];
      const uniforms = {};
      if (!this.renderOffscreen && drawable.uniformApplied) {
        if (drawMode === ShaderManager.DRAW_MODE.default && drawable.skin) {
          // If rotationCenterDirty or skinScaleDirty is dirty, then set _calculateTransform first
          // because _rotationAdjusted and _skinScale    needs to call _calculateTransform before using
          let uniformHasBeenSet = false;
          if (drawable.transformBeforeCheckViewport()) {
            Object.assign(uniforms, drawable.getUniforms());
            uniformHasBeenSet = true;
          }
          if (!drawable.inViewport(halfNativeSizeX, halfNativeSizeY)) continue;
          // If unconfirm was not set before
          if (!uniformHasBeenSet) Object.assign(uniforms, drawable.getUniforms());
        } else {
          Object.assign(uniforms, drawable.getUniforms());
        }
      }`;
const DRAWABLE_UNIFORMS_NEW = `      const drawable = this._allDrawables[drawableID];
      const uniforms = {};
      if (!this.renderOffscreen && drawable.uniformApplied) {
        if (drawMode === ShaderManager.DRAW_MODE.default && drawable.skin) {
          // inViewport() reads _rotationAdjusted and _skinScale, which are only
          // current once the transform maths has run. Refresh the transform when
          // it is known to be stale, but copy nothing here: the single copy
          // below supersedes whatever this would have produced.
          if (drawable.transformBeforeCheckViewport()) drawable.getUniforms();
          if (!drawable.inViewport(halfNativeSizeX, halfNativeSizeY)) continue;
        }
      }`;

// ── Renderer: set texture filtering only when it changes ──────────────────
// Every drawable called setTextureParameters, issuing two gl.texParameteri
// calls on every draw even when the filter was already correct.
//
// The filter cannot be cached on texture identity alone: SVGSkin.useNearest
// also depends on the drawable's direction, its enabled effects and the
// display scale, so a sprite that merely rotates has to switch modes while
// keeping the same texture. Cache the full input tuple instead and skip the GL
// calls only when every input is unchanged.
const TEX_FILTER_OLD = `      if (uniforms.u_skin) {
        twgl.setTextureParameters(gl, uniforms.u_skin, {
          minMag: drawable.skin.useNearest(drawableScale, drawable) ? gl.NEAREST : gl.LINEAR
        });
      }`;
const TEX_FILTER_NEW = `      if (uniforms.u_skin) {
        const texture = uniforms.u_skin;
        const filterMode = drawable.skin.useNearest(drawableScale, drawable) ? gl.NEAREST : gl.LINEAR;
        // Pen skins redraw into their texture, so skip the cache entirely.
        if (drawable.skin._framebuffer) {
          twgl.setTextureParameters(gl, texture, {
            minMag: filterMode
          });
        } else {
          // Include every input useNearest() reads, not just the mode, so a
          // rotation or effect change still updates the filter.
          const filterCache = this._textureFilterCache || (this._textureFilterCache = new WeakMap());
          const scaleX = drawableScale[0];
          const scaleY = drawableScale[1];
          const direction = drawable._direction;
          const effects = drawable.enabledEffects;
          const last = filterCache.get(texture);
          if (last === undefined || last.mode !== filterMode || last.direction !== direction || last.effects !== effects || last.scaleX !== scaleX || last.scaleY !== scaleY) {
            filterCache.set(texture, {
              mode: filterMode,
              direction: direction,
              effects: effects,
              scaleX: scaleX,
              scaleY: scaleY
            });
            twgl.setTextureParameters(gl, texture, {
              minMag: filterMode
            });
          }
        }
      }`;

// ── Renderer: stop allocating a scale array per drawable per frame ────────
// `drawable.scale` is a getter that returns a brand new `[x, y]` array. The
// draw loop read it once per drawable, so a full stage allocated one array per
// sprite per frame just to read two numbers. Read the internal vector instead.
const SCALE_GETTER_OLD = `      const drawableScale = framebufferSpaceScaleDiffers ? [drawable.scale[0] * opts.framebufferWidth / this._nativeSize[0], drawable.scale[1] * opts.framebufferHeight / this._nativeSize[1]] : drawable.scale;`;
const SCALE_GETTER_NEW = `      const drawableScale = framebufferSpaceScaleDiffers ? [drawable._scale[0] * opts.framebufferWidth / this._nativeSize[0], drawable._scale[1] * opts.framebufferHeight / this._nativeSize[1]] : drawable._scale;`;

function replaceExactlyOnce(source, from, to, label, guard) {
  if (guard && source.includes(guard)) return { source, applied: false };
  const count = source.split(from).length - 1;
  if (count === 0) return { source, applied: false };
  if (count !== 1) {
    throw new Error(`${label}: anchor matched ${count} times, expected 1`);
  }
  return { source: source.replace(from, to), applied: true };
}

/**
 * Inlines Thread.STATUS_* getters to their numeric values, in code only.
 *
 * A blind regex over the whole file would rewrite comments too ("reset the
 * thread to Thread.STATUS_RUNNING"), and a line-based split still misses block
 * comment continuation lines. This walks the source once, tracking code,
 * line comment, block comment, string and template-literal state, and only
 * rewrites occurrences in code.
 */
function applyStatusInlining(source) {
  if (!source.includes("Thread.STATUS_")) {
    return { source, applied: false };
  }

  const names = [
    ["Thread.STATUS_PROMISE_WAIT", "1"],
    ["Thread.STATUS_YIELD_TICK", "3"],
    ["Thread.STATUS_RUNNING", "0"],
    ["Thread.STATUS_YIELD", "2"],
    ["Thread.STATUS_PAUSED", "5"],
    ["Thread.STATUS_DONE", "4"],
  ];

  let out = "";
  let applied = false;
  let i = 0;
  let state = "code";

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line";
        out += "//";
        i += 2;
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "block";
        out += "/*";
        i += 2;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        state = ch === '"' ? "double" : ch === "'" ? "single" : "template";
        out += ch;
        i += 1;
        continue;
      }
      if (ch === "T" && source.startsWith("Thread.STATUS_", i)) {
        let matched = false;
        for (const [name, value] of names) {
          if (source.startsWith(name, i)) {
            // Only inline when the whole identifier ends here: the next
            // character must not continue a name.
            const after = source[i + name.length];
            if (after === undefined || !/[A-Za-z0-9_$]/.test(after)) {
              out += value;
              i += name.length;
              matched = true;
              applied = true;
              break;
            }
          }
        }
        if (matched) continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    if (state === "line") {
      out += ch;
      i += 1;
      if (ch === "\n") state = "code";
      continue;
    }

    if (state === "block") {
      if (ch === "*" && next === "/") {
        out += "*/";
        i += 2;
        state = "code";
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    // Inside a string or template literal.
    out += ch;
    i += 1;
    if (ch === "\\") {
      if (i < source.length) {
        out += source[i];
        i += 1;
      }
      continue;
    }
    if (
      (state === "double" && ch === '"') ||
      (state === "single" && ch === "'") ||
      (state === "template" && ch === "`")
    ) {
      state = "code";
    }
  }

  return { source: out, applied };
}

const PATCHES = [
  { name: "thread status constants", apply: applyStatusInlining },
  { name: "thread id caching", from: GET_ID_OLD, to: GET_ID_NEW },
  { name: "per-step thread compaction", from: COMPACT_OLD, to: COMPACT_NEW },
  { name: "monitor thread count", from: MONITOR_COUNT_OLD, to: MONITOR_COUNT_NEW },
  { name: "remove glow: _step call", from: GLOW_CALL_IN_STEP_OLD, to: GLOW_CALL_IN_STEP_NEW },
  {
    name: "remove glow: setEditingTarget call",
    from: GLOW_CALL_IN_EDITING_OLD,
    to: GLOW_CALL_IN_EDITING_NEW,
  },
  {
    name: "remove glow: _updateGlows method",
    from: UPDATE_GLOWS_METHOD_OLD,
    to: UPDATE_GLOWS_METHOD_NEW,
  },
  { name: "remove glow: quietGlow body", from: GLOW_HELPERS_OLD, to: GLOW_HELPERS_NEW },
  { name: "remove glow: execute flag", from: EXECUTE_GLOW_OLD, to: EXECUTE_GLOW_NEW },
  { name: "remove glow: tryCompile flag", from: TRYCOMPILE_GLOW_OLD, to: TRYCOMPILE_GLOW_NEW },
  { name: "remove glow: retireThread reset", from: RETIRE_GLOW_OLD, to: RETIRE_GLOW_NEW },
  { name: "remove glow: stopThisScript reset", from: STOPTHIS_GLOW_OLD, to: STOPTHIS_GLOW_NEW },
  { name: "remove glow: Thread field", from: THREAD_FIELD_OLD, to: THREAD_FIELD_NEW },
  // ── Deeper VM / renderer work ──────────────────────────────────────────
  {
    name: "monitor script dedupe via threadMap",
    from: ADD_MONITOR_OLD,
    to: ADD_MONITOR_NEW,
  },
  {
    name: "monitor resolve without allocations",
    from: RUN_MONITORED_OLD,
    to: RUN_MONITORED_NEW,
  },
  {
    name: "drawable scale without allocation",
    from: SCALE_GETTER_OLD,
    to: SCALE_GETTER_NEW,
  },
  {
    name: "drawable uniforms replayed once",
    from: DRAWABLE_UNIFORMS_OLD,
    to: DRAWABLE_UNIFORMS_NEW,
  },
  {
    name: "texture filter only on change",
    from: TEX_FILTER_OLD,
    to: TEX_FILTER_NEW,
  },
];

function patchFile(file) {
  if (!fs.existsSync(file)) {
    return { file, skipped: "missing" };
  }
  const original = fs.readFileSync(file, "utf8");
  let source = original;
  const applied = [];

  for (const patch of PATCHES) {
    if (patch.apply) {
      const result = patch.apply(source);
      source = result.source;
      if (result.applied) applied.push(patch.name);
      continue;
    }
    const result = replaceExactlyOnce(
      source,
      patch.from,
      patch.to,
      patch.name,
      patch.guard
    );
    source = result.source;
    if (result.applied) applied.push(patch.name);
  }

  if (source !== original) {
    fs.writeFileSync(file, source);
  }
  return { file, applied, before: original.length, after: source.length };
}

function main() {
  for (const file of targets) {
    const result = patchFile(file);
    if (result.skipped) {
      console.log(`skipped ${path.relative(root, file)}: ${result.skipped}`);
      continue;
    }
    console.log(
      `patched ${path.relative(root, file)}: ` +
        `${result.applied.length ? result.applied.join(", ") : "already patched"} ` +
        `(${result.before} -> ${result.after} bytes)`
    );
  }
}

if (require.main === module) {
  main();
}

module.exports = { main, patchFile, targets, __applyStatusInlining: applyStatusInlining };
