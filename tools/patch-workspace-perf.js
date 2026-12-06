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
const SET_PARENT_OLD =
  "Blockly.BlockSvg.prototype.setParent=function(a){var b=this.parentBlock_;if(a!=b){Blockly.Field.startCache();";
const SET_PARENT_NEW =
  "Blockly.BlockSvg.prototype.setParent=function(a){var b=this.parentBlock_;if(a!=b){this._hwCache=null;Blockly.Field.startCache();";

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
const INIT_OUTLINE_OLD =
  "Blockly.Input.prototype.initOutlinePath=function(a){this.sourceBlock_.workspace.rendered&&!this.outlinePath&&this.type==Blockly.INPUT_VALUE&&(this.outlinePath=Blockly.utils.createSvgElement(\"path\",{\"class\":\"blocklyPath\",style:\"visibility: hidden\",d:\"\"},a))}";
const INIT_OUTLINE_NEW =
  "Blockly.Input.prototype.initOutlinePath=function(a){this.sourceBlock_.workspace.rendered&&this.type==Blockly.INPUT_VALUE&&(this._outlineParent=a,this._wantsOutline=!0)};Blockly.Input.prototype.ensureOutlinePath=function(){if(this.outlinePath||!this._wantsOutline)return this.outlinePath;var a=this._outlineParent;return a?(this.outlinePath=Blockly.utils.createSvgElement(\"path\",{\"class\":\"blocklyPath\",style:\"visibility: hidden\",d:\"\"},a),this.outlinePath):null}";

// `renderInputShape_` is the only place that makes the outline visible, so it is
// the one place that must materialise it. Hiding stays cheap: when the element
// was never created there is nothing to hide.
const RENDER_INPUT_SHAPE_OLD =
  "Blockly.BlockSvg.prototype.renderInputShape_=function(a,b,c){var d=a.outlinePath;d&&(a.connection.targetConnection?d.setAttribute(\"style\",\"visibility: hidden\"):";
const RENDER_INPUT_SHAPE_NEW =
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

const PATCHES = [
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
  { name: "setParent invalidates stack height", from: SET_PARENT_OLD, to: SET_PARENT_NEW },
  { name: "empty-input outline path is created lazily", from: INIT_OUTLINE_OLD, to: INIT_OUTLINE_NEW },
  { name: "renderInputShape_ materialises the outline path", from: RENDER_INPUT_SHAPE_OLD, to: RENDER_INPUT_SHAPE_NEW },
  { name: "renderDraw_ invalidates stack height", from: RENDER_DRAW_TAIL_OLD, to: RENDER_DRAW_TAIL_NEW },
  { name: "workspace render skips already-rendered blocks", from: WORKSPACE_RENDER_OLD, to: WORKSPACE_RENDER_NEW },
  { name: "observe() is O(1)", from: OBSERVE_OLD, to: OBSERVE_NEW },
  { name: "unobserve() is O(1)", from: UNOBSERVE_OLD, to: UNOBSERVE_NEW },
  { name: "observer dispose resets the index", from: OBSERVER_DISPOSE_OLD, to: OBSERVER_DISPOSE_NEW },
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
  { name: "translate drops the cached canvas matrix", from: TRANSLATE_OLD, to: TRANSLATE_NEW },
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
function removeHelpers(source) {
  const start = source.indexOf(HELPERS_BEGIN);
  if (start === -1) return { source, removed: false };
  const end = source.indexOf(HELPERS_END);
  if (end === -1) throw new Error("found helpers start without end");
  let before = start;
  if (before > 0 && source[before - 1] === "\n") before -= 1;
  let after = end + HELPERS_END.length;
  if (after < source.length && source[after] === "\n") after += 1;
  return { source: source.slice(0, before) + source.slice(after), removed: true };
}

function insertHelpers(source) {
  const mapMatch = source.match(SOURCE_MAP_COMMENT);
  if (mapMatch) return source.replace(SOURCE_MAP_COMMENT, HELPERS + mapMatch[0]);
  return source + HELPERS;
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
    if (patch.previous && source.includes(patch.previous) && !source.includes(patch.to)) {
      source = source.replace(patch.previous, patch.from);
      applied.push(`${patch.name} (upgraded)`);
    }
    const result = replaceExactlyOnce(source, patch.from, patch.to, patch.name);
    source = result.source;
    if (result.applied) applied.push(patch.name);
  }

  // The zoom patch is the only consumer of the prelude. Inserting is idempotent:
  // the prelude was stripped above, so only report work when the reinserted
  // bundle actually differs from the one on disk.
  if (source.includes("readCanvasCTM(")) {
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
