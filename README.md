Tested stable builds of PenguinMod

# PenguinMod Desktop

An Electron wrapper around the compiled PenguinMod editor. There is no account,
key, server, or setup.

## Run

```bash
npm install
npm start
```

Build packages with `npm run build:linux`, `npm run build:appimage`, or
`npm run build:deb`.

## Packaged projects: asset loading

Assets are loaded eagerly. The packed runtime used to defer costume and sound
bytes behind a lazy-load shim, with an **Asset Loading** extension exposing
`preload ...` / `... loaded?` blocks. That system is gone: `vm.loadProject`
now deserializes and decodes every asset up front, exactly like the editor,
so there is one code path and no deferred state to reason about.

`tools/strip-asset-manager.js` is the migration that removed it - it reverts
the four deserializer call sites to eager loading and deletes the inlined
shim. It is idempotent and is kept so older packaged bundles can be cleaned
the same way.

### Fast start: no loading screen

Packaged projects used to show a full-screen loader while the project
deserialized, then either start (autoplay) or wait for a click on a green-flag
overlay. Both are time the player spends not playing.

`tools/patch-fast-start.js` removes the loader entirely and starts the VM the
moment the project is deserialized:

```js
const run = async () => {
  const projectData = await getProjectData();
  await scaffolding.loadProject(projectData);
  scaffolding.start();
};
```

What goes: the loading markup, its styles, `setProgress`/`interpolate`, the
`storage.onprogress` callback that ran on every asset load, the element lookups,
and the click-to-start overlay. The `autoplay` option no longer changes
anything - with no loader and no overlay there is nothing left to gate on.

What stays: `loadProject` (the VM cannot run a project it has not deserialized,
so that await is irreducible), and the error screen, so a failed load still
explains itself instead of showing a blank window.

```bash
npm run patch:fast-start
```

Idempotent. This changes the *template*, so projects packaged earlier keep their
old loader until they are packaged again.

Measured on the bundled example project: `PROJECT_LOADED` at ~110 ms and
`RUNTIME_STARTED`/`PROJECT_START` immediately after, with no visible loader and
no click. The stock template had the same deserialize time, but the game did not
begin until the player clicked the overlay.

## Runtime performance

While a project runs, the VM executes the same handful of bookkeeping
operations on every tick. Those paths were doing far more allocation than they
needed to, so `tools/patch-runtime-perf.js` rewrites them in the compiled
bundles:

- Thread status checks used static getters (`Thread.STATUS_RUNNING` and
  friends), which are function calls. They are inlined to their numeric values.
  The getters stay in place, and comments keep the readable names.
- `Thread#getId` rebuilt its `"<target>&<block>"` string on every call. It is
  now cached and invalidated only when the target or top block actually changes.
- `Runtime#_step` called `filter()` on the thread list every tick, allocating a
  fresh array even when no thread had been killed. It compacts in place instead.
- The per-tick monitor-thread count built two spread copies plus a third
  combined array. It now counts in place.
- **Block glow is removed.** The editor highlighted the running stack by
  resolving every thread's current block back to a script id on every tick and
  diffing that against the previous frame. It is decoration, and in a packaged
  project nothing observes it at all, so the whole path is gone:
  `requestScriptGlowInFrame` bookkeeping, `_updateGlows`, the glow calls in
  `_step`/`setEditingTarget`, and the per-block flag in `execute`. Running blocks
  no longer light up. `glowScript`/`glowBlock` and the `SCRIPT_GLOW_*`/
  `BLOCK_GLOW_*` constants stay defined so existing subscribers keep working;
  the events simply never fire. `quietGlow` remains as a no-op because
  `Blocks#deleteBlock` still calls it, and `blockGlowInFrame` is kept because the
  `jg_3d` extension reads it to report which block is executing.
- `execute()` re-tested `blockContainer.forceNoGlow` on every block; the result
  is fixed for the call, so it is hoisted out of the loop. (That flag now only
  gates the retained `blockGlowInFrame` tracking.)
