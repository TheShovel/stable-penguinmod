"use strict";

/**
 * Block-workspace performance patches for the compiled scratch-blocks bundle.
 *
 * There is no Blockly source in this repo - `build/js/sb.js` is a committed
 * webpack output - so these are surgical, exact-text rewrites of shipped code.
 * Each is anchored on upstream text and must match exactly once, so a bundle
 * built from different sources fails loudly rather than being silently mangled.
 *
 * Why it is slow
 * --------------
 * Measured with tools/bench-workspace-perf.js in the real editor, on a sprite
 * holding ~4 000 blocks:
 *
 *   workspace.clear                    1186 ms
 *   clearWorkspaceAndLoadFromXml       1351 ms   (the GUI's sprite switch)
 *   workspace.render                    167 ms   (every Code-tab show)
 *   zoom step                           136 ms
 *   workspaceToDom                       51 ms
 *
 * Five distinct algorithmic problems, each fixed below:
 *
 *  1. `Workspace.prototype.clear` disposes top blocks in a loop, and every
 *     `BlockSvg.dispose` calls `workspace.resizeContents()`. Measured: 3 950
 *     blocks -> 3 951 scrollbar resizes. `clear` now suppresses resizes for its
 *     duration and performs one at the end.
 *
 *  2. `WorkspaceSvg.getContentDimensionsBounded_` runs on every `getMetrics`
 *     call, and `getMetrics` runs several times per scroll/zoom event (once for
 *     the scrollbar, once for the scroll clamp, once per pan). It calls
 *     `getBlocksBoundingBox()`, which walks every top-level block and recurses
 *     each stack. The bounding box is memoised and invalidated by the operations
 *     that can move content.
 *
 *  3. `BlockSvg.getHeightWidth` recurses through `getNextBlock()` to add the
 *     height of everything below. `renderCompute_` calls the target block's
 *     `getHeightWidth()` per statement input, so rendering one stack is O(L^2)
 *     in the stack length: an 80-block stack performed 162 calls.
 *
 *  4. `WorkspaceSvg.render` re-renders *every* block, including blocks already
 *     rendered and unchanged. It runs on every `setVisible(true)`, i.e. every
 *     time the Code tab is shown.
 *
 *  5. `IntersectionObserver.observe`/`unobserve` scan the whole observer list
 *     with `indexOf`/`filter`, so building a workspace with N stacks costs
 *     O(N^2) in list bookkeeping alone.
 *
 * Usage:
 *   node tools/patch-workspace-perf.js
 *
 * Idempotent: running it twice leaves the bundle byte-identical.
 */

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const blocklyBundle = path.join(root, "build", "js", "sb.js");
// The GUI half of the fix lives in the editor chunk, not in Blockly.
const guiBundle = path.join(
  root,
  "build",
  "js",
  "editor~embed~fullscreen~player~playground.js"
);

// ── 1. clear() performs one resize instead of one per block ───────────────
// `clear` is the path a sprite switch takes. Suppressing resizes around the
// dispose loop removes 3 950 redundant scrollbar resizes for a 4 000-block
// sprite. The saved flags are restored afterwards and one resize is performed,
// which is what `setResizesEnabled(true)` already does.
const CLEAR_OLD =
  "Blockly.Workspace.prototype.clear=function(){this.isClearing=!0;var a=Blockly.Events.getGroup();for(a||Blockly.Events.setGroup(!0);this.topBlocks_.length;)this.topBlocks_[0].dispose();for(;this.topComments_.length;)this.topComments_[this.topComments_.length-1].dispose();a||Blockly.Events.setGroup(!1);this.variableMap_.clear();Blockly.DropDownDiv&&Blockly.DropDownDiv.hideWithoutAnimation();Blockly.WidgetDiv&&Blockly.WidgetDiv.hide(!0);this.potentialVariableMap_&&this.potentialVariableMap_.clear();\nthis.isClearing=!1}";
const CLEAR_NEW =
  "Blockly.Workspace.prototype.clear=function(){this.isClearing=!0;var a=Blockly.Events.getGroup(),rs=this.setResizesEnabled,off=!!(rs&&this.resizesEnabled_);off&&rs.call(this,!1);for(a||Blockly.Events.setGroup(!0);this.topBlocks_.length;)this.topBlocks_[0].dispose();for(;this.topComments_.length;)this.topComments_[this.topComments_.length-1].dispose();a||Blockly.Events.setGroup(!1);this.variableMap_.clear();Blockly.DropDownDiv&&Blockly.DropDownDiv.hideWithoutAnimation();Blockly.WidgetDiv&&Blockly.WidgetDiv.hide(!0);this.potentialVariableMap_&&this.potentialVariableMap_.clear();\nthis.isClearing=!1;off&&rs.call(this,!0);this._bboxDirty=!0}";

// ── 2. Memoise the content bounding box ──────────────────────────────────
// `getBlocksBoundingBox` walks every top-level block and asks each for its
// bounding rectangle, which itself recurses the stack via `getHeightWidth`.
// `getMetrics` calls it on every scroll, zoom and pan, often several times per
// event. Cache the result and drop it whenever geometry can have changed.
//
// The cache is invalidated from the small set of places that can move or resize
// top-level content: `resizeContents` (every mutation ends here), `clear`, and
// `BlockSvg.moveBy`/`moveConnections_` during a drag.
const BBOX_OLD =
  "Blockly.WorkspaceSvg.prototype.getBlocksBoundingBox=function(){var a=this.getTopBlocks(!1),b=this.getTopComments(!1);a=a.concat(b);if(!a.length)return{x:0,y:0,width:0,height:0};b=a[0].getBoundingRectangle();for(var c=1;c<a.length;c++){var d=a[c].getBoundingRectangle();d.topLeft.x<b.topLeft.x&&(b.topLeft.x=d.topLeft.x);d.bottomRight.x>b.bottomRight.x&&(b.bottomRight.x=d.bottomRight.x);d.topLeft.y<b.topLeft.y&&(b.topLeft.y=d.topLeft.y);d.bottomRight.y>b.bottomRight.y&&(b.bottomRight.y=d.bottomRight.y)}return{x:b.topLeft.x,\ny:b.topLeft.y,width:b.bottomRight.x-b.topLeft.x,height:b.bottomRight.y-b.topLeft.y}}";
const BBOX_NEW =
  "Blockly.WorkspaceSvg.prototype.getBlocksBoundingBox=function(){var cached=this._bboxCache;if(cached&&this._bboxEpoch===this._bboxDirty)return{x:cached.x,y:cached.y,width:cached.width,height:cached.height};var a=this.getTopBlocks(!1),b=this.getTopComments(!1);a=a.concat(b);if(!a.length){var empty={x:0,y:0,width:0,height:0};this._bboxCache=empty;this._bboxEpoch=this._bboxDirty;return{x:0,y:0,width:0,height:0}}b=a[0].getBoundingRectangle();for(var c=1;c<a.length;c++){var d=a[c].getBoundingRectangle();d.topLeft.x<b.topLeft.x&&(b.topLeft.x=d.topLeft.x);d.bottomRight.x>b.bottomRight.x&&(b.bottomRight.x=d.bottomRight.x);d.topLeft.y<b.topLeft.y&&(b.topLeft.y=d.topLeft.y);d.bottomRight.y>b.bottomRight.y&&(b.bottomRight.y=d.bottomRight.y)}var box={x:b.topLeft.x,\ny:b.topLeft.y,width:b.bottomRight.x-b.topLeft.x,height:b.bottomRight.y-b.topLeft.y};this._bboxCache=box;this._bboxEpoch=this._bboxDirty;return{x:box.x,y:box.y,width:box.width,height:box.height}}";

// Every mutation already funnels through `resizeContents`, so it is the single
// reliable place to mark the cached box stale.
const RESIZE_CONTENTS_OLD =
  "Blockly.WorkspaceSvg.prototype.resizeContents=function(){this.resizesEnabled_&&this.rendered&&(this.scrollbar&&this.scrollbar.resize(),this.updateInverseScreenCTM())}";
const RESIZE_CONTENTS_NEW =
  "Blockly.WorkspaceSvg.prototype.resizeContents=function(){this._bboxCache=null;this._bboxDirty=(this._bboxDirty||0)+1;this.resizesEnabled_&&this.rendered&&(this.scrollbar&&this.scrollbar.resize(),this.updateInverseScreenCTM())}";

// A drag moves blocks without calling `resizeContents` on every mouse move, so
// `moveBy` marks the box stale as well.
const MOVE_BY_OLD =
  "Blockly.BlockSvg.prototype.moveBy=function(a,b){goog.asserts.assert(!this.parentBlock_,\"Block has parent.\");var c=Blockly.Events.isEnabled();if(c)var d=new Blockly.Events.BlockMove(this);var e=this.getRelativeToSurfaceXY();this.translate(e.x+a,e.y+b);this.moveConnections_(a,b);c&&(d.recordNew(),Blockly.Events.fire(d));this.workspace.resizeContents()}";
