"use strict";

/**
 * Tests for tools/patch-workspace-perf.js.
 *
 * The Blockly bundle is a committed build with no source in this repo, so these
 * tests work in two layers:
 *
 *  1. Source assertions - every anchor must be present exactly once and the
 *     patcher must be idempotent.
 *  2. Behaviour - the rewritten functions are extracted from the patched bundle
 *     and executed against small stand-ins, so the optimisation is proven to
 *     return the same answers as the original rather than merely to run.
 *
 * The behaviour that matters is that the caches are exact: same height, same
 * bounding box, same zoom matrix as the unpatched implementation, and that they
 * are invalidated by the operations that change the underlying geometry.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.resolve(__dirname, "..");
const perf = require("../tools/patch-workspace-perf.js");

const bundlePath = path.join(root, "build", "js", "sb.js");

/**
 * The inlined prelude is a function declaration between two marker comments.
 * Evaluating the markers themselves is fine for a Script, but the tests want the
 * callable, so this returns the declaration body as a function expression.
 */
function readCanvasCTMExpression(source) {
  const start = source.indexOf("function readCanvasCTM(");
  assert.notEqual(start, -1, "readCanvasCTM should be inlined");
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return `(${source.slice(start, i + 1)})`;
    }
  }
  throw new Error("unterminated readCanvasCTM");
}

function read(file) {
  return fs.readFileSync(file, "utf8");
}