- The monitor tick was O(monitors × threads). `runAllMonitored` calls
  `addMonitorScript` for every visible monitor, and each call scanned the whole
  thread list. The runtime now collects the live monitor top blocks once per
  tick into a `Set`, so each monitor costs one lookup. The scan is still used as
  a fallback for monitors with no owning target.
- The monitor cache did two `getBlock()` lookups per monitored block and then
  destructured every entry on every tick. It builds in one pass now.
- The draw loop called `drawable.scale`, a getter that allocates a fresh
  `[x, y]` array, once per drawable per frame. It reads the internal vector.
- Per drawable, `_drawThese` copied uniforms into a loop-local object up to
  three times (before the viewport test, after it, then merged with the skin
  uniforms); only the last copy was ever used. The transform is still refreshed
  before the viewport test, but the uniforms are copied exactly once.
- Every drawable called `setTextureParameters`, issuing two `gl.texParameteri`
  calls even when the filter was already correct. The applied filter is cached
  per texture. The cache key includes the drawable's direction, enabled effects
  and both scale axes, because `SVGSkin.useNearest` depends on all of them —
  a rotating sprite must be able to switch modes on the same texture. Pen skins
  redraw into their texture, so they bypass the cache entirely.

The rewrites are pure optimisations (same inputs, same outputs) apart from the
glow removal, which is a deliberate feature deletion. Each rewrite is anchored
on exact upstream text and must match exactly once, so a bundle built from
different sources fails loudly rather than being silently mangled.

```bash
npm run patch:runtime-perf   # apply to both scaffolding bundles and the editor chunk
npm run bench:runtime-perf   # compare against the pre-patch baseline commit
```

Both scripts are idempotent. The benchmark compares against the last commit
before this work (pass a ref to compare against something else); comparing to
`HEAD` is meaningless once the patches are committed.

| Hot path | Before | After | Result |
| --- | --- | --- | --- |
| Monitor tick (40 monitors, 240 threads) | 945 ms | 101 ms | 9.3x |
| `updateThreadMap` (200 threads) | 1.41 s | 0.22 s | 6.5x |
| Thread compaction (200 threads) | 352 ms | 67 ms | 5.3x |
| Monitor thread count (240 threads) | 354 ms | 92 ms | 3.8x |
| Glow pass (200 threads) | 3.57 s | 0 | removed |
| Texture filtering (200 frames × 100 sprites) | 40 000 GL calls | 200 | 200x fewer |

## Block workspace performance

The block workspace is scratch-blocks, which ships as part of the compiled
`build/js/sb.js` bundle. There is no Blockly source in this repo, so
`tools/patch-workspace-perf.js` applies surgical rewrites to the shipped code,
the same way the runtime patcher does.

The problem is not micro-optimisation. With a few thousand blocks in one sprite,
several routines do work proportional to the whole workspace when they only need
to do work proportional to what changed:

- **`Workspace.clear` disposed blocks one at a time, and every dispose called
  `resizeContents`.** Clearing 4 000 blocks meant 4 000 scrollbar resizes.
  Resizes are now suppressed for the duration and performed once. This is the
  path every sprite switch takes.
- **`getBlocksBoundingBox` walked every top-level block and recursed each
  stack**, and `getMetrics` calls it several times per scroll and zoom event.
  The box is memoised and invalidated by `resizeContents`, `moveBy` and `clear`.
- **`getHeightWidth` recursed through the rest of the stack**, and
  `renderCompute_` asks each statement input's child for its height, so
  rendering an L-block stack was O(L²). A 80-block stack made 162 calls. The
  subtree height is memoised and dropped in `setParent` (the single choke point
  for connect/disconnect) and in `renderDraw_`.

  The memo caches the arithmetic, not the object. Callers legitimately mutate
  what they get back: `IntersectionObserver.checkForIntersections` does
  `size.width *= scale; size.height *= scale` on every cull pass, and
  `DropDownDiv.position_` does the same. Returning the cached object therefore
  scaled the stored value again on each pass - a 960 px stack read 134 px after
  five pans, and the cull then hid stacks that were plainly on screen, which
  looked like blocks flickering in and out. Each call now returns a fresh
  object. `getBlocksBoundingBox` does the same for the same reason, even though
  no current caller mutates it.