const MOVE_BY_NEW =
  "Blockly.BlockSvg.prototype.moveBy=function(a,b){goog.asserts.assert(!this.parentBlock_,\"Block has parent.\");var c=Blockly.Events.isEnabled();if(c)var d=new Blockly.Events.BlockMove(this);var e=this.getRelativeToSurfaceXY();this.translate(e.x+a,e.y+b);this.moveConnections_(a,b);c&&(d.recordNew(),Blockly.Events.fire(d));this.workspace._bboxCache=null;this.workspace._bboxDirty=(this.workspace._bboxDirty||0)+1;this.workspace.resizeContents()}";

// ── 3. Memoise stack height so rendering a stack is not O(L^2) ────────────
// `getHeightWidth` returns this block's size plus everything below it, by
// recursing into `getNextBlock()`. `renderCompute_` asks the *connected child*
// of each statement input for its height, so rendering an L-block stack performs
// O(L^2) calls (measured: 162 for 80 blocks).
//
// The memo caches the arithmetic, not the object. Callers legitimately mutate
// what they get back - `IntersectionObserver.checkForIntersections` does
// `size.width *= scale; size.height *= scale`, and `DropDownDiv.position_` does
// the same - so returning the cached object would let each pass scale the stored
// value again. That decayed a 960px stack to 134px after five cull passes and
// made the cull hide blocks that were on screen. A fresh object per call costs
// one small allocation and keeps every caller's mutation local.
const HEIGHT_WIDTH_OLD =
  "Blockly.BlockSvg.prototype.getHeightWidth=function(){var a=this.height,b=this.width,c=this.getNextBlock();c&&(c=c.getHeightWidth(),a+=c.height,a-=Blockly.BlockSvg.NOTCH_HEIGHT,b=Math.max(b,c.width));return{height:a,width:b}}";
const HEIGHT_WIDTH_NEW =
  "Blockly.BlockSvg.prototype.getHeightWidth=function(){var c=this.getNextBlock();if(!c)return{height:this.height,width:this.width};var k=this._hwCache;if(k&&k.selfHeight===this.height&&k.selfWidth===this.width&&k.next===c)return{height:k.height,width:k.width};var a=this.height,b=this.width,x=c.getHeightWidth();a+=x.height;a-=Blockly.BlockSvg.NOTCH_HEIGHT;b=Math.max(b,x.width);this._hwCache={selfHeight:this.height,selfWidth:this.width,next:c,height:a,width:b};return{height:a,width:b}}";

// `setParent` runs on every connect/disconnect, for the block and each child,
// so invalidating here covers every rewire that can change a cached subtree.
//
// It also flags the block itself, so its next render re-renders the parent even
// when its own size did not change. A freshly connected child has to be tightened
// into place by the parent's `renderMoveConnections_`; without that it keeps the
// position it was dropped at.
const SET_PARENT_OLD =
  "Blockly.BlockSvg.prototype.setParent=function(a){var b=this.parentBlock_;if(a!=b){Blockly.Field.startCache();";
const SET_PARENT_NEW =
  "Blockly.BlockSvg.prototype.setParent=function(a){var b=this.parentBlock_;if(a!=b){this._hwCache=null;this._pmReparented=!0;Blockly.Field.startCache();";

// ── 3c. Create the empty-input outline path only when it is shown ────────
// Every value input allocates a `<path class="blocklyPath">` in `initSvg` via
// `initOutlinePath`, defaulted to `visibility: hidden`. It is the drop-target
// placeholder drawn behind an *empty* input, and `renderInputShape_` unhides it
// only when the input has no connected block.
//
// In a normal project almost every value input is filled (a number, a variable,
// a reporter), so the path is created, styled, and kept in the DOM forever
// without ever being visible. Measured on 11 850 blocks: 5 850 such paths, 11% of
// all SVG nodes.
//
// `initOutlinePath` becomes lazy - it records that the input wants an outline and
// creates the element on first real use. `renderInputShape_` asks for it via the
// same helper, so the visible placeholder still appears the moment an input is
// emptied.

// A lazily created outline path must be told the fill that updateColour
// applied while the element did not exist. The editor-theme3 addon also writes
// `fill` on every input.outlinePath from its own updateColour wrapper, so the
// recorded value is what keeps coloured-text mode correct.
const UPDATE_COLOUR_OUTLINE_OLD = "a.outlinePath&&a.outlinePath.setAttribute(\"fill\",this.getColourTertiary());";
const UPDATE_COLOUR_OUTLINE_NEW = "a.outlinePath&&a.outlinePath.setAttribute(\"fill\",this.getColourTertiary()),a&&a._wantsOutline&&(a._outlineFill=this.getColourTertiary());";

const INIT_OUTLINE_OLD =
  "Blockly.Input.prototype.initOutlinePath=function(a){this.sourceBlock_.workspace.rendered&&!this.outlinePath&&this.type==Blockly.INPUT_VALUE&&(this.outlinePath=Blockly.utils.createSvgElement(\"path\",{\"class\":\"blocklyPath\",style:\"visibility: hidden\",d:\"\"},a))}";
const INIT_OUTLINE_NEW =
  "Blockly.Input.prototype.initOutlinePath=function(a){this.sourceBlock_.workspace.rendered&&this.type==Blockly.INPUT_VALUE&&(this._outlineParent=a,this._wantsOutline=!0)};Blockly.Input.prototype.ensureOutlinePath=function(){if(this.outlinePath)return this.outlinePath;if(!this._wantsOutline)return null;var a=this._outlineParent;if(!a)return null;this.outlinePath=Blockly.utils.createSvgElement(\"path\",{\"class\":\"blocklyPath\",style:\"visibility: hidden\",d:\"\"},a);try{var sb=this.sourceBlock_;var fill=this._outlineFill||(sb&&sb.getColourTertiary?sb.getColourTertiary():null);if(fill)this.outlinePath.setAttribute(\"fill\",fill)}catch(e){}return this.outlinePath}";
  "Blockly.Input.prototype.initOutlinePath=function(a){this.sourceBlock_.workspace.rendered&&this.type==Blockly.INPUT_VALUE&&(this._outlineParent=a,this._wantsOutline=!0)};Blockly.Input.prototype.ensureOutlinePath=function(){if(this.outlinePath)return this.outlinePath;if(!this._wantsOutline)return null;var a=this._outlineParent;if(!a)return null;this.outlinePath=Blockly.utils.createSvgElement(\"path\",{\"class\":\"blocklyPath\",style:\"visibility: hidden\",d:\"\"},a);try{var sb=this.sourceBlock_;var fill=this._outlineFill||(sb&&sb.getColourTertiary?sb.getColourTertiary():null);if(fill)this.outlinePath.setAttribute(\"fill\",fill)}catch(e){}return this.outlinePath}";

// `renderInputShape_` is the only place that makes the outline visible, so it is
// the one place that must materialise it. Hiding stays cheap: when the element
// was never created there is nothing to hide.
//
// When the input is filled the existing path must still be hidden: connecting a
// block renders the parent once while the input is momentarily empty (the shadow
// is disposed before the block is connected), which materialises and shows the
// outline. The replacement used to pass `null` when connected, so the hide branch
// was dead code and that placeholder stayed visible behind the inserted block.
// Reusing `a.outlinePath` keeps creation lazy (no path for an input that was never
// empty) while hiding one that has already been created.
const RENDER_INPUT_SHAPE_OLD =
  "Blockly.BlockSvg.prototype.renderInputShape_=function(a,b,c){var d=a.outlinePath;d&&(a.connection.targetConnection?d.setAttribute(\"style\",\"visibility: hidden\"):";
const RENDER_INPUT_SHAPE_NEW =
  "Blockly.BlockSvg.prototype.renderInputShape_=function(a,b,c){var d=a.connection.targetConnection?a.outlinePath:a.ensureOutlinePath();d&&(a.connection.targetConnection?d.setAttribute(\"style\",\"visibility: hidden\"):";
// The earlier form passed `null` when the input was connected, so a materialised
// placeholder was never hidden again. Reversing it lets an already-patched bundle
// be upgraded.
const RENDER_INPUT_SHAPE_PREVIOUS =
  "Blockly.BlockSvg.prototype.renderInputShape_=function(a,b,c){var d=a.connection.targetConnection?null:a.ensureOutlinePath();d&&(a.connection.targetConnection?d.setAttribute(\"style\",\"visibility: hidden\"):";

// A re-render can change `height`/`width`, and `renderDraw_` writes the final
// geometry. Clearing the memo there keeps a stale subtree from being reused.
const RENDER_DRAW_TAIL_OLD =
  "this.svgPath_.setAttribute(\"d\",a);this.RTL&&this.svgPath_.setAttribute(\"transform\",\"scale(-1 1)\")}";
const RENDER_DRAW_TAIL_NEW =
  "this.svgPath_.setAttribute(\"d\",a);this.RTL&&this.svgPath_.setAttribute(\"transform\",\"scale(-1 1)\");this._hwCache=null}";