/** Extracts the body of the first `startProbe ... }` at brace depth 0. */
function extract(source, startProbe) {
  const start = source.indexOf(startProbe);
  assert.notEqual(start, -1, `missing anchor: ${startProbe.slice(0, 60)}`);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated body for ${startProbe.slice(0, 60)}`);
}

/**
 * Turns `Blockly.X.prototype.name=function(){...}` into a callable function
 * expression. The assignment prefix is dropped and the `name=function` becomes
 * `function name`, which is what the tests evaluate.
 */
function methodExpression(source, startProbe) {
  const body = extract(source, startProbe);
  const eq = body.indexOf("=");
  return `(${body.slice(eq + 1)})`;
}

// ── Patch presence ────────────────────────────────────────────────────────
test("every patch is applied to the shipped Blockly bundle", () => {
  const source = read(bundlePath);
  // Patches are applied in order and later ones may rewrite text an earlier one
  // produced. The pan-compositing patch replaces the body of `translate`, which
  // the zoom patch had already edited, so the zoom patch's exact output string no
  // longer exists - its *effect* does (the cached-CTM invalidation is still
  // there). Each patch therefore carries an optional `marker` that identifies
  // its effect after later patches have run.
  const missing = [];
  for (const patch of perf.ALL_PATCHES) {
    const needle = patch.marker || patch.to;
    if (!source.includes(needle)) missing.push(patch.name);
  }
  assert.deepEqual(missing, [], "these patches are not present in build/js/sb.js");
});

test("the patcher is idempotent", () => {
  const before = read(bundlePath);
  const result = perf.patchBundle(bundlePath);
  assert.deepEqual(result.applied, [], "an already-patched bundle reported work");
  assert.equal(read(bundlePath), before, "the bundle changed on a second run");
});

test("every anchor matches exactly once in an unpatched bundle", () => {
  // Reconstruct an unpatched bundle by unwinding the list in REVERSE: later
  // patches anchor on the output of earlier ones (the bounding-box patch appends
  // to the `_hwCache` tail, for example), so unwinding forwards would leave the
  // earlier patch's output behind.
  const source = read(bundlePath);
  let pristine = source;
  for (const patch of [...perf.ALL_PATCHES].reverse()) {
    if (pristine.includes(patch.to)) pristine = pristine.replace(patch.to, patch.from);
  }

  // An anchor only has to be unique at the moment it is applied, not in the
  // pristine bundle: a later patch may rewrite an earlier patch's output (the pan
  // patch replaces translate's body, which the zoom patch had edited), and a
  // `chained` patch deliberately anchors on another patch's output. Replay the
  // list forward and check each anchor exactly where it is actually applied.
  let replay = pristine;
  const problems = [];
  for (const patch of perf.ALL_PATCHES) {
    const count = replay.split(patch.from).length - 1;
    if (count === 1) {
      replay = replay.replace(patch.from, patch.to);
      continue;
    }
    if (count === 0) {
      // Legitimate only when the patch is applied by a different mechanism or
      // declares that it depends on an earlier rewrite.
      if (patch.chained || patch.marker) continue;
      problems.push(`${patch.name}: anchor not found`);
      continue;
    }
    problems.push(`${patch.name}: anchor appears ${count} times, expected 1`);
  }
  assert.deepEqual(problems, []);
});

// ── insert must not displace the rest of the stack ────────────────────────
// These guard the two things that broke when a block was dragged into the middle
// of a stack: every block below it disappeared.
//
// Cause: a cached per-block "offset relative to parent" plus a
// getRelativeToSurfaceXY that summed the parent chain. `setParent` appends the
// child's group to the new parent and can leave an ABSOLUTE transform on it, so
// the cached "local" offset was no longer local and got added to the ancestors a
// second time. A block at y=588 reported y=1128 and was culled as off-screen.
// The cache is gone; this test fails if it comes back without fixing setParent.
test("setParent is allowed to rewrite a child's transform to an absolute one", () => {
  const source = read(bundlePath);
  // A cached parent-relative offset is only valid if the transform on a block's
  // group is always relative to its parent group - which setParent breaks.
  assert.equal(
    source.includes("_localXY"),
    false,
    "getRelativeToSurfaceXY must read the DOM each call: setParent can leave an " +
      "absolute transform on a reparented block, so a cached parent-relative " +
      "offset double-counts the ancestor chain and blocks get culled while visible"
  );
});

test("render propagation still reaches ancestors when a block changes size", () => {
  const source = read(bundlePath);
  // The conditional propagation must fall back to a real re-render when the
  // block's own geometry changed - that is what keeps a parent's drawn path
  // correct when a child grows.
  assert.ok(
    source.includes("this.height!==_pmH||this.width!==_pmW"),
    "render must compare the block's own size before skipping ancestor re-render"
  );
  // ...and it must still invalidate the ancestor height caches on the cheap path,
  // because a pure vertical insertion changes aggregate height without changing
  // any ancestor's own size.
  assert.ok(
    source.includes("_pmA._hwCache=null"),
    "the short-circuit path must clear ancestor height caches"
  );
});

test("render propagation re-renders the owner of a statement input, and only that", () => {
  const source = read(bundlePath);

  // A C-block draws its arms around the whole substack, so the substack's total
  // height is part of the C-block's path even when no block inside it changed own
  // size. Without this, dropping into a substack leaves the C-block too short
  // (measured: height 232 where a full render gives 280) and the inner blocks
  // spill out until something forces a repaint.
  assert.ok(
    source.includes("_pmA.render();break"),
    "an ancestor owning a statement input must be re-rendered"
  );

  // A parent's nextConnection also has type NEXT_STATEMENT, so the type check
  // alone matches every vertical link and re-renders the entire stack - measured
  // 214 ms to render the deepest block of a 750-deep stack. The connection has to
  // be excluded explicitly.
  assert.ok(
    source.includes("_pmT!==_pmA.nextConnection"),
    "a plain next link must not trigger an ancestor re-render: the parent's " +
      "nextConnection has type NEXT_STATEMENT too"
  );
});

// ── placement after a reparent ────────────────────────────────────────────
// renderMoveConnections_ is what tightens a newly connected child into its parent
// (nextConnection.tighten_()). A block dragged in from the flyout is already
// rendered and already has a size, so its own render reports "no change" and the
// conditional propagation skipped the parent: the block kept the position it was
// dropped at, and because it was still registered as a child the parent's path
// grew to cover the gap. Measured: a 101px block dropped under a stack at x=365
// sat at x=448 and every ancestor path inflated to 184px.
test("a reparent forces one full render of the parent", () => {
  const source = read(bundlePath);

  // setParent must flag the block it moves...
  assert.ok(
    source.includes("this._hwCache=null;this._pmReparented=!0;"),
    "setParent must flag the reparent so the next render propagates"
  );

  // ...and render must consume the flag by re-rendering the parent.
  assert.ok(
    source.includes("||this._pmReparented){this._pmReparented=!1;"),
    "render must treat a flagged reparent as a size change and re-render the parent"
  );

  // The flag must be cleared as it is consumed, or every later render of that block
  // would keep forcing a full ancestor render.
  const consume = source.indexOf("this._pmReparented=!1;");
  const use = source.indexOf("||this._pmReparented){");
  assert.notEqual(consume, -1, "the flag must be cleared when it is used");
  assert.ok(use !== -1 && consume > use, "the flag must be cleared inside the branch that reads it");
});

// ── getHeightWidth memoisation ────────────────────────────────────────────
// Minimal block model: `getNextBlock` walks a chain, `height`/`width` are the
// block's own size. NOTCH_HEIGHT matches the bundle constant.
const NOTCH_HEIGHT = 8;

function makeBlock({ height, width, next = null }) {
  return {
    height,
    width,
    next,
    _hwCache: null,
    getNextBlock() {
      return this.next || null;
    },
    setNext(block) {
      this.next = block;
      this._hwCache = null; // what the patched setParent does
    },
    getHeightWidth: null,
  };
}

/** The upstream implementation, for reference. */
function referenceHeightWidth() {
  const a = this.height;
  let height = a;
  let width = this.width;
  const next = this.getNextBlock();
  if (next) {
    const child = next.getHeightWidth();
    height += child.height();
    height -= NOTCH_HEIGHT;
    width = Math.max(width, child.width());
  }
  return { height, width };
}

// This is the regression test for the culling flicker that shipped: the memo
// returned the cached object, and callers legitimately mutate what they get.
// IntersectionObserver.checkForIntersections does
//     size.width *= scale; size.height *= scale
// once per cull pass, so every pan shrank the stored height geometrically - a
// 960px stack read 134px after five passes - and the cull then hid stacks that
// were plainly on screen.
test("getHeightWidth returns a fresh object so callers cannot corrupt the cache", () => {
  const source = read(bundlePath);
  const impl = new vm.Script(
    methodExpression(source, "Blockly.BlockSvg.prototype.getHeightWidth=function")
  ).runInNewContext({ Blockly: { BlockSvg: { NOTCH_HEIGHT } } });

  const child = makeBlock({ height: 40, width: 120, next: null });
  child.getHeightWidth = impl;
  const parent = makeBlock({ height: 40, width: 100, next: child });
  parent.getHeightWidth = impl;

  const first = parent.getHeightWidth();
  const expected = first.height;

  // Two calls must not hand back the same object.
  assert.notEqual(first, parent.getHeightWidth(), "each call needs its own object");

  // Simulate what the cull does: scale the returned object in place, repeatedly.
  const scale = 0.675;
  for (let pass = 0; pass < 20; pass++) {
    const size = parent.getHeightWidth();
    size.width *= scale;
    size.height *= scale;
  }

  const settled = parent.getHeightWidth();
  assert.equal(
    settled.height,
    expected,
    "scaling the returned object must not change the value reported next time"
  );
  // Width is max(parent, child) = 120; it must not have been scaled down either.
  assert.equal(settled.width, 120, "width is likewise unaffected");
});

test("getBlocksBoundingBox returns a fresh object", () => {
  const source = read(bundlePath);
  const impl = new vm.Script(
    methodExpression(source, "Blockly.WorkspaceSvg.prototype.getBlocksBoundingBox=function")
  ).runInNewContext({});

  const block = {
    rect: { topLeft: { x: 10, y: 20 }, bottomRight: { x: 110, y: 120 } },
    getBoundingRectangle() {
      return this.rect;
    },
  };
  const workspace = {
    _bboxCache: null,
    _bboxDirty: 0,
    _bboxEpoch: -1,
    getTopBlocks: () => [block],
    getTopComments: () => [],
  };

  impl.call(workspace);
  const a = impl.call(workspace);
  const b = impl.call(workspace);
  assert.notEqual(a, b, "cached lookups must not share one object");
  a.width = 999999;
  a.x = -5;
  const again = impl.call(workspace);
  assert.equal(again.x, 10, "x is unaffected");
  assert.equal(again.y, 20, "y is unaffected");
  assert.equal(again.width, 100, "mutating a returned box must not affect the cache");
  assert.equal(again.height, 100, "height is unaffected");
});

test("memoised getHeightWidth agrees with a live recomputation", () => {
  const source = read(bundlePath);
  const BlockSvg = { NOTCH_HEIGHT };
  const impl = new vm.Script(
    methodExpression(source, "Blockly.BlockSvg.prototype.getHeightWidth=function")
  ).runInNewContext({ Blockly: { BlockSvg } });

  const build = (sizes) => {
    let next = null;
    const blocks = [];
    for (let i = sizes.length - 1; i >= 0; i--) {
      const block = makeBlock({ height: sizes[i], width: 100 + i, next });
      block.getHeightWidth = impl;
      next = block;
      blocks.unshift(block);
    }
    return blocks;
  };

  const blocks = build([40, 40, 40, 40, 40]);
  for (const block of blocks) {
    const got = block.getHeightWidth();
    const want = liveHeight(block);
    assert.equal(got.height, want, "height must match the live tree");
    for (let step = 1; step < 4; step++) {
      assert.equal(block.getHeightWidth().height, want, "repeated calls must be stable");
    }
  }

  // Disconnecting the tail must change the answer.
  const detached = blocks[1];
  const before = detached.getHeightWidth().height;
  detached.setNext(null);
  const after = detached.getHeightWidth().height;
  assert.ok(after < before, "a shorter stack must report a smaller height");
  assert.equal(after, liveHeight(detached));

  // Reconnecting restores the original value.
  detached.setNext(blocks[2]);
  assert.equal(detached.getHeightWidth().height, before);
});

function liveHeight(block) {
  let height = block.height;
  let next = block.next;
  while (next) {
    height += next.height - NOTCH_HEIGHT;
    next = next.next;
  }
  return height;
}

// ── clear() resize suppression ────────────────────────────────────────────
test("clear suppresses resizes and restores the previous state", () => {
  const source = read(bundlePath);

  const calls = [];
  const workspace = {
    isClearing: false,
    topBlocks_: [],
    topComments_: [],
    variableMap_: { clear() {} },
    potentialVariableMap_: null,
    resizesEnabled_: true,
    setResizesEnabled(value) {
      calls.push(value);
      this.resizesEnabled_ = value;
    },
  };
  // Three top blocks, each of which removes itself when disposed, exactly as
  // Block.dispose does through Workspace.removeTopBlock.
  for (let i = 0; i < 3; i++) {
    workspace.topBlocks_.push({
      dispose() {
        const index = workspace.topBlocks_.indexOf(this);
        if (index !== -1) workspace.topBlocks_.splice(index, 1);
      },
    });
  }

  const Blockly = {
    Events: {
      getGroup: () => "group",
      setGroup() {},
    },
    DropDownDiv: null,
    WidgetDiv: null,
  };
  const impl = new vm.Script(
    methodExpression(source, "Blockly.Workspace.prototype.clear=function")
  ).runInNewContext({ Blockly });

  impl.call(workspace);

  assert.deepEqual(calls, [false, true], "resizes are disabled once and re-enabled once");
  assert.equal(workspace.topBlocks_.length, 0, "all blocks are disposed");
  assert.equal(workspace.isClearing, false, "the clearing flag is cleared");
  assert.equal(workspace.resizesEnabled_, true, "resizes are left enabled");
});

test("clear does not re-enable resizes when they were already disabled", () => {
  const source = read(bundlePath);

  const calls = [];
  const workspace = {
    isClearing: false,
    topBlocks_: [
      {
        dispose() {
          workspace.topBlocks_.length = 0;
        },
      },
    ],
    topComments_: [],
    variableMap_: { clear() {} },
    potentialVariableMap_: null,
    resizesEnabled_: false,
    setResizesEnabled(value) {
      calls.push(value);
      this.resizesEnabled_ = value;
    },
  };
  const impl = new vm.Script(
    methodExpression(source, "Blockly.Workspace.prototype.clear=function")
  ).runInNewContext({
    Blockly: { Events: { getGroup: () => "g", setGroup() {} }, DropDownDiv: null, WidgetDiv: null },
  });

  impl.call(workspace);
  assert.deepEqual(calls, [], "a workspace that was already not resizing is left alone");
  assert.equal(workspace.resizesEnabled_, false);
});

// ── empty-input outline paths ────────────────────────────────────────────
// Every value input used to allocate a `<path>` for the drop-target placeholder
// and hide it, even though a filled input never shows one. On 11 850 blocks that
// was 5 850 nodes - 11% of the canvas - created, styled and kept in the DOM
// without ever being visible.
test("initOutlinePath defers creating the element", () => {
  const source = read(bundlePath);
  const Blockly = {
    INPUT_VALUE: 1,
    utils: {
      createSvgElement: (tag, attrs, parent) => ({ tag, attrs, parent, created: true }),
    },
  };
  const initOutline = new vm.Script(
    methodExpression(source, "Blockly.Input.prototype.initOutlinePath=function")
  ).runInNewContext({ Blockly });
  const ensure = new vm.Script(
    methodExpression(source, "Blockly.Input.prototype.ensureOutlinePath=function")
  ).runInNewContext({ Blockly });

  const parent = { id: "svgGroup" };
  const input = {
    type: Blockly.INPUT_VALUE,
    outlinePath: null,
    sourceBlock_: { workspace: { rendered: true } },
    ensureOutlinePath: ensure,
  };

  initOutline.call(input, parent);
  assert.equal(input.outlinePath, null, "no element should be created eagerly");
  assert.equal(input._wantsOutline, true, "the input should remember it wants one");
  assert.equal(input._outlineParent, parent, "the parent is remembered");

  // First real use materialises exactly one element.
  const first = input.ensureOutlinePath();
  assert.ok(first && first.created, "ensureOutlinePath creates the element");
  assert.equal(first.tag, "path");
  assert.equal(first.attrs.class, "blocklyPath");
  assert.equal(first.attrs.style, "visibility: hidden");
  assert.equal(first.parent, parent);

  // Repeated calls reuse it.
  assert.equal(input.ensureOutlinePath(), first, "the element is created once");
});

test("a non-value input never gets an outline path", () => {
  const source = read(bundlePath);
  const Blockly = { INPUT_VALUE: 1, utils: { createSvgElement: () => ({ created: true }) } };
  const initOutline = new vm.Script(
    methodExpression(source, "Blockly.Input.prototype.initOutlinePath=function")
  ).runInNewContext({ Blockly });
  const ensure = new vm.Script(
    methodExpression(source, "Blockly.Input.prototype.ensureOutlinePath=function")
  ).runInNewContext({ Blockly });

  const input = {
    type: 5, // NEXT_STATEMENT
    outlinePath: null,
    sourceBlock_: { workspace: { rendered: true } },
    ensureOutlinePath: ensure,
  };
  initOutline.call(input, {});
  assert.equal(input._wantsOutline, undefined, "statement inputs are ignored");
  assert.equal(input.ensureOutlinePath(), null, "and never create an element");
});

test("renderInputShape_ only materialises the path for an empty input", () => {
  const source = read(bundlePath);
  const flat = source.replace(/\s+/g, " ");
  assert.ok(
    flat.includes("a.connection.targetConnection?a.outlinePath:a.ensureOutlinePath()"),
    "the shape is only materialised when the input has no connected block"
  );
});

// Connecting a block disposes the input's shadow and renders the parent while the
// input is momentarily empty, which materialises and shows the outline path. The
// previous form passed `null` for a connected input, so the hide branch was dead
// code and the empty-input placeholder stayed drawn behind the inserted block -
// visible as an extra input slot around a dropped reporter.
test("renderInputShape_ hides a materialised outline once the input is filled", () => {
  const source = read(bundlePath);
  const impl = new vm.Script(
    methodExpression(source, "Blockly.BlockSvg.prototype.renderInputShape_=function")
  ).runInNewContext({
    Blockly: {
      BlockSvg: {
        INPUT_SHAPE_HEIGHT: 32,
        getInputShapeInfo_: () => ({ path: "M0,0", width: 16, argType: "text" }),
      },
    },
  });

  const makePath = () => ({
    attrs: {},
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
  });

  // A filled input with a materialised outline must hide it.
  const filledPath = makePath();
  const filled = {
    connection: { targetConnection: {}, getOutputShape: () => 2 },
    outlinePath: filledPath,
    ensureOutlinePath() {
      throw new Error("a filled input must not create an outline");
    },
  };
  impl.call({ RTL: false }, filled, 10, 20);
  assert.equal(
    filledPath.attrs.style,
    "visibility: hidden",
    "the placeholder must be hidden when the input holds a block"
  );

  // A filled input that never had an outline stays lazy and does not throw.
  let created = false;
  impl.call(
    { RTL: false },
    {
      connection: { targetConnection: {}, getOutputShape: () => 2 },
      outlinePath: null,
      ensureOutlinePath() {
        created = true;
        return null;
      },
    },
    10,
    20
  );
  assert.equal(created, false, "a filled input that never showed a placeholder creates nothing");

  // An empty input still materialises and shows the placeholder.
  const emptyPath = makePath();
  impl.call(
    { RTL: false },
    {
      connection: { targetConnection: null, getOutputShape: () => 2 },
      outlinePath: null,
      ensureOutlinePath: () => emptyPath,
    },
    10,
    20
  );
  assert.equal(emptyPath.attrs.style, "visibility: visible", "an empty input shows its placeholder");
  assert.equal(emptyPath.attrs.d, "M0,0", "the outline geometry is applied");
});

// The outline path is also written by BlockSvg.updateColour and by the
// editor-theme3 addon, which both skip a path that does not exist yet. A path
// created later must therefore carry the fill that was applied while it was
// absent, or coloured-text mode renders the placeholder uncoloured.
test("a lazily created outline path keeps the fill updateColour applied", () => {
  const source = read(bundlePath);
  const context = {
    Blockly: {
      INPUT_VALUE: 1,
      utils: {
        createSvgElement: (tag, attrs, parent) => ({
          tag,
          attrs,
          parent,
          applied: {},
          setAttribute(name, value) {
            this.applied[name] = value;
          },
        }),
      },
    },
  };
  const initOutline = new vm.Script(
    methodExpression(source, "Blockly.Input.prototype.initOutlinePath=function")
  ).runInNewContext(context);
  const ensure = new vm.Script(
    methodExpression(source, "Blockly.Input.prototype.ensureOutlinePath=function")
  ).runInNewContext(context);

  const parent = { id: "group" };
  const input = {
    type: context.Blockly.INPUT_VALUE,
    outlinePath: null,
    sourceBlock_: { workspace: { rendered: true }, getColourTertiary: () => "#3373CC" },
    ensureOutlinePath: ensure,
  };

  initOutline.call(input, parent);
  // updateColour ran while the element did not exist; it records the fill.
  input._outlineFill = "#123456";

  const path = input.ensureOutlinePath();
  assert.ok(path, "the element is created on demand");
  assert.equal(
    path.applied.fill,
    "#123456",
    "the recorded fill is applied, not the block colour"
  );

  // Without a recorded fill it falls back to the block's tertiary colour.
  const other = {
    type: context.Blockly.INPUT_VALUE,
    outlinePath: null,
    sourceBlock_: { workspace: { rendered: true }, getColourTertiary: () => "#3373CC" },
    ensureOutlinePath: ensure,
  };
  initOutline.call(other, parent);
  assert.equal(other.ensureOutlinePath().applied.fill, "#3373CC");
});

test("updateColour records the fill for a path that does not exist yet", () => {
  const source = read(bundlePath);
  const flat = source.replace(/\s+/g, " ");
  assert.ok(
    flat.includes("a._wantsOutline&&(a._outlineFill=this.getColourTertiary())"),
    "updateColour must remember the colour for a lazily created path"
  );
});

// FlyoutButtons ("Make a Variable", "Make a Block") and category labels are plain
// <g> elements under the flyout canvas with no block ancestor. The cull walk used
// to start in a "hidden" state, so those elements inherited it and were hidden
// unconditionally - which removed the custom-block and variable buttons from the
// Variables, Lists and My Blocks categories.
test("the cull does not hide flyout buttons and labels", () => {
  const { tag, cull } = loadCullHelper();

  const svg = {
    height: { baseVal: { value: 600 } },
    width: { baseVal: { value: 800 } },
    getBoundingClientRect: () => ({ top: 0, bottom: 600, left: 0, right: 800 }),
  };
  const canvas = {
    tagName: "g",
    style: { display: "" },
    children: [],
    getAttribute: (n) => (n === "class" ? "blocklyFlyout" : ""),
    getBoundingClientRect: () => ({ top: 0, bottom: 600, left: 0, right: 250 }),
  };

  // A flyout button: no block ancestor, inside the viewport.
  const makeButton = (text, top) => {
    const g = {
      tagName: "g",
      style: { display: "" },
      children: [],
      attrs: { class: "blocklyFlyoutButton" },
      getAttribute(n) {
        return this.attrs[n] == null ? null : this.attrs[n];
      },
      getBoundingClientRect: () => ({ top, bottom: top + 28, left: 10, right: 140, width: 130, height: 28 }),
    };
    g.textContent = text;
    return g;
  };

  const visibleButton = makeButton("Make a Variable", 40);
  const offscreenButton = makeButton("Far Away Button", 2000);
  canvas.children.push(visibleButton, offscreenButton);

  const workspace = {
    scale: 1,
    getCanvas: () => canvas,
    getParentSvg: () => svg,
    getAllBlocks: () => [],
    isFlyout: true,
  };

  const fn = new vm.Script(
    "(function(){ " + tag + "\n" + cull + "\n return cullBlockContents; })()"
  ).runInNewContext({});
  fn.call({}, { x: 0, y: 0 }, { workspace });

  assert.notEqual(
    visibleButton.style.display,
    "none",
    "a button inside the viewport must stay visible"
  );
  assert.equal(
    offscreenButton.style.display,
    "none",
    "a button outside the viewport is culled like anything else"
  );
});

// ── bounding box cache ────────────────────────────────────────────────────
test("the bounding box cache is exact and invalidated by resizeContents", () => {
  const source = read(bundlePath);
  const impl = new vm.Script(
    methodExpression(source, "Blockly.WorkspaceSvg.prototype.getBlocksBoundingBox=function")
  ).runInNewContext({});

  const block = {
    rect: { topLeft: { x: 10, y: 20 }, bottomRight: { x: 110, y: 120 } },
    getBoundingRectangle() {
      return this.rect;
    },
  };
  const workspace = {
    _bboxCache: null,
    _bboxDirty: 0,
    _bboxEpoch: -1,
    getTopBlocks: () => [block],
    getTopComments: () => [],
  };

  const first = impl.call(workspace);
  assert.deepEqual({ ...first }, { x: 10, y: 20, width: 100, height: 100 });

  // An unchanged workspace reuses the cached value but hands out a fresh object,
  // because callers are allowed to mutate what they get back.
  const repeat = impl.call(workspace);
  assert.deepEqual({ ...repeat }, { x: 10, y: 20, width: 100, height: 100 });
  assert.notEqual(repeat, first, "a cached lookup still returns a new object");

  // Moving the block and bumping the epoch invalidates it.
  block.rect = { topLeft: { x: 500, y: 300 }, bottomRight: { x: 600, y: 400 } };
  workspace._bboxCache = null; // what resizeContents does
  workspace._bboxDirty += 1;
  const second = impl.call(workspace);
  assert.deepEqual({ ...second }, { x: 500, y: 300, width: 100, height: 100 });
});

// ── zoom matrix ───────────────────────────────────────────────────────────
test("readCanvasCTM reproduces getCTM from the transform attribute", () => {
  const source = read(bundlePath);
  assert.ok(source.includes(perf.HELPERS_BEGIN), "helper prelude should be present");

  // A minimal SVGMatrix: createSVGMatrix returns an object with identity values
  // that parse errors fall back to getCTM for.
  const makeMatrix = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  const canvas = {
    _attr: "translate(310,0) scale(0.675)",
    getAttribute(name) {
      return name === "transform" ? this._attr : null;
    },
    ownerSVGElement: { createSVGMatrix: makeMatrix },
    getCTM() {
      throw new Error("getCTM must not be called when the attribute is readable");
    },
  };
  const readCanvasCTM = new vm.Script(readCanvasCTMExpression(source)).runInNewContext({
    parseFloat,
    isFinite,
    Set,
  });
  const matrix = readCanvasCTM(canvas);

  assert.equal(matrix.a, 0.675);
  assert.equal(matrix.d, 0.675);
  assert.equal(matrix.e, 310);
  assert.equal(matrix.f, 0);
});

test("readCanvasCTM falls back to getCTM for an unparseable transform", () => {
  const source = read(bundlePath);
  let called = false;
  const canvas = {
    getAttribute: () => "matrix(1 0 0 1 0 0)",
    ownerSVGElement: { createSVGMatrix: () => ({}) },
    getCTM() {
      called = true;
      return { a: 2, e: 7, f: 9 };
    },
  };
  const readCanvasCTM = new vm.Script(readCanvasCTMExpression(source)).runInNewContext({
    parseFloat,
    isFinite,
    Set,
  });
  readCanvasCTM(canvas);
  assert.equal(called, true, "an unrecognised transform must use the real getCTM");
});

test("zoom keeps the scale round-trip exact", () => {
  const source = read(bundlePath);

  // Enough of a workspace to run the rewritten zoom.
  // The subset of SVGMatrix that zoom() uses.
  const makeMatrix = (a = 1, e = 0, f = 0) => ({
    a,
    b: 0,
    c: 0,
    d: a,
    e,
    f,
    inverse() {
      return makeMatrix(1 / a, -e / a, -f / a);
    },
    translate(tx, ty) {
      return makeMatrix(a, e + tx * a, f + ty * a);
    },
    scale(k) {
      return makeMatrix(a * k, e, f);
    },
  });
  const canvas = {
    getAttribute: () => "translate(0,0) scale(1)",
    ownerSVGElement: { createSVGMatrix: () => makeMatrix() },
    getCTM: () => makeMatrix(),
    _cachedCTM: null,
  };
  const workspace = {
    scale: 1,
    scrollX: 0,
    scrollY: 0,
    options: { zoomOptions: { scaleSpeed: 1.2, maxScale: 3, minScale: 0.3 } },
    getMetrics: () => ({ absoluteLeft: 0, absoluteTop: 0 }),
    getParentSvg: () => ({ createSVGPoint: () => ({ x: 0, y: 0, matrixTransform() { return { x: 0, y: 0 }; } }) }),
    getCanvas: () => canvas,
    setScale(value) {
      this.scale = value;
    },
    scrollbar: { resize() {}, set() {} },
  };
  const Blockly = {
    WidgetDiv: { hide() {} },
    DropDownDiv: { hideWithoutAnimation() {} },
  };
  const readCanvasCTM = new vm.Script(readCanvasCTMExpression(source)).runInNewContext({
    parseFloat,
    isFinite,
    Set,
  });
  const impl = new vm.Script(
    methodExpression(source, "Blockly.WorkspaceSvg.prototype.zoom=function")
  ).runInNewContext({ Blockly, readCanvasCTM });

  impl.call(workspace, 100, 100, 1);
  const zoomedIn = workspace.scale;
  assert.ok(zoomedIn > 1, "zooming in increases the scale");

  impl.call(workspace, 100, 100, -1);
  assert.ok(Math.abs(workspace.scale - 1) < 1e-9, "zooming back out restores the original scale");
});

// ── observe/unobserve index ───────────────────────────────────────────────
test("observe and unobserve keep the list and the index consistent", () => {
  const source = read(bundlePath);
  const context = { Blockly: {}, Set };
  const observe = new vm.Script(
    methodExpression(source, "Blockly.IntersectionObserver.prototype.observe=function")
  ).runInNewContext(context);
  const unobserve = new vm.Script(
    methodExpression(source, "Blockly.IntersectionObserver.prototype.unobserve=function")
  ).runInNewContext(context);

  const observer = { observing: [], _observed: null };
  const a = { id: "a" };
  const b = { id: "b" };
  const c = { id: "c" };

  observe.call(observer, a);
  observe.call(observer, b);
  observe.call(observer, a); // duplicate must not be added
  assert.equal(observer.observing.length, 2, "duplicates are ignored");

  observe.call(observer, c);
  assert.equal(observer.observing.length, 3);

  unobserve.call(observer, b);
  assert.deepEqual(
    observer.observing.map((x) => x.id).sort(),
    ["a", "c"],
    "the unobserved block is gone"
  );
  assert.equal(observer._observed.has(b), false, "the index forgets it too");
  assert.equal(observer.observing.every((x) => observer._observed.has(x)), true);

  // Re-observing after unobserve works.
  observe.call(observer, b);
  assert.equal(observer.observing.length, 3);
  assert.equal(observer._observed.has(b), true);
});

test("unobserve of an unknown block is a no-op", () => {
  const source = read(bundlePath);
  const unobserve = new vm.Script(
    methodExpression(source, "Blockly.IntersectionObserver.prototype.unobserve=function")
  ).runInNewContext({ Blockly: {}, Set });
  const observer = { observing: [], _observed: null };
  observer.observing.push({ id: "x" });
  const before = observer.observing.slice();
  unobserve.call(observer, { id: "nope" });
  assert.deepEqual(observer.observing, before);
});

// ── intra-stack culling ──────────────────────────────────────────────────
// `updateIntersectionObserver` only observes top-level blocks, so one script with
// thousands of blocks in a single stack was rendered in full wherever the
// viewport was: 19 990 nodes and 398 ms per scroll frame on a 3 000-block thread.
//
// The cull cannot hide a nested block's <g>: each block's group is a child of its
// parent block's group, so hiding it hides the whole rest of the stack. It hides
// the block's own content instead and leaves the child group alone.
function extractFunction(source, name) {
  const start = source.indexOf("function " + name + "(");
  assert.notEqual(start, -1, name + " should be inlined");
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error("unterminated " + name);
}

/**
 * Returns the inlined cull helper. The block back-pointer is stamped at block
 * creation (`initSvg`) rather than rebuilt by a per-frame walk, so there is no
 * `tagBlockGroups` to inline any more - mocks are expected to set
 * `group.__blocklyBlock` themselves.
 */
function loadCullHelper() {
  const source = read(bundlePath);
  const cull = extractFunction(source, "cullBlockContents");
  assert.equal(
    source.includes("function tagBlockGroups("),
    false,
    "tagBlockGroups should not be inlined; tagging happens in initSvg"
  );
  return { tag: "", cull, source };
}

function makeElement(className, transform) {
  return {
    tagName: "g",
    style: { display: "" },
    children: [],
    attrs: { class: className || "", transform: transform || "" },
    // The level-of-detail pass toggles a class on the canvas.
    classList: {
      add() {},
      remove() {},
      contains() {
        return false;
      },
    },
    getAttribute(name) {
      return this.attrs[name] == null ? null : this.attrs[name];
    },
    append(child) {
      this.children.push(child);
      return child;
    },
  };
}

function buildWorkspace() {
  // canvas -> hat -> block2 -> block3 -> ...
  const canvas = makeElement("", "");
  const svg = { height: { baseVal: { value: 600 } }, width: { baseVal: { value: 800 } } };

  const blocks = [];
  const makeBlock = (height, y) => {
    const group = makeElement("blocklyDraggable", "translate(40, " + y + ")");
    const path = makeElement("", "");
    path.tagName = "path";
    group.append(path);
    const text = makeElement("", "");
    text.tagName = "text";
    group.append(text);
    const block = {
      height,
      svgPath_: path,
      getSvgRoot: () => group,
    };
    group.__blocklyBlock = block;
    blocks.push(block);
    return group;
  };

  let parent = canvas;
  for (let i = 0; i < 40; i++) {
    const group = makeBlock(48, i * 40);
    group.attrs.transform = "translate(0, " + i * 40 + ")";
    parent.append(group);
    parent = group; // nest the next block inside this one, as Blockly does
  }

  const workspace = {
    scale: 1,
    getCanvas: () => canvas,
    getParentSvg: () => svg,
    getAllBlocks: () => blocks,
  };
  return { workspace, canvas, blocks, svg };
}

test("cull hides a block's own content but not the child stack", () => {
  const { tag, cull } = loadCullHelper();
  const { workspace, canvas, blocks } = buildWorkspace();

  const fn = new vm.Script(
    "(function(){ " + tag + "\n" + cull + "\n return cullBlockContents; })()"
  ).runInNewContext({});

  fn.call({}, { x: 0, y: 0 }, { workspace });

  // The first block is on screen at y=0, so it stays drawn.
  assert.notEqual(blocks[0].svgPath_.style.display, "none", "the on-screen block keeps its path");

  // A block far down the stack is off screen and must be hidden.
  const far = blocks[30];
  assert.equal(far.svgPath_.style.display, "none", "an off-screen block is hidden");

  // Its child group must NOT be hidden, or the rest of the stack disappears.
  const group = far.getSvgRoot();
  const childBlockGroup = group.children.find(
    (c) => (c.getAttribute("class") || "").indexOf("blocklyDraggable") !== -1
  );
  assert.ok(childBlockGroup, "the next block group is present");
  assert.notEqual(
    childBlockGroup.style.display,
    "none",
    "the child block's group must stay visible so its own decision applies"
  );

  // Scrolling far down must reveal that block again. The fixture nests each
  // block inside the previous one, so block N's surface Y is the sum
  // 40 + 80 + ... + N*40 rather than N*40.
  let surfaceY = 0;
  for (let i = 0; i <= 30; i++) surfaceY += i * 40;
  const reveal = new vm.Script(
    "(function(){ " + tag + "\n" + cull + "\n return cullBlockContents; })()"
  ).runInNewContext({});
  reveal.call({}, { x: 0, y: -surfaceY + 40 }, { workspace });
  assert.notEqual(far.svgPath_.style.display, "none", "scrolling back reveals the block");
});

test("cull decisions are stable across repeated passes", () => {
  const { tag, cull } = loadCullHelper();
  const { workspace, blocks } = buildWorkspace();
  const fn = new vm.Script(
    "(function(){ " + tag + "\n" + cull + "\n return cullBlockContents; })()"
  ).runInNewContext({});

  fn.call({}, { x: 0, y: 0 }, { workspace });
  const snapshot = blocks.map((b) => b.svgPath_.style.display);

  for (let i = 0; i < 5; i++) fn.call({}, { x: 0, y: 0 }, { workspace });
  assert.deepEqual(
    blocks.map((b) => b.svgPath_.style.display),
    snapshot,
    "the same viewport must produce the same decisions"
  );
});

test("cull leaves a block alone when it is inside the margin", () => {
  const { tag, cull } = loadCullHelper();
  const { workspace, blocks, svg } = buildWorkspace();
  const fn = new vm.Script(
    "(function(){ " + tag + "\n" + cull + "\n return cullBlockContents; })()"
  ).runInNewContext({});

  // Place the canvas so block 30 sits just below the viewport but inside the
  // 400px margin: it must stay drawn so it does not pop in while scrolling.
  let blockY = 0;
  for (let i = 0; i <= 30; i++) blockY += i * 40;
  // Put the block 100px below the bottom edge: inside the 400px margin.
  fn.call({}, { x: 0, y: -(blockY - svg.height.baseVal.value + 100) }, { workspace });
  assert.notEqual(
    blocks[30].svgPath_.style.display,
    "none",
    "a block inside the margin stays drawn"
  );
});

test("the cull is wired into the intersection pass", () => {
  const source = read(bundlePath);
  const flat = source.replace(/\s+/g, " ");
  assert.ok(
    flat.includes("cullBlockContents(a,this)"),
    "checkForIntersections must run the cull after updating stack visibility"
  );
});

// ── GUI scroll-metrics coalescing ────────────────────────────────────────
// This is the fix for the remaining scroll jank. The editor registers
// `onWorkspaceMetricsChange` on `workspace.translate`, and that callback
// dispatches a redux update through setTimeout; the reducer rebuilds
// `scratchGui.workspaceMetrics`, so every scroll frame re-rendered the editor
// shell. Measured on a 12 000-block workspace: 460 ms average frames with the
// listener, 16.8 ms once coalesced.
const guiBundlePath = path.join(
  root,
  "build",
  "js",
  "editor~embed~fullscreen~player~playground.js"
);

test("the GUI installs throttled metrics listeners", () => {
  const source = read(guiBundlePath);
  assert.ok(
    source.includes("const addThrottledFunctionListener = (object, property, callback, waitMs) =>"),
    "the throttled helper should be inlined"
  );
  assert.equal(
    (source.match(/addThrottledFunctionListener\(this\.workspace/g) || []).length,
    2,
    "both translate and zoom should use the throttled helper"
  );
  assert.equal(
    source.includes("addFunctionListener(this.workspace, 'translate'"),
    false,
    "the unthrottled translate listener should be gone"
  );
});

test("the throttled helper fires once per window and keeps the trailing call", () => {
  const source = read(guiBundlePath);
  const start = source.indexOf(
    "const addThrottledFunctionListener = (object, property, callback, waitMs) => {"
  );
  assert.notEqual(start, -1, "helper should be present");
  let depth = 0;
  let end = -1;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  const decl = source.slice(start, end);

  // Run it with a fake timer so the window behaviour is deterministic.
  const timers = [];
  const context = {
    setTimeout: (fn, ms) => {
      const handle = { fn, ms };
      timers.push(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      const index = timers.indexOf(handle);
      if (index !== -1) timers.splice(index, 1);
    },
    Date: { now: () => context.__now },
    __now: 0,
  };
  // `decl` is `const addThrottledFunctionListener = (...) => {...};`; evaluate
  // just the arrow function and hand back the result.
  const body = decl.slice(decl.indexOf("=") + 1).replace(/;\s*$/, "");
  const addThrottled = new vm.Script(`(${body})`).runInNewContext(context);

  let calls = 0;
  const target = {
    translate() {
      return "result";
    },
  };
  addThrottled(target, "translate", () => calls++, 150);

  // The wrapped function still runs and still returns the original result.
  assert.equal(target.translate(), "result", "the wrapped call must keep its result");

  // First call is immediate (lastCall starts at 0).
  assert.equal(calls, 1, "the first call runs immediately");

  // Rapid calls inside the window must not dispatch again.
  context.__now = 20;
  target.translate();
  target.translate();
  target.translate();
  assert.equal(calls, 1, "calls inside the window are coalesced");
  assert.equal(timers.length, 1, "exactly one trailing timer is scheduled");

  // Advancing past the window fires the trailing call exactly once.
  context.__now = 150;
  const pending = timers.shift();
  pending.fn();
  assert.equal(calls, 2, "the trailing call runs once");

  // And a call after the window runs immediately again.
  context.__now = 400;
  target.translate();
  assert.equal(calls, 3, "a call after the window is immediate");
});

// ── workspace render ─────────────────────────────────────────────────────
test("workspace render only re-renders blocks that were not rendered", () => {
  const source = read(bundlePath);
  const impl = new vm.Script(
    methodExpression(source, "Blockly.WorkspaceSvg.prototype.render=function")
  ).runInNewContext({});

  const rendered = { rendered: true, renders: 0, render() { this.renders++; } };
  const fresh = { rendered: false, renders: 0, render() { this.renders++; } };
  const workspace = { getAllBlocks: () => [rendered, fresh] };

  impl.call(workspace);
  assert.equal(rendered.renders, 0, "an already-rendered block is skipped");
  assert.equal(fresh.renders, 1, "an unrendered block is drawn");
});