- **`WorkspaceSvg.render` re-rendered every block**, including blocks that were
  already drawn, and it runs on every `setVisible(true)` - every time the Code
  tab is shown. It now renders only blocks that are not yet rendered;
  `BlockSvg.render` already walks the parent chain for those.
- **`IntersectionObserver.observe`/`unobserve` scanned the list with
  `indexOf`/`filter`**, so building a workspace with N stacks cost O(N²) in
  bookkeeping. They keep a `Set` index alongside the array.
- **Every value input allocated a `<path>` for the empty-input drop-target
  placeholder and hid it.** `initOutlinePath` created the element in `initSvg`
  with `visibility: hidden`, and `renderInputShape_` only ever unhid it when the
  input had no connected block - so in a normal project the path was created,
  styled and kept in the DOM without ever being drawn. On 11 850 blocks that was
  5 850 paths, 11% of the canvas. It is now created lazily on first real use, so
  a filled input costs nothing while emptying an input still shows the
  placeholder.
- **Only whole stacks were ever culled.** `updateIntersectionObserver`
  observes a block only when it has no parent, so anything inside a stack was
  always rendered. A single script with thousands of blocks therefore drew in
  full no matter where the viewport was: a 3 000-block thread measured 19 990
  SVG nodes, 41 blocks actually on screen, and 398 ms per scroll frame.

  The blocks cannot be removed from the DOM - `getRelativeToSurfaceXY` walks
  the parent groups to compute a position, and connections depend on the tree -
  and a stack cannot be hidden by `display:none` on a nested group, because
  each block's `<g>` is a child of its parent block's `<g>`: hiding one hides
  everything below it.

  What works is hiding each off-screen block's *own* content - its path, field
  text and shadow - while leaving the next block's group in place. One
  depth-first walk accumulates the translate transforms and decides for every
  block at once; asking each block for `getRelativeToSurfaceXY()` instead
  measured 1 547 ms for 3 001 blocks, against 30 ms for the walk. Same
  3 000-block thread: scroll 115.2 ms -> 39.8 ms, with every on-screen block still
  fully drawn.
- **`WorkspaceSvg.zoom` called `getCanvas().getCTM()` twice.** `getCTM` flushes
  the SVG layout, and with thousands of blocks that is 17 000+ nodes: 144 ms of
  a 180 ms zoom step. The canvas `g` is the only transformed node, so the matrix
  is built from its `transform` attribute instead, and invalidated in
  `translate`.

- **Panning reinstated the whole SVG subtree.** `translate` moved the block
  canvas with an SVG `transform` *attribute*, which invalidates layout for every
  node under it. Applying the same matrix through CSS puts the canvas on its own
  compositing layer, so a pan is a GPU transform of an already-painted layer.
  The `matrix()` form takes the identical six values, verified by comparing
  block rectangles before and after: `max delta 0.00px`.

  Two coordinate helpers had to be taught about it, because they parse the
  attribute directly and a CSS transform is invisible to them:
  `Blockly.utils.getRelativeXY` and `Blockly.utils.getScale_`. Without that,
  screen-to-workspace conversion was off by the whole scroll offset and every
  dragged block landed about 190 px from the cursor. `getScreenCTM()` does see CSS
  transforms, so both fall back to it when the attribute is absent.

- **The empty-input outline path had to keep its colour.** `updateColour` and the
  `editor-theme3` addon both write `fill` on `input.outlinePath` and skip it when
  the element does not exist yet. A lazily created path now applies the fill that
  was recorded while it was absent, so coloured-text mode still tints the
  placeholder.