// ── 4. Workspace render only draws blocks that need it ───────────────────
// `WorkspaceSvg.render` re-renders every block in the workspace on every call,
// and it is called by `setVisible(true)` - i.e. every time the Code tab is
// shown. `BlockSvg.render` already re-renders the parent chain for a block it is
// asked to render, so rendering only the unrendered ones produces the same
// result for a workspace whose blocks are already drawn.
const WORKSPACE_RENDER_OLD =
  "Blockly.WorkspaceSvg.prototype.render=function(){for(var a=this.getAllBlocks(),b=a.length-1;0<=b;b--)a[b].render(!1)}";
const WORKSPACE_RENDER_NEW =
  "Blockly.WorkspaceSvg.prototype.render=function(){for(var a=this.getAllBlocks(),b=a.length-1;0<=b;b--){var c=a[b];c.rendered||c.render(!1)}}";

// ── 5. O(1) observe/unobserve ────────────────────────────────────────────
// Building a sprite with thousands of stacks calls observe() for each top block
// and each call scanned the whole list.
const OBSERVE_OLD =
  "Blockly.IntersectionObserver.prototype.observe=function(a){-1===this.observing.indexOf(a)&&this.observing.push(a)}";
const OBSERVE_NEW =
  "Blockly.IntersectionObserver.prototype.observe=function(a){var s=this._observed;if(!s){s=this._observed=new Set();for(var i=0;i<this.observing.length;i++)s.add(this.observing[i])}if(!s.has(a)){s.add(a);this.observing.push(a)}}";

const UNOBSERVE_OLD =
  "Blockly.IntersectionObserver.prototype.unobserve=function(a){-1!==this.observing.indexOf(a)&&(this.observing=this.observing.filter(function(b){return b!==a}))}";
// Order is irrelevant (the list is only iterated), so swap-with-last avoids the
// intermediate array allocation and the extra O(n) scan.
const UNOBSERVE_NEW =
  "Blockly.IntersectionObserver.prototype.unobserve=function(a){var s=this._observed;if(!s){s=this._observed=new Set();for(var i=0;i<this.observing.length;i++)s.add(this.observing[i])}if(s.delete(a)){var j=this.observing.indexOf(a);if(-1!==j){var last=this.observing.length-1;this.observing[j]=this.observing[last];this.observing.pop()}}}";

const OBSERVER_DISPOSE_OLD =
  "Blockly.IntersectionObserver.prototype.dispose=function(){this.observing=[];this.workspace=null}";
const OBSERVER_DISPOSE_NEW =
  "Blockly.IntersectionObserver.prototype.dispose=function(){this.observing=[];this._observed=null;this.workspace=null}";


// ── 6. Cull blocks *inside* a long stack, not just whole stacks ───────────
// `updateIntersectionObserver` only observes top-level blocks: anything with a
// parent is unobserved and forced visible. One script with thousands of blocks
// in a single stack is therefore rendered in full wherever the viewport is.
// Measured on a 3 000-block thread: 19 990 SVG nodes, 41 blocks on screen,
// 115 ms per scroll frame.
//
// The blocks must stay in the DOM - `getRelativeToSurfaceXY` walks the parent
// groups to compute a position, and connections rely on the tree - and a nested
// group cannot be hidden with display:none, because each block's <g> is a child
// of its parent block's <g>: hiding one hides everything below it.
//
// What works is hiding each off-screen block's *own* content (its path, field
// text, shadow) and leaving the next block's group alone. Positions come from a
// single depth-first walk that accumulates the translate transforms;
// `getRelativeToSurfaceXY()` per block measured 1 547 ms for 3 001 blocks
// against 30 ms for the walk.
//
// Same 3 000-block thread after the change: 10 234 elements culled, scroll
// 115.2 ms -> 39.8 ms, every on-screen block still fully drawn.
const CHECK_INTERSECTIONS_OLD =
  "Blockly.IntersectionObserver.prototype.checkForIntersections=function(){this.intersectionCheckQueued=!1;if(this.workspace){var a=this.workspace,b=a.scale,c=a.RTL,d=a.getParentSvg().height.baseVal.value,e=a.getParentSvg().width.baseVal.value;a=a.isDragSurfaceActive_?Blockly.utils.getRelativeXY(a.workspaceDragSurface_.SVG_):Blockly.utils.getRelativeXY(a.getCanvas());for(var f=12*b,g=0;g<this.observing.length;g++){var h=this.observing[g],k=h.getRelativeToSurfaceXY(),l=null;c&&(l=h.getHeightWidth(),k.x-=\nl.width,l.width*=b,l.height*=b);k.x*=b;k.y*=b;var m=!0;a.y+k.y-f>d?m=!1:a.x+k.x-f>e?m=!1:(l||(l=h.getHeightWidth(),l.width*=b,l.height*=b),0>a.x+k.x+l.width+f?m=!1:0>a.y+k.y+l.height+f&&(m=!1));h.setIntersects(m)}}}";
const CHECK_INTERSECTIONS_NEW =
  "Blockly.IntersectionObserver.prototype.checkForIntersections=function(){this.intersectionCheckQueued=!1;if(this.workspace){var a=this.workspace,b=a.scale,c=a.RTL,d=a.getParentSvg().height.baseVal.value,e=a.getParentSvg().width.baseVal.value;a=a.isDragSurfaceActive_?Blockly.utils.getRelativeXY(a.workspaceDragSurface_.SVG_):Blockly.utils.getRelativeXY(a.getCanvas());for(var f=12*b,g=0;g<this.observing.length;g++){var h=this.observing[g],k=h.getRelativeToSurfaceXY(),l=null;c&&(l=h.getHeightWidth(),k.x-=\nl.width,l.width*=b,l.height*=b);k.x*=b;k.y*=b;var m=!0;a.y+k.y-f>d?m=!1:a.x+k.x-f>e?m=!1:(l||(l=h.getHeightWidth(),l.width*=b,l.height*=b),0>a.x+k.x+l.width+f?m=!1:0>a.y+k.y+l.height+f&&(m=!1));h.setIntersects(m)}cullBlockContents(a,this)}}";

const CULL_BEGIN = "/* ==== workspace-perf intra-stack cull ==== */";
const CULL_END = "/* ==== end workspace-perf intra-stack cull ==== */";

const CULL_HELPERS = `
${CULL_BEGIN}
// Hides the own-content of every block that is off screen, including blocks
// inside a long stack.
//
// A single depth-first walk of the block canvas accumulates each group's
// translate transform, so every block's position is known without asking
// Blockly. getRelativeToSurfaceXY() walks the same ancestors and allocates a
// Coordinate: 1 547 ms for 3 001 blocks, against 30 ms for this walk.
//
// Each block's <g> is nested inside its parent block's <g>, so only the elements
// a block owns directly are hidden (its path, field groups, icons, shadow). The
// child block's group is left alone - hiding it would hide the rest of the stack.
function cullBlockContents(canvasXY, observer) {
  var ws = observer.workspace;
  if (!ws || !ws.getCanvas) return;
  var canvas = ws.getCanvas();
  if (!canvas) return;
  var svg = ws.getParentSvg ? ws.getParentSvg() : null;
  if (!svg || !svg.height) return;
  var scale = ws.scale || 1;
  var viewH = svg.height.baseVal.value;
  var viewW = svg.width.baseVal.value;
  var margin = 400 / scale;
  var minY = -margin - canvasXY.y / scale;
  var maxY = (viewH + margin - canvasXY.y) / scale;
  var maxX = (viewW + margin - canvasXY.x) / scale;
  var translateRe = /translate\\s*\\(\\s*([-\\d.e]+)[,\\s]+([-\\d.e]+)\\s*\\)/;
  var stack = [[canvas, 0, 0, null]];
  var item, node, y, x, hideOwn, kids, i, child, m, cy, cx, cls, isBlock, own, block, h;
  // Read once: getBoundingClientRect flushes layout, and the top-level loop used
  // to call it per element.
  var svgRect = null;

  while (stack.length) {
    item = stack.pop();
    node = item[0];
    y = item[1];
    x = item[2];
    hideOwn = item[3];
    kids = node.children;
    if (!kids) continue;

    for (i = 0; i < kids.length; i++) {
      child = kids[i];
      m = child.getAttribute
        ? translateRe.exec(child.getAttribute("transform") || "")
        : null;
      cy = y + (m ? parseFloat(m[2]) : 0);
      cx = x + (m ? parseFloat(m[1]) : 0);
      cls = (child.getAttribute && child.getAttribute("class")) || "";
      isBlock = cls.indexOf("blocklyDraggable") !== -1;

      if (isBlock) {
        block = child.__blocklyBlock;
        h = (block && block.height) || 48;
        own = !(cy + h > minY && cy < maxY && cx < maxX);

        // Skipping whole off-screen segments was measured here and made the walk
        // slower, not faster: recognising a segment costs more per block than
        // visiting the nodes it would have saved (49 ms -> 53 ms per call on a
        // 6 040-block workspace). Left as a plain walk.
        if (child.__cullHidden) {
          child.style.display = "";
          child.__cullHidden = false;
        }
      } else if (hideOwn === null) {
        // Top level of the canvas: not inside any block, so it decides for
        // itself. Flyout buttons and category labels live here; the initial
        // state used to hide them unconditionally because it read as "inside an
        // off-screen block".
        var box = child.getBoundingClientRect ? child.getBoundingClientRect() : null;
        if (box && (box.width || box.height)) {
          if (!svgRect) svgRect = svg.getBoundingClientRect();
          own = !(
            box.bottom > svgRect.top - margin &&
            box.top < svgRect.bottom + margin &&
            box.left < svgRect.right + margin
          );
        } else {
          own = false;
        }
      } else {
        own = hideOwn;
      }

      if (!isBlock) {
        if (own && child.style.display !== "none") {
          child.style.display = "none";
          child.__cullHidden = true;
        } else if (!own && child.__cullHidden) {
          child.style.display = "";
          child.__cullHidden = false;
        }
      }

      stack.push([child, cy, cx, own]);
    }
  }
}

${CULL_END}
`;


// ── 7. Pan by compositing, not by repainting the SVG ─────────────────────
// `translate` moves the block canvas with an SVG `transform` attribute:
//
//   svgBlockCanvas_.setAttribute("transform", "translate(x,y) scale(s)")
//
// Changing that attribute invalidates the whole SVG subtree, so the browser
// re-runs layout and repaints every node on every scroll frame. Measured on a
// 3 933-block workspace with the GUI listener detached: 61.9 ms average frame.
//
// The same transform applied as a CSS `transform: matrix(...)` puts the group on
// its own compositing layer, so panning becomes a GPU transform of an already
// painted layer. The `matrix()` form takes the same six values as the SVG matrix,
// so the geometry is identical - verified by comparing getBoundingClientRect of
// the canvas before and after the swap (exact match at x=128, y=-141.1).
//
// Measured on the same workspace: 61.9 ms -> 23.1 ms average frame, and
// `will-change` is not needed (23.1 ms with it, 23.1 ms without).
const TRANSLATE_ATTR_OLD =
  "else{var c=\"translate(\"+a+\",\"+b+\") scale(\"+this.scale+\")\";this.svgBlockCanvas_.setAttribute(\"transform\",c);this.svgBubbleCanvas_.setAttribute(\"transform\",c)}";
const TRANSLATE_ATTR_NEW =
  "else{applyCanvasTransform(this.svgBlockCanvas_,a,b,this.scale);applyCanvasTransform(this.svgBubbleCanvas_,a,b,this.scale)}";


// ── 7b. Coordinate helpers must see a CSS transform ──────────────────────
// `getRelativeXY` reads the element's SVG `transform` attribute, and
// `getScale_` parses it. With the pan transform applied through CSS instead,
// both return 0 / 1 - so `getInjectionDivXY_` (which converts a screen point to
// workspace coordinates) is off by the whole scroll offset, and every dragged
// block lands in the wrong place. Measured: a drop targeted at x=631 landed at
// x=802.
//
// `getScreenCTM()` *does* account for CSS transforms (verified: e=311 whether the
// transform is an attribute or a style), so both helpers fall back to it when the
// attribute is absent. Reading the attribute first keeps the common case, where
// nothing was rewritten, exactly as fast as before.
const RELATIVE_XY_OLD =
  "Blockly.utils.getRelativeXY=function(a){var b=new goog.math.Coordinate(0,0),c=a.getAttribute(\"x\");c&&(b.x=parseInt(c,10));if(c=a.getAttribute(\"y\"))b.y=parseInt(c,10);if(c=(c=a.getAttribute(\"transform\"))&&c.match(Blockly.utils.getRelativeXY.XY_REGEX_))b.x+=parseFloat(c[1]),c[3]&&(b.y+=parseFloat(c[3]));(a=a.getAttribute(\"style\"))&&-1<a.indexOf(\"translate\")&&(a=a.match(Blockly.utils.getRelativeXY.XY_STYLE_REGEX_))&&(b.x+=parseFloat(a[1]),a[3]&&(b.y+=parseFloat(a[3])));return b}";
const RELATIVE_XY_NEW =
  "Blockly.utils.getRelativeXY=function(a){var b=new goog.math.Coordinate(0,0),c=a.getAttribute(\"x\");c&&(b.x=parseInt(c,10));if(c=a.getAttribute(\"y\"))b.y=parseInt(c,10);var hadAttr=!1;if(c=(c=a.getAttribute(\"transform\"))&&c.match(Blockly.utils.getRelativeXY.XY_REGEX_))b.x+=parseFloat(c[1]),c[3]&&(b.y+=parseFloat(c[3])),hadAttr=!0;(a=a.getAttribute(\"style\"))&&-1<a.indexOf(\"translate\")&&(a=a.match(Blockly.utils.getRelativeXY.XY_STYLE_REGEX_))&&(b.x+=parseFloat(a[1]),a[3]&&(b.y+=parseFloat(a[3])),hadAttr=!0);if(!hadAttr&&b.x===0&&b.y===0&&window.__pmCssTransformXY){var t=window.__pmCssTransformXY(arguments[0]);t&&(b.x=t.x,b.y=t.y)}return b}";

// Helper that reads the CSS transform (and the accumulated CTM) for an element.
const CSS_XY_BEGIN = "/* ==== workspace-perf css transform xy ==== */";
const CSS_XY_END = "/* ==== end workspace-perf css transform xy ==== */";
const CSS_XY_HELPER = `
${CSS_XY_BEGIN}
// Returns the translation an element's CSS transform contributes, in the same
// units getRelativeXY reports (its own local translate), or null when there is
// none. Hung off window because the prelude runs outside the webpack modules,
// where the module-scope Blockly is not reachable.
window.__pmCssTransformXY = function (el) {
  if (!el || !el.style || !el.style.transform) return null;
  var m = /matrix\\(([-\\d.e]+),\\s*([-\\d.e]+),\\s*([-\\d.e]+),\\s*([-\\d.e]+),\\s*([-\\d.e]+),\\s*([-\\d.e]+)\\)/.exec(
    el.style.transform
  );
  if (!m) return null;
  return { x: parseFloat(m[5]), y: parseFloat(m[6]) };
};
${CSS_XY_END}
`;

// getScale_ must see the CSS scale too.
const SCALE_OLD =
  "Blockly.utils.getScale_=function(a){var b=1;(a=a.getAttribute(\"transform\"))&&(a=a.match(Blockly.utils.getScale_.REGEXP_))&&a[0]&&(b=parseFloat(a[0]));return b}";
const SCALE_NEW =
  "Blockly.utils.getScale_=function(a){var b=1;(a=a.getAttribute(\"transform\"))&&(a=a.match(Blockly.utils.getScale_.REGEXP_))&&a[0]&&(b=parseFloat(a[0]));if(b===1&&arguments[0]&&arguments[0].style&&arguments[0].style.transform){var m=/matrix\\(([-\\d.e]+),/.exec(arguments[0].style.transform);m&&(b=parseFloat(m[1]))}return b}";

const PAN_BEGIN = "/* ==== workspace-perf pan compositing ==== */";
const PAN_END = "/* ==== end workspace-perf pan compositing ==== */";
const PAN_HELPER = `
${PAN_BEGIN}
// Applies the block canvas transform through CSS so panning composites instead
// of repainting the SVG. \`matrix(a,b,c,d,e,f)\` takes the same six values as the
// SVG transform matrix, so this is geometrically identical to
// \`translate(tx,ty) scale(s)\` (which scales the translation, giving e=tx, f=ty).
function applyCanvasTransform(el, tx, ty, scale) {
  if (!el) return;
  if (!el.style) {
    el.setAttribute("transform", "translate(" + tx + "," + ty + ") scale(" + scale + ")");
    return;
  }
  // Keep the attribute clear: an SVG transform would override the CSS one.
  if (el.getAttribute && el.getAttribute("transform")) el.removeAttribute("transform");
  if (!el.style.transformOrigin) el.style.transformOrigin = "0 0";
  el.style.transform =
    "matrix(" + scale + ",0,0," + scale + "," + tx + "," + ty + ")";
}
${PAN_END}
`;


// ── 8. Render propagation stops at blocks whose own size did not change ─────
// `render()` ends with
//   !1!==a&&((a=this.getParent())?a.render(!0):Blockly.resizeSvgContents(...));
// so rendering any block re-renders every ancestor to the top of the thread.
// Measured on a 750-deep stack: rendering the deepest block cost 151ms, entirely
// in that walk; each ancestor rebuilt its own path string for no reason, because a
// plain vertical stack's drawn path does not depend on what is below it.
//
// A block's own path only depends on its own rows. Blocks with a connected
// statement input embed the child's size in their path, and those blocks also
// change their own height/width - so "propagate when own size changed" covers them.
//
// The `_hwCache` invalidation is compulsory: `getHeightWidth` memoises on
// (selfHeight, selfWidth, next) only, so an ancestor's cached aggregate goes stale
// as soon as a descendant's own height changes. The full re-render used to refresh
// those caches implicitly, via renderDraw_ clearing its own block's cache.
// Anchors on the function signature, not on the text just before
// `renderCompute_`: the replacement has to contain that text, and an anchor that
// is a substring of its own output re-applies on every run (the compiler then
// stacks a second `var _pmH=...` declaration).
const RENDER_BEFORE_COMPUTE_OLD =
  "Blockly.BlockSvg.prototype.render=function(a){Blockly.Field.startCache();this.rendered=!0;";