Measured with `tools/bench-workspace-perf.js` on a sprite of 3 950 rendered
blocks (17 850 SVG elements), before and after:

| Operation | Before | After | Result |
| --- | --- | --- | --- |
| Zoom step | 160 ms | 0.14 ms | 100% |
| `workspace.render` (tab show) | 153 ms | 0.6 ms | 100% |
| Pan frame | 0.51 ms | 0.04 ms | 92% |
| Drag block | 0.40 ms | 0.11 ms | 73% |
| Create block | 3.9 ms | 1.7 ms | 57% |
| `workspace.clear` | 170 ms | 161 ms | 5% |

Every frame-level operation now fits inside the 16.7 ms a 60 fps frame allows.
The same fixes hold at larger sizes: with 20 000 blocks across 8 sprites the zoom
step goes from 191 ms to 0.14 ms and `workspace.render` from 199 ms to 0.8 ms.

`clear` is dominated by tearing down the SVG nodes and is left as it was apart
from the redundant resizes.

### Rendering a block re-rendered its whole thread

`BlockSvg.render` ends by re-rendering its parent, which re-renders *its* parent,
all the way to the top of the stack. Rendering any one block therefore cost
O(depth): dropping into a long thread meant thousands of path rebuilds. On a
750-deep stack, rendering the deepest block took **186 ms**.

A block's own drawn path only depends on its own rows, so the walk now stops as
soon as a block's own `height`/`width` come out of the render unchanged. It still
clears the ancestors' memoised height aggregates, because a vertical insertion
changes the stack's total height without changing any ancestor's own size.

The exception is a C-block (repeat/if/forever): its arms are drawn around the whole
substack, so the substack's total height *is* part of its path. Stopping at an
unchanged own size left it too short after a drop into its body - measured height
232 against 280 for a full repaint, with the inner blocks spilling out until
something forced a refresh. The walk therefore continues to the nearest ancestor
that owns a statement input and re-renders that one.

A parent's `nextConnection` also has type `NEXT_STATEMENT`, so "type is
`NEXT_STATEMENT`" alone matches every vertical link and re-renders the entire stack
again (214 ms). The connection is compared against the parent's next connection to
tell a substack from a plain link.

A third case is reparenting. `renderMoveConnections_` is what tightens a newly
connected child into its parent (`nextConnection.tighten_()`), and a block dragged
in from the flyout is already rendered and already has a size - so its own render
reports "no change", the short-circuit skipped the parent, and the block kept the
position it was dropped at. Because it was still registered as a child, the
parent's path then grew to cover the gap. Measured: a 101px block dropped under a
stack at x=365 sat at x=448, and every ancestor path inflated to 184px; the whole
tail of a long thread could disappear because the cull then computed positions from
those inflated paths. `setParent` now flags the block, and its next render
re-renders the parent once.

| Operation | Before | After | Result |
| --- | --- | --- | --- |
| Render the deepest block of a 750-deep stack | 185.7 ms | 0.69 ms | 99% |
| Insert into the middle of that stack | 920.3 ms | 13.2 ms | 99% |
| Scroll frame average, 3 000 blocks | 46.2 ms | 39.6 ms | 14% |

`tools/visual/run.js --only placement` drops a block onto every kind of connection
(next, previous, substack, empty workspace) with real pointer events and requires
one shared left edge, unchanged widths, no vertical overlap and nothing hidden.
Reverting the reparent flag makes five of its seven cases fail.

### Things measured and reverted

Kept honest by measuring rather than assuming:

- **Hiding block text below 0.5 zoom** (level of detail): 130.4 ms vs 126.3 ms per
  scroll frame at 0.4x - no benefit, so it was removed rather than kept.