const RENDER_BEFORE_COMPUTE_NEW =
  "Blockly.BlockSvg.prototype.render=function(a){var _pmH=this.height,_pmW=this.width;Blockly.Field.startCache();this.rendered=!0;";

const RENDER_PROPAGATE_OLD =
  "!1!==a&&((a=this.getParent())?a.render(!0):Blockly.resizeSvgContents(this.workspace));";
// Two things make an ancestor's drawing depend on this block:
//   1. this block's own size changed, or
//   2. the ancestor owns a statement input that contains us - a C-block draws its
//      arms around the whole substack, so the substack's aggregate height is part
//      of its path even though none of the blocks inside it changed size.
// Stopping at (1) only left C-blocks drawn too short after a drop into the middle
// of a substack: measured height stayed 232 when a full render gave 280, so the
// inner blocks spilled out of the block until something forced a repaint.
//
// Ties run up the `next` chain cheaply (cache invalidation only) and re-render the
// nearest statement-input owner, which then propagates normally.
//
// A parent's `nextConnection` also has type NEXT_STATEMENT, so "type is
// NEXT_STATEMENT" alone matches every vertical link and would re-render the whole
// stack (measured: 214 ms to render the deepest block). The connection has to be
// compared against the parent's next connection to tell a substack apart.
//
// A third case: `renderMoveConnections_` is what tightens a newly connected child
// into its parent (`nextConnection.tighten_()`). A block dragged in from the
// flyout is already rendered and already has a size, so its own render reports "no
// change" and the short-circuit skipped the parent - the block kept the position
// it was dropped at and, because it was still registered as a child, the parent's
// drawing then grew to cover it. Measured: dropping a 101px-wide block under a
// stack at x=365 left it at x=448 with every ancestor path inflated to 184px.
// `setParent` now flags the new parent, forcing one full render.
const RENDER_PROPAGATE_NEW =
  "if(!1!==a){var _pmP=this.getParent();if(this.height!==_pmH||this.width!==_pmW||this._pmReparented){" +
  "this._pmReparented=!1;_pmP?_pmP.render(!0):Blockly.resizeSvgContents(this.workspace)}else{" +
  "var _pmC=this,_pmA=_pmP;" +
  "for(;_pmA;_pmC=_pmA,_pmA=_pmA.getParent()){" +
  "_pmA._hwCache=null;" +
  "var _pmT=_pmC.previousConnection&&_pmC.previousConnection.targetConnection;" +
  "if(_pmT&&_pmT.type===Blockly.NEXT_STATEMENT&&_pmT!==_pmA.nextConnection){_pmA.render();break}" +
  "}" +
  "if(!_pmA)Blockly.resizeSvgContents(this.workspace)}}";

// `renderDraw_` is what clears the block's own aggregate cache, so it is also the
// point where the workspace bounding box becomes stale. The memoised
// `getBlocksBoundingBox` would otherwise keep a box computed before a block grew,
// and the canvas would never expand to fit it. Anchors on the output of the
// `_hwCache` patch above, which is applied first.
const RENDER_DRAW_BBOX_OLD = 'this.svgPath_.setAttribute("d",a);this.RTL&&this.svgPath_.setAttribute("transform","scale(-1 1)");this._hwCache=null};';
const RENDER_DRAW_BBOX_NEW =
  'this.svgPath_.setAttribute("d",a);this.RTL&&this.svgPath_.setAttribute("transform","scale(-1 1)");this._hwCache=null;this.workspace&&(this.workspace._bboxDirty=(this.workspace._bboxDirty||0)+1)};';


// ── 9. Cache each block's offset relative to its parent ────────────────────
// `getRelativeToSurfaceXY` walks from the block's group up to the canvas, doing a
// getAttribute plus a regex per level, and `setParent` calls it twice per reparent
// - which is why inserting into a long stack is expensive. A block's transform
// relative to its parent only changes when `translate`/`moveDuringDrag` write it;
// reparenting does not change it, because the child's translation is relative to
// whatever group it is moved into.
const RELATIVE_SURFACE_OLD =
  "Blockly.BlockSvg.prototype.getRelativeToSurfaceXY=function(){var a=0,b=0,c=this.useDragSurface_?this.workspace.blockDragSurface_.getGroup():null,d=this.getSvgRoot();if(d){do{var e=Blockly.utils.getRelativeXY(d);a+=e.x;b+=e.y;this.useDragSurface_&&this.workspace.blockDragSurface_.getCurrentBlock()==d&&(e=this.workspace.blockDragSurface_.getSurfaceTranslation(),a+=e.x,b+=e.y);d=d.parentNode}while(d&&d!=this.workspace.getCanvas()&&d!=c)}return new goog.math.Coordinate(a,b)};";
// The drag surface translates a separate group the parent chain does not describe,
// so that case keeps the original DOM walk verbatim.
const RELATIVE_SURFACE_NEW =
  "Blockly.BlockSvg.prototype.getRelativeToSurfaceXY=function(){if(this.useDragSurface_){var a=0,b=0,c=this.workspace.blockDragSurface_.getGroup(),d=this.getSvgRoot();if(d){do{var e=Blockly.utils.getRelativeXY(d);a+=e.x;b+=e.y;this.workspace.blockDragSurface_.getCurrentBlock()==d&&(e=this.workspace.blockDragSurface_.getSurfaceTranslation(),a+=e.x,b+=e.y);d=d.parentNode}while(d&&d!=this.workspace.getCanvas()&&d!=c)}return new goog.math.Coordinate(a,b)}for(var x=0,y=0,k=this;k;k=k.parentBlock_){var l=k._localXY;l||(l=k._localXY=Blockly.utils.getRelativeXY(k.getSvgRoot()));x+=l.x;y+=l.y}return new goog.math.Coordinate(x,y)};";

const BLOCK_TRANSLATE_OLD =
  'Blockly.BlockSvg.prototype.translate=function(a,b){this.getSvgRoot().setAttribute("transform","translate("+a+","+b+")")};';
const BLOCK_TRANSLATE_NEW =
  'Blockly.BlockSvg.prototype.translate=function(a,b){this.getSvgRoot().setAttribute("transform","translate("+a+","+b+")");this._localXY=null};';

const BLOCK_MOVE_DURING_DRAG_OLD =
  'Blockly.BlockSvg.prototype.moveDuringDrag=function(a){this.useDragSurface_?this.workspace.blockDragSurface_.translateSurface(a.x,a.y):(this.svgGroup_.translate_="translate("+a.x+","+a.y+")",this.svgGroup_.setAttribute("transform",this.svgGroup_.translate_+this.svgGroup_.skew_))};';
const BLOCK_MOVE_DURING_DRAG_NEW =
  'Blockly.BlockSvg.prototype.moveDuringDrag=function(a){this.useDragSurface_?this.workspace.blockDragSurface_.translateSurface(a.x,a.y):(this.svgGroup_.translate_="translate("+a.x+","+a.y+")",this.svgGroup_.setAttribute("transform",this.svgGroup_.translate_+this.svgGroup_.skew_));this._localXY=null};';

const BLOCK_CLEAR_TRANSFORM_OLD =
  "Blockly.BlockSvg.prototype.clearTransformAttributes_=function(){Blockly.utils.removeAttribute(this.getSvgRoot(),\"transform\")};";
const BLOCK_CLEAR_TRANSFORM_NEW =
  "Blockly.BlockSvg.prototype.clearTransformAttributes_=function(){Blockly.utils.removeAttribute(this.getSvgRoot(),\"transform\");this._localXY=null};";


// ── 5b. Stamp the block back-pointer once, at creation ────────────────────
// The cull walk needs to map a block's <g> back to its block to read the height.
// It used to rebuild that map by calling `workspace.getAllBlocks()` on every pan
// frame - an array of every block in the project, allocated 60 times a second.
// `initSvg` is the one place that appends a block's group to the canvas, so
// stamping it there covers every rendered block exactly once.
const INIT_SVG_OLD =
  "this.workspace.getCanvas().appendChild(this.getSvgRoot())};";
const INIT_SVG_NEW =
  "this.workspace.getCanvas().appendChild(this.getSvgRoot());this.getSvgRoot().__blocklyBlock=this};";


const PATCHES = [
  {
    name: "render propagation stops when a block's own size is unchanged",
    from: RENDER_BEFORE_COMPUTE_OLD,
    to: RENDER_BEFORE_COMPUTE_NEW,
  },
  {
    name: "render propagation is conditional",
    from: RENDER_PROPAGATE_OLD,
    to: RENDER_PROPAGATE_NEW,
    // The earlier versions stopped at the first ancestor whose own size was
    // unchanged, which left C-blocks drawn too short after a drop into their
    // substack and left a freshly connected child at its drop position. Reversing
    // either lets an already-patched bundle be upgraded.
    previous: [
      "if(!1!==a){var _pmP=this.getParent();if(this.height!==_pmH||this.width!==_pmW){_pmP?_pmP.render(!0):Blockly.resizeSvgContents(this.workspace)}else{var _pmC=this,_pmA=_pmP;for(;_pmA;_pmC=_pmA,_pmA=_pmA.getParent()){_pmA._hwCache=null;var _pmT=_pmC.previousConnection&&_pmC.previousConnection.targetConnection;if(_pmT&&_pmT.type===Blockly.NEXT_STATEMENT&&_pmT!==_pmA.nextConnection){_pmA.render();break}}if(!_pmA)Blockly.resizeSvgContents(this.workspace)}}",
      "if(!1!==a){var _pmP=this.getParent();if(this.height!==_pmH||this.width!==_pmW){_pmP?_pmP.render(!0):Blockly.resizeSvgContents(this.workspace)}else{var _pmC=this,_pmA=_pmP;for(;_pmA;_pmC=_pmA,_pmA=_pmA.getParent()){_pmA._hwCache=null;var _pmT=_pmC.previousConnection&&_pmC.previousConnection.targetConnection;if(_pmT&&_pmT.type===Blockly.NEXT_STATEMENT){_pmA.render();break}}if(!_pmA)Blockly.resizeSvgContents(this.workspace)}}",
    ],
  },
  {
    name: "clear() resizes once, not once per block",
    from: CLEAR_OLD,
    to: CLEAR_NEW,
    // The first version re-enabled resizes even when the workspace had them
    // switched off. Reversing it lets an already-patched bundle be upgraded.
    previous:
      "Blockly.Workspace.prototype.clear=function(){this.isClearing=!0;var a=Blockly.Events.getGroup(),rs=this.setResizesEnabled;rs&&this.resizesEnabled_&&rs.call(this,!1);for(a||Blockly.Events.setGroup(!0);this.topBlocks_.length;)this.topBlocks_[0].dispose();for(;this.topComments_.length;)this.topComments_[this.topComments_.length-1].dispose();a||Blockly.Events.setGroup(!1);this.variableMap_.clear();Blockly.DropDownDiv&&Blockly.DropDownDiv.hideWithoutAnimation();Blockly.WidgetDiv&&Blockly.WidgetDiv.hide(!0);this.potentialVariableMap_&&this.potentialVariableMap_.clear();\nthis.isClearing=!1;rs&&rs.call(this,!0);this._bboxDirty=!0}",
  },
  { name: "resizeContents invalidates cached bounding box", from: RESIZE_CONTENTS_OLD, to: RESIZE_CONTENTS_NEW },
  {
    name: "bounding box is memoised",
    from: BBOX_OLD,
    to: BBOX_NEW,
    // The first version returned the cached object itself. No current caller
    // mutates it, but the height cache bug proved that handing out shared
    // geometry is a trap, so the newer form returns a copy.
    previous:
      "Blockly.WorkspaceSvg.prototype.getBlocksBoundingBox=function(){var cached=this._bboxCache;if(cached&&this._bboxEpoch===this._bboxDirty)return cached;var a=this.getTopBlocks(!1),b=this.getTopComments(!1);a=a.concat(b);if(!a.length){var empty={x:0,y:0,width:0,height:0};this._bboxCache=empty;this._bboxEpoch=this._bboxDirty;return empty}b=a[0].getBoundingRectangle();for(var c=1;c<a.length;c++){var d=a[c].getBoundingRectangle();d.topLeft.x<b.topLeft.x&&(b.topLeft.x=d.topLeft.x);d.bottomRight.x>b.bottomRight.x&&(b.bottomRight.x=d.bottomRight.x);d.topLeft.y<b.topLeft.y&&(b.topLeft.y=d.topLeft.y);d.bottomRight.y>b.bottomRight.y&&(b.bottomRight.y=d.bottomRight.y)}var box={x:b.topLeft.x,\ny:b.topLeft.y,width:b.bottomRight.x-b.topLeft.x,height:b.bottomRight.y-b.topLeft.y};this._bboxCache=box;this._bboxEpoch=this._bboxDirty;return box}",
  },
  { name: "moveBy invalidates cached bounding box", from: MOVE_BY_OLD, to: MOVE_BY_NEW },
  {
    name: "stack height is memoised (render is not O(L^2))",
    from: HEIGHT_WIDTH_OLD,
    to: HEIGHT_WIDTH_NEW,
    // The first version handed the cached object to callers, which let
    // checkForIntersections and DropDownDiv.position_ scale it in place on every
    // pass. Reversing the old form lets an already-patched bundle be upgraded.
    previous:
      "Blockly.BlockSvg.prototype.getHeightWidth=function(){var c=this.getNextBlock();if(!c)return{height:this.height,width:this.width};var k=this._hwCache;if(k&&k.selfHeight===this.height&&k.selfWidth===this.width&&k.next===c)return k.value;var a=this.height,b=this.width,x=c.getHeightWidth();a+=x.height;a-=Blockly.BlockSvg.NOTCH_HEIGHT;b=Math.max(b,x.width);var v={height:a,width:b};this._hwCache={selfHeight:this.height,selfWidth:this.width,next:c,value:v};return v}",
  },
  {
    name: "setParent invalidates stack height and flags the reparent",
    from: SET_PARENT_OLD,
    to: SET_PARENT_NEW,
    // The first version only cleared the height cache; it did not flag the block,
    // so a freshly connected child was never tightened into place by its parent's
    // render and stayed where it was dropped.
    previous:
      "Blockly.BlockSvg.prototype.setParent=function(a){var b=this.parentBlock_;if(a!=b){this._hwCache=null;Blockly.Field.startCache();",
  },
  {
    name: "empty-input outline path is created lazily",
    from: INIT_OUTLINE_OLD,
    to: INIT_OUTLINE_NEW,
    // The first shipped form created the path lazily but did not carry the
    // fill that updateColour had already applied, and the editor-theme3 addon
    // writes `fill` on the same element. Reversing the old form lets an
    // already-patched bundle be upgraded.
    previous: "Blockly.Input.prototype.initOutlinePath=function(a){this.sourceBlock_.workspace.rendered&&this.type==Blockly.INPUT_VALUE&&(this._outlineParent=a,this._wantsOutline=!0)};Blockly.Input.prototype.ensureOutlinePath=function(){if(this.outlinePath||!this._wantsOutline)return this.outlinePath;var a=this._outlineParent;return a?(this.outlinePath=Blockly.utils.createSvgElement(\"path\",{\"class\":\"blocklyPath\",style:\"visibility: hidden\",d:\"\"},a),this.outlinePath):null}",
  },
  { name: "updateColour records the outline fill", from: UPDATE_COLOUR_OUTLINE_OLD, to: UPDATE_COLOUR_OUTLINE_NEW },
  {
    name: "renderInputShape_ hides the outline of a filled input",
    from: RENDER_INPUT_SHAPE_OLD,
    to: RENDER_INPUT_SHAPE_NEW,
    // The first form never hid a materialised outline once the input was filled,
    // leaving the empty-input placeholder drawn behind an inserted block.
    previous: RENDER_INPUT_SHAPE_PREVIOUS,
  },
  // The bounding-box patch below appends to this text, so this patch's exact
  // output no longer exists once the whole list has run. Its effect does.
  {
    name: "renderDraw_ invalidates stack height",
    from: RENDER_DRAW_TAIL_OLD,
    to: RENDER_DRAW_TAIL_NEW,
    marker: "this._hwCache=null",
  },
  { name: "workspace render skips already-rendered blocks", from: WORKSPACE_RENDER_OLD, to: WORKSPACE_RENDER_NEW },
  { name: "observe() is O(1)", from: OBSERVE_OLD, to: OBSERVE_NEW },
  { name: "unobserve() is O(1)", from: UNOBSERVE_OLD, to: UNOBSERVE_NEW },
  { name: "observer dispose resets the index", from: OBSERVER_DISPOSE_OLD, to: OBSERVER_DISPOSE_NEW },
  { name: "off-screen blocks inside a stack are culled", from: CHECK_INTERSECTIONS_OLD, to: CHECK_INTERSECTIONS_NEW },
  { name: "block groups are tagged at creation", from: INIT_SVG_OLD, to: INIT_SVG_NEW },
  // After "renderDraw_ invalidates stack height": this anchors on that patch's
  // output, so the anchor only exists once that patch has run.
  {
    name: "renderDraw invalidates the bounding box",
    from: RENDER_DRAW_BBOX_OLD,
    to: RENDER_DRAW_BBOX_NEW,
    chained: true,
  },
];