- **Short-circuiting whole off-screen stack segments in the cull** made the zoom
  step regress from 2.2 ms to 123 ms, because it called `getHeightWidth()` per
  block inside the walk. Retried after the memo was fixed: it cost more to
  recognise a segment per block than it saved (49 ms -> 53 ms per cull call on a
  6 040-block workspace), so the plain walk stayed.
- **The cull walk itself is not a regression** from this work: at 6 040 blocks it
  costs 45 ms per call against the pre-session build's 50 ms, and the flyout
  scrolls at 16.5 ms per frame on both.
- **Caching each block's offset relative to its parent**: `setParent` can leave an
  absolute transform on a reparented block, so the cached "local" offset was no
  longer local and got counted twice. Blocks at y 588 reported y 1128 and were
  culled while visible - the whole tail of a stack vanished on drop.
- **Detaching off-screen subtrees** from the DOM instead of `display: none`:
  2 020 -> 877 ms in isolation, but 1 262 vs 1 045 ms in the real path, because
  `setParent` calls `getRelativeToSurfaceXY()` immediately afterwards and forces
  layout anyway.


### The editor's own scroll listener

Fixing Blockly was only half of it. The GUI registers
`onWorkspaceMetricsChange` on `workspace.translate` and `workspace.zoom`, and
that callback schedules a redux dispatch. The reducer rebuilds
`state.scratchGui.workspaceMetrics`, which re-renders the connected editor
shell - on every scroll frame. Measured with 3 950 blocks, scrolling one step
per animation frame: **460 ms average frame, p95 1 816 ms**.

That listener only stores the scroll position so it can be restored when
switching sprites; it does not need frame accuracy. `tools/patch-workspace-perf.js`
also rewrites the editor chunk so the listener is coalesced to at most one call
per 150 ms, with a trailing call so the final position is still saved. The same
scroll then averages 16.8 ms with a 21.7 ms p95.

### Unchanged block XML no longer rebuilds the workspace

`Blocks.onWorkspaceUpdate` calls `clearWorkspaceAndLoadFromXml` unconditionally,
which disposes every block and re-parses the XML. The VM emits `workspaceUpdate`
for events that do not touch the blocks at all - a metrics tick, a target
update, an extension refresh - and the XML is byte-identical in those cases.
Rebuilding a 4 000-block sprite is ~3 900 disposes and a full reparse.

The editor chunk now remembers the XML it last loaded and skips the rebuild when
the incoming XML matches. Anything that really changes the blocks produces
different XML and still reloads.

Both editor-half rewrites live in
`build/js/editor~embed~fullscreen~player~playground.js` and are applied by the
same `npm run patch:workspace-perf`.

### Project load

`vm.loadProject` splits into two halves. The VM half deserializes the project
JSON; the workspace half is the GUI building blocks for the editing target. The
benchmark reports both (`vm.loadProject (total)`, `vm only`, `workspace build`).

At 20 000 blocks the workspace build went from 953 ms to 723 ms. That half is
now bound by per-block cost: every block allocates SVG nodes, creates fields,
looks up tooltips and binds mouse handlers in `Blockly.Field.init` and
`domToBlockHeadless_`. Those are the same calls the editor needs for a block to
be editable, so they cannot be removed without changing behaviour - the win
comes from the caches above (`getHeightWidth`, the bounding box, the field width
cache) and from not re-rendering blocks that are already drawn.

The VM half is dominated by the deserializer in the vendor bundle, not by
Blockly.

```bash
npm run patch:workspace-perf
npm run bench:workspace-perf                    # current build
npm run bench:workspace-perf -- --baseline-ref HEAD   # before/after
```

The benchmark drives the real editor in headless Chromium over the DevTools
protocol, injects a generated project of a chosen size (`--blocks`, `--sprites`,
`--stack`) and reports load, sprite-switch and per-frame costs. It needs a
Chromium binary; set `CHROME_BIN` to override discovery.

### Visual regression suite

The patchers rewrite compiled code, so the only trustworthy check that the editor
still looks and behaves the same is to render it and compare. `tools/visual/run.js`
drives headless Chromium over the DevTools protocol and checks:

| Check | What it proves |
| --- | --- |
| every toolbox block renders | each category's flyout blocks have real path geometry and draw when scrolled into view |
| geometry | 200 block rectangles are identical across 5 scroll/zoom combinations |
| pan drag | a 90x60 drag scrolls by exactly 90x60 and the canvas transform agrees |
| toolbox drag | a block dragged out of the flyout lands under the cursor, not offset |
| create / undo / redo | a drag creates a block, Ctrl+Z removes it, Ctrl+Shift+Z restores it |
| field edit | double-click, type, Enter commits the value and closes the editor |

```bash
node tools/visual/run.js                      # current build
node tools/visual/run.js --baseline HEAD      # compare against a git ref
node tools/visual/run.js --only geometry      # one suite
```

With `--baseline` it also compares 200 block rectangles and a full 1400x900
screenshot against the reference build. A correct change reports
`max delta 0.00px` and a pixel difference under 0.5% (antialiasing only).

The patcher is idempotent and each rewrite is anchored on exact upstream text
and must match exactly once, so a bundle built from different sources fails
loudly rather than being silently mangled.

## Editor UI

The editor is a compiled React 16.4 app, and there is no GUI source in this
repo — `build/js/*` are committed webpack outputs. Changes to it are surgical
rewrites of the shipped bundle text, applied by `tools/patch-editor-ui.js`.

The one measured problem is **monitor churn**. While any monitor is visible,
every VM tick used to run this chain:

1. `execute` → `handleReport` → `runtime.requestUpdateMonitor(Map({...}))`
2. `requestUpdateMonitor` did `_monitorState.set(id, record)`, which always
   produced a new `OrderedMap` identity, even when the value was identical
3. `_step` saw `!_prevMonitorState.equals(_monitorState)` and emitted
   `MONITORS_UPDATE`
4. the GUI dispatched redux `UPDATE_MONITORS`
5. `connect()` rebuilt `{monitors, monitorLayout, customStageSize}`
6. `<MonitorList>` re-ran `.filter().map()` and re-rendered every `<Monitor>`

So with N visible monitors the whole overlay reconciled at the frame rate
whether or not anything changed. Two changes break the chain:

- **`requestUpdateMonitor` keeps identity.** It compares the merged record with
  the existing one and only assigns when they differ, so an unchanged value
  emits nothing, dispatches nothing and renders nothing.
- **`<Monitor>` is memoised.** React 16.4 has no `React.memo` (that landed in
  16.6), so the original component is renamed and the exported name becomes a
  wrapper that shallow-compares props. Every monitor prop is a flat primitive,
  and `params` comes from an immutable record, so the comparison is exact.

  The wrapper is declared immediately after the original function body, because
  `MonitorComponent.categories` and `.propTypes` are assigned eagerly at module
  top level. Declaring the wrapper after those assignments puts them in the
  temporal dead zone and the bundle throws
  `Cannot access 'MonitorComponent' before initialization` on load. The test
  suite now evaluates the module the way webpack does, so that failure cannot
  ship again.

The VM half is applied to the editor's vendor chunk and both packaged runtime
bundles, since the packaged player shows monitors too.

```bash
npm run patch:editor-ui
```

Idempotent, like the other patchers.

### Coloured context menus

The `editor-colored-context-menus` addon tints Blockly's right-click menu with
the block's colour. It reads the block's SVG `fill` and does
`removeAlpha(fill)`, which is just `substring(0, 7)` - fine for a six-digit hex,
wrong for anything else:

```js
const fill = removeAlpha(background.getAttribute("fill"));
widgetDiv.style.setProperty("--sa-contextmenu-bg", fill);
// stylesheet: background-color: var(--sa-contextmenu-bg) !important;
```