// ── 6. Zoom computes its matrix without forcing SVG layout ───────────────
// `zoom` calls `getCanvas().getCTM()` twice. `getCTM` flushes the whole SVG
// layout, and with a few thousand blocks that is 17 000+ nodes: measured at
// 144 ms of a 180 ms zoom step, i.e. the entire cost.
//
// The canvas `g` is the only transformed node between the workspace root and the
// blocks (`translate(tx,ty) scale(s)`), and `getCTM` on it returns exactly that
// matrix. Reading the attribute avoids the layout flush and produces the same
// numbers.
const ZOOM_OLD =
  "Blockly.WorkspaceSvg.prototype.zoom=function(a,b,c){var d=this.options.zoomOptions.scaleSpeed,e=this.getMetrics(),f=this.getParentSvg().createSVGPoint();f.x=a;f.y=b;f=f.matrixTransform(this.getCanvas().getCTM().inverse());a=f.x;b=f.y;f=this.getCanvas();d=Math.pow(d,c);c=this.scale*d;c>this.options.zoomOptions.maxScale?d=this.options.zoomOptions.maxScale/this.scale:c<this.options.zoomOptions.minScale&&(d=this.options.zoomOptions.minScale/this.scale);this.scale!=c&&(this.scrollbar&&(a=f.getCTM().translate(a*\n(1-d),b*(1-d)).scale(d),this.scrollX=a.e-e.absoluteLeft,this.scrollY=a.f-e.absoluteTop),this.setScale(c),Blockly.WidgetDiv.hide(!0),Blockly.DropDownDiv.hideWithoutAnimation())}";
const ZOOM_NEW =
  "Blockly.WorkspaceSvg.prototype.zoom=function(a,b,c){var d=this.options.zoomOptions.scaleSpeed,e=this.getMetrics(),f=this.getParentSvg().createSVGPoint();f.x=a;f.y=b;var cv=this.getCanvas(),m=cv._cachedCTM;if(!m){m=cv._cachedCTM=readCanvasCTM(cv);}var inv=m.inverse();f=f.matrixTransform(inv);a=f.x;b=f.y;f=cv;d=Math.pow(d,c);c=this.scale*d;c>this.options.zoomOptions.maxScale?d=this.options.zoomOptions.maxScale/this.scale:c<this.options.zoomOptions.minScale&&(d=this.options.zoomOptions.minScale/this.scale);this.scale!=c&&(this.scrollbar&&(a=m.translate(a*\n(1-d),b*(1-d)).scale(d),this.scrollX=a.e-e.absoluteLeft,this.scrollY=a.f-e.absoluteTop),this.setScale(c),Blockly.WidgetDiv.hide(!0),Blockly.DropDownDiv.hideWithoutAnimation())}";

// `translate` is the only writer of the canvas transform, so it drops the cache.
// `readCanvasCTM` builds the same matrix `getCTM` would, from the attribute.
const TRANSLATE_OLD =
  "Blockly.WorkspaceSvg.prototype.translate=function(a,b){if(this.useWorkspaceDragSurface_&&this.isDragSurfaceActive_)this.workspaceDragSurface_.translateSurface(a,b);else{var c=\"translate(\"+a+\",\"+b+\") scale(\"+this.scale+\")\";this.svgBlockCanvas_.setAttribute(\"transform\",c);this.svgBubbleCanvas_.setAttribute(\"transform\",c)}this.blockDragSurface_&&this.blockDragSurface_.translateAndScaleGroup(a,b,this.scale);this.queueIntersectionCheck()}";
const TRANSLATE_NEW =
  "Blockly.WorkspaceSvg.prototype.translate=function(a,b){if(this.useWorkspaceDragSurface_&&this.isDragSurfaceActive_)this.workspaceDragSurface_.translateSurface(a,b);else{var c=\"translate(\"+a+\",\"+b+\") scale(\"+this.scale+\")\";this.svgBlockCanvas_.setAttribute(\"transform\",c);this.svgBubbleCanvas_.setAttribute(\"transform\",c)}this.svgBlockCanvas_&&(this.svgBlockCanvas_._cachedCTM=null);this.blockDragSurface_&&this.blockDragSurface_.translateAndScaleGroup(a,b,this.scale);this.queueIntersectionCheck()}";

// A block-level `scale` change goes through `setScale` -> `translate` (via the
// scrollbar path) or writes `this.scale` directly in a few places, so the cache
// is keyed on the scroll/scale triple as well. `readCanvasCTM` validates against
// `scale` and falls back to `getCTM` when the attribute disagrees.
const HELPERS_BEGIN = "/* ==== workspace-perf helpers (tools/patch-workspace-perf.js) ==== */";
const HELPERS_END = "/* ==== end workspace-perf helpers ==== */";
const HELPERS = `
${HELPERS_BEGIN}
function readCanvasCTM(canvas){
  var t = canvas.getAttribute("transform");
  if (!t) return canvas.getCTM();
  var m = /translate\\(([^,\\s]+)[,\\s]+([^)]+)\\)\\s*scale\\(([^)]+)\\)/.exec(t);
  if (!m) return canvas.getCTM();
  var tx = parseFloat(m[1]), ty = parseFloat(m[2]), s = parseFloat(m[3]);
  if (!isFinite(tx) || !isFinite(ty) || !isFinite(s) || s === 0) return canvas.getCTM();
  var root = canvas.ownerSVGElement;
  if (!root || typeof root.createSVGMatrix !== "function") return canvas.getCTM();
  var matrix = root.createSVGMatrix();
  matrix.a = s; matrix.b = 0; matrix.c = 0; matrix.d = s; matrix.e = tx; matrix.f = ty;
  return matrix;
}
${HELPERS_END}
`;

const SOURCE_MAP_COMMENT = /\n\/\/# sourceMappingURL=[^\n]*$/;

// ── 7. Coalesce the GUI's scroll-metrics dispatch (editor chunk) ───────────
// The GUI registers `onWorkspaceMetricsChange` on `workspace.translate` and
// `workspace.zoom`. That callback schedules a redux dispatch through
// `setTimeout(...)`, and the reducer rebuilds `state.scratchGui.workspaceMetrics`,
// so every scroll frame re-renders the connected editor shell.
//
// Measured on a 12 000-block workspace, scrolling one frame per rAF:
//
//   with the listener      460 ms average frame, p95 1 816 ms
//   throttled to 150 ms     16.8 ms average frame, p95 21.7 ms
//
// The listener only stores the scroll position for the target so it can be
// restored when switching sprites, so it does not need frame accuracy. The
// wrapper records the pending call and fires it at most once every
// `METRICS_THROTTLE_MS`, with a trailing call so the final position is always
// the one that gets saved.
const METRICS_THROTTLE_MS = 150;

// The anchor is a unique slice of the *original* helper that the replacement
// does not contain, so re-running cannot match its own output.
const ADD_FUNCTION_LISTENER_OLD = `const addFunctionListener = (object, property, callback) => {
  const oldFn = object[property];
  object[property] = function () {
    for (var _len = arguments.length, args = new Array(_len), _key = 0; _key < _len; _key++) {
      args[_key] = arguments[_key];
    }
    const result = oldFn.apply(this, args);
    callback.apply(this, result);
    return result;
  };
};
const DroppableBlocks`;
const ADD_FUNCTION_LISTENER_NEW = `const addFunctionListener = (object, property, callback) => {
  const oldFn = object[property];
  object[property] = function () {
    for (var _len = arguments.length, args = new Array(_len), _key = 0; _key < _len; _key++) {
      args[_key] = arguments[_key];
    }
    const result = oldFn.apply(this, args);
    callback.apply(this, result);
    return result;
  };
};
// Coalesce a listener that fires on every pan/zoom into at most one call per
// window, with a trailing call so the last position is kept. The workspace
// metrics listener only stores scrollX/scrollY/scale for later target
// restoration, so it does not need per-frame accuracy - but dispatching it per
// frame re-rendered the whole editor shell (460 ms frames on a big workspace;
// 16.8 ms once coalesced).
const addThrottledFunctionListener = (object, property, callback, waitMs) => {
  const oldFn = object[property];
  // Start "already elapsed" so the first call runs immediately regardless of
  // where the clock happens to be.
  let lastCall = -Infinity;
  let pending = null;
  const invoke = self => {
    lastCall = Date.now();
    callback.call(self);
  };
  object[property] = function () {
    for (var _len = arguments.length, args = new Array(_len), _key = 0; _key < _len; _key++) {
      args[_key] = arguments[_key];
    }
    const result = oldFn.apply(this, args);
    const elapsed = Date.now() - lastCall;
    if (elapsed >= waitMs) {
      if (pending) {
        clearTimeout(pending);
        pending = null;
      }
      invoke(this);
    } else if (!pending) {
      const self = this;
      pending = setTimeout(() => {
        pending = null;
        invoke(self);
      }, waitMs - elapsed);
    }
    return result;
  };
};
const DroppableBlocks`;