The addon assumes every block `fill` is a hex colour. That is true for stock
Scratch blocks, but a block path can legitimately have `fill="none"` with the
colour in `stroke` (an outline rendered by a theme or by CSS). In that case the
variable became the literal string `none`, `background-color: none` is invalid
CSS, the declaration was dropped, and the menu rendered fully transparent.

`tools/patch-context-menu.js` makes the addon resolve the colour defensively:
the fill when it is a real colour, otherwise the stroke, otherwise the computed
stroke. If nothing usable is found the variable is left unset, so the stylesheet
has no effect and the menu keeps its normal background instead of going
transparent.

This was originally written for the repo's own "code syntax" block theme, which
drew every block as an outline. That theme has been removed - the editor uses
stock Scratch block appearance again - but the addon fix stays, because the
assumption it corrects is still wrong for any outline-styled block.

```bash
npm run patch:context-menu
```

Idempotent.

### Block appearance

This build ships no custom block theme. `build/theme/` (the "code syntax" theme
that turned blocks into square outlines with monospace pseudo-code labels such
as `onFlag()` and `mv(`) was removed, and `build/editor.html` no longer loads
it. Blocks use the stock Scratch look: rounded corners, filled colours, the
normal labels.

## Trimming packaged bundles

A packaged project's `script.js` is the whole scaffolding bundle: the VM, the
renderer and storage, every built-in extension, and every bundled font. Most of
that is dead weight for a given project. `tools/strip-packaged.js` removes what
the project cannot use:

- **Extensions** the project does not list and never loads dynamically, together
  with their dependencies - dropping `jg3d`, `fr3d` and `pmOperatorsExpansion`
  takes three.js, cannon.js and mathjs with them.
- **Font families** the project never references. Families are found from the
  project's SVG costumes (`font-family="..."`) and from the font value on any
  `set font` block; if a project picks a font from a variable, or uses the
  "random font" option, every family is kept.
- **Duplicate font data**. The bundle carries three copies of
  `scratch-render-fonts` (one per nested package). Byte-identical copies are
  pointed at a single module, which the dead-code pass then removes.

```bash
npm run strip:packaged -- <packaged-project-dir> [options]
```

`<packaged-project-dir>` is a packager zip output: it must contain `script.js`
and `assets/project.json`. The tool writes `script.min.js` next to the input by
default (use `--in-place` to replace `script.js`, keeping a `.orig` backup, or
`--out` to choose a path).

It does not guess: it parses the bundle's webpack module map, rewrites the
built-in extension registry to drop unused entries, then keeps only modules
reachable from the entry point. Kept modules are copied byte for byte. Before
writing it checks that every surviving `require` still resolves and that the
bundle still parses, then serves the project to headless Chromium (when one is
installed) to confirm the VM boots with the same targets, threads and blocks as
the original.

```
Extensions dropped: ... jg3d, fr3d, music, pmOperatorsExpansion, ...
Fonts kept:         Handwriting, Pixel, Sans Serif
Modules:            866 -> 603
Font data merged:   6 duplicate module(s)
Size: 16.16 MB -> 5.54 MB (-10.62 MB, 65.7%)
```

Options:

| Option | Meaning |
| --- | --- |
| `--keep-all-fonts` | Do not prune font families. |
| `--keep-all-extensions` | Do not prune built-in extensions. |
| `--keep-extensions a,b` | Always keep these extension ids. |
| `--no-dedupe-fonts` | Keep duplicate copies of font data. |
| `--no-verify` | Skip the headless browser check. |
| `--dry-run` | Analyse and report without writing. |

The tool is idempotent: running it on its own output changes nothing.

## Tests

```bash
npm test
```

`test/strip-packaged.test.js` covers the bundle trimmer. Its unit tests build a
small webpack bundle in memory; the integration tests run against `packertest/`
(the packaged project fixture) and are skipped when that directory is absent.

`test/workspace-perf.test.js` covers the workspace and project-load patcher, and
`test/strip-asset-manager.test.js` covers the asset-manager removal.