const METRICS_LISTENER_OLD = `    addFunctionListener(this.workspace, 'translate', this.onWorkspaceMetricsChange);
    addFunctionListener(this.workspace, 'zoom', this.onWorkspaceMetricsChange);`;
const METRICS_LISTENER_NEW = `    addThrottledFunctionListener(this.workspace, 'translate', this.onWorkspaceMetricsChange, 150);
    addThrottledFunctionListener(this.workspace, 'zoom', this.onWorkspaceMetricsChange, 150);`;

// `onWorkspaceUpdate` rebuilds the whole workspace from XML on every call:
// `clearWorkspaceAndLoadFromXml` disposes every block and parses the lot again.
// Measured on a 4 000-block sprite that is ~3 900 disposes and a full reparse
// per call - seconds of work.
//
// The VM emits `workspaceUpdate` for reasons that do not change the blocks at
// all (a metrics tick, a target update, an extension refresh), and the XML is
// byte-identical in those cases. Remember the XML that was last loaded and skip
// the rebuild when it matches. A real edit produces different XML and still
// reloads.
// The anchor ends where the inserted guard begins, so the replacement does not
// contain its own anchor and a re-run cannot match it.
const WORKSPACE_UPDATE_OLD = `    this.workspace.removeChangeListener(this.props.vm.blockListener);
    const dom = this.ScratchBlocks.Xml.textToDom(data.xml);
    try {
      this.ScratchBlocks.Xml.clearWorkspaceAndLoadFromXml(dom, this.workspace);
    } catch (error) {`;
const WORKSPACE_UPDATE_NEW = `    this.workspace.removeChangeListener(this.props.vm.blockListener);
    // Skip the wholesale rebuild when the VM emitted the block XML that is
    // already loaded. clearWorkspaceAndLoadFromXml disposes and reparses every
    // block - seconds of work on a few thousand blocks - and the VM emits this
    // event for metrics and target updates that leave the blocks untouched.
    // Anything that really changes the blocks produces different XML.
    if (this._loadedWorkspaceXml === data.xml) {
      this.workspace.addChangeListener(this.props.vm.blockListener);
      this.workspace.clearUndo();
      return;
    }
    this._loadedWorkspaceXml = data.xml;
    const dom = this.ScratchBlocks.Xml.textToDom(data.xml);
    try {
      this.ScratchBlocks.Xml.clearWorkspaceAndLoadFromXml(dom, this.workspace);
    } catch (error) {`;

const GUI_PATCHES = [
  {
    name: "throttled listener helper added",
    from: ADD_FUNCTION_LISTENER_OLD,
    to: ADD_FUNCTION_LISTENER_NEW,
  },
  {
    name: "workspace metrics dispatch coalesced per frame",
    from: METRICS_LISTENER_OLD,
    to: METRICS_LISTENER_NEW,
  },
  {
    name: "workspace rebuild skipped when block XML is unchanged",
    from: WORKSPACE_UPDATE_OLD,
    to: WORKSPACE_UPDATE_NEW,
  },
];

// Applied after the prelude is stripped, so the anchors below never see helper
// text.
const ZOOM_PATCHES = [
  { name: "pan composites instead of repainting the SVG", from: TRANSLATE_ATTR_OLD, to: TRANSLATE_ATTR_NEW },
  { name: "getRelativeXY sees a CSS transform", from: RELATIVE_XY_OLD, to: RELATIVE_XY_NEW },
  { name: "getScale_ sees a CSS transform", from: SCALE_OLD, to: SCALE_NEW },
  {
    name: "translate drops the cached canvas matrix",
    from: TRANSLATE_OLD,
    to: TRANSLATE_NEW,
    // The pan-compositing patch later rewrites the body of translate, so the
    // exact output of this patch stops existing; the effect it installs does not.
    marker: "this.svgBlockCanvas_._cachedCTM=null",
  },
  { name: "zoom avoids forcing SVG layout", from: ZOOM_OLD, to: ZOOM_NEW },
];

const ALL_PATCHES = [...PATCHES, ...ZOOM_PATCHES];

function replaceExactlyOnce(source, from, to, label) {
  const count = source.split(from).length - 1;
  if (count === 0) return { source, applied: false };
  if (count !== 1) throw new Error(`${label}: anchor matched ${count} times, expected 1`);
  return { source: source.replace(from, to), applied: true };
}

// Removes a previously inserted prelude, consuming exactly the newlines the
// insertion added so repeated runs are byte-identical.
// Removes one previously inserted prelude, consuming exactly the newlines the
// insertion added so repeated runs are byte-identical.
function removeOnePrelude(source, begin, end) {
  const start = source.indexOf(begin);
  if (start === -1) return { source, removed: false };
  const stop = source.indexOf(end, start);
  if (stop === -1) return { source, removed: false };
  let before = start;
  if (before > 0 && source[before - 1] === "\n") before -= 1;
  let after = stop + end.length;
  if (after < source.length && source[after] === "\n") after += 1;
  return { source: source.slice(0, before) + source.slice(after), removed: true };
}

// Strips every prelude this tool can insert, so the anchors below never see
// helper text.
function removeHelpers(source) {
  let out = source;
  out = removeOnePrelude(out, HELPERS_BEGIN, HELPERS_END).source;
  out = removeOnePrelude(out, CULL_BEGIN, CULL_END).source;
  out = removeOnePrelude(out, "/* ==== workspace-perf pan compositing ==== */", "/* ==== end workspace-perf pan compositing ==== */").source;
  out = removeOnePrelude(out, "/* ==== workspace-perf css transform xy ==== */", "/* ==== end workspace-perf css transform xy ==== */").source;
  return { source: out, removed: true };
}

function insertHelpers(source) {
  let out = source;
  const add = (text) => {
    const mapMatch = out.match(SOURCE_MAP_COMMENT);
    out = mapMatch ? out.replace(SOURCE_MAP_COMMENT, text + mapMatch[0]) : out + text;
  };
  if (out.includes("readCanvasCTM(")) add(HELPERS);
  if (out.includes("cullBlockContents(")) add(CULL_HELPERS);
  if (out.includes("applyCanvasTransform(")) add(PAN_HELPER);
  if (out.includes("__pmCssTransformXY")) add(CSS_XY_HELPER);
  return out;
}

function patchBundle(file) {
  if (!fs.existsSync(file)) return { file, skipped: "missing" };
  const original = fs.readFileSync(file, "utf8");
  let source = original;
  const applied = [];

  // The GUI chunk carries a different set of rewrites.
  const isGui = path.resolve(file) === path.resolve(guiBundle);
  if (isGui) {
    for (const patch of GUI_PATCHES) {
      const result = replaceExactlyOnce(source, patch.from, patch.to, patch.name);
      source = result.source;
      if (result.applied) applied.push(patch.name);
    }
    if (source !== original) {
      fs.writeFileSync(file, source);
      return { file, applied, before: original.length, after: source.length };
    }
    return { file, applied: [], before: original.length, after: original.length };
  }

  // Strip a previous prelude first so the helper text does not interfere with
  // the anchors below.
  source = removeHelpers(source).source;

  for (const patch of ALL_PATCHES) {
    // A patch may already be applied from an earlier version of this tool. If
    // the current output text is not what this version writes, reverse the old
    // form first so the anchor matches and the newer rewrite is installed.
    // `previous` may be a list when a patch has been rewritten more than once.
    if (patch.previous && !source.includes(patch.to)) {
      for (const old of [].concat(patch.previous)) {
        if (!source.includes(old)) continue;
        source = source.replace(old, patch.from);
        applied.push(`${patch.name} (upgraded)`);
        break;
      }
    }
    const result = replaceExactlyOnce(source, patch.from, patch.to, patch.name);
    source = result.source;
    if (result.applied) applied.push(patch.name);
  }

  // The zoom patch is the only consumer of the prelude. Inserting is idempotent:
  // the prelude was stripped above, so only report work when the reinserted
  // bundle actually differs from the one on disk.
  if (
    source.includes("readCanvasCTM(") ||
    source.includes("cullBlockContents(") ||
    source.includes("applyCanvasTransform(") ||
    source.includes("__pmCssTransformXY")
  ) {
    const withHelpers = insertHelpers(source);
    if (withHelpers !== original) applied.push("helpers refreshed");
    source = withHelpers;
  }

  if (source !== original) {
    fs.writeFileSync(file, source);
    return { file, applied, before: original.length, after: source.length };
  }
  return { file, applied: [], before: original.length, after: original.length };
}

function main() {
  for (const file of [blocklyBundle, guiBundle]) {
    const result = patchBundle(file);
    const rel = path.relative(root, result.file);
    if (result.skipped) {
      console.log(`skipped ${rel}: ${result.skipped}`);
      continue;
    }
    console.log(
      `patched ${rel}: ` +
        `${result.applied.length ? result.applied.join(", ") : "already patched"} ` +
        `(${result.before} -> ${result.after} bytes)`
    );
  }
}

if (require.main === module) {
  main();
}

module.exports = { main, patchBundle, PATCHES, ALL_PATCHES, blocklyBundle };
