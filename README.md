Tested stable builds of PenguinMod

# PenguinMod Desktop

An Electron wrapper around the compiled PenguinMod editor, with a small built-in
local assistant for block scripts. There is no account, key, server, or setup.

## Run

```bash
npm install
npm start
```

Build packages with `npm run build:linux`, `npm run build:appimage`, or
`npm run build:deb`.

## Built-in assistant

Everything runs in the editor process and works offline.

- **Tab** accepts the subtle “Next” prediction next to the block you are working
  on. Predictions learn from existing scripts, hat blocks, and branch context
  (loops, if branches, and broadcast scripts).
- Empty **input sockets** also get predictions. Tab fills conditions, numbers,
  text, and multi-input operator blocks using values already present in nearby
  inputs where possible.
- **Empty loop and if bodies** get an “Inside” prediction for the first
  statement to put there, since a reporter cannot go in a statement socket.
- Predictions are **context aware**. Inside `if <mouse clicked?>`, a nested `if`
  suggests `touching mouse-pointer?`; inside `if <key pressed?>`, it suggests a
  related condition instead of repeating the same block.
- Input metadata is **discovered from the live editor**, not hard coded. At boot
  and whenever the toolbox changes, the assistant inspects the real scratch-blocks
  blocks to learn each input's shadow type, field name, dropdown values and
  variable type. That covers extensions (pen, music, ...) and PenguinMod extras
  automatically, so menus arrive as working dropdowns and colour inputs arrive
  as colour pickers instead of blank text fields.
- Discovery is **cached**. Block definitions only change when an extension is
  loaded, so the headless probe runs once and is reused; only the flyout (which
  carries per-sprite menus) is re-read. A refresh costs about 2 ms instead of
  30-70 ms, which matters because it runs on every workspace and target update.
- A block is only ever inserted if every required input and field could be
  filled. Anything that cannot be built completely is skipped rather than left
  as an empty shell.
- The prediction chip is repositioned at most once per animation frame, and the
  assistant does no work at all while you are just panning.
- **Undo** on the prediction toast removes the inserted block.

The assistant only predicts; it does not audit your project. The earlier
static-analysis and block-marker system has been removed.

## Packaged projects: lazy asset loading

The editor loads every costume and sound up front. Packaged projects built with
this packager do not: they keep each asset's metadata (names, ids, rotation
centres, sample rates) but fetch and decode the bytes only when the asset is
first used. For a project with hundreds of assets that turns a multi-second
load into an instant one.

Nothing needs to be configured. If a switch or sound happens before its asset is
ready, the load starts immediately and is applied as soon as it arrives, so the
worst case is a costume appearing a frame later.

### Asset Loading blocks

Packaged projects (and the editor) include an **Asset Loading** category:

| Block | Purpose |
| --- | --- |
| `preload every costume and sound` | Load everything, e.g. on the title screen. |
| `preload costume [name]` | Load one costume of the current sprite. |
| `preload sound [name]` | Load one sound of the current sprite. |
| `preload all assets of [sprite]` | Load a whole sprite, useful for a boss or level. |
| `costume [name] loaded?` / `sound [name] loaded?` | Check without waiting. |
| `assets still loading` | How many assets are deferred or in flight. |
| `all assets loaded?` | True once nothing is pending. |
| `wait until all assets are loaded` | Load everything and wait. |

Use them before timing-sensitive moments, for example preloading a sound so it
plays with no delay on the first hit. In the editor nothing is deferred, so the
`loaded?` blocks report true and the preload blocks return immediately - projects
behave identically in both places.

Scripts do not have to call these blocks to be correct. `play sound`, `switch
costume` and the other asset-touching blocks wait for a deferred asset to finish
loading before they run, so a sound started on the first frame still plays.

### Assets that are still loading

A deferred asset has a loader attached; once that loader starts it is removed
and the asset is *in flight* until it resolves. "Still loading" therefore means
**deferred or in flight**, and every place that asks the question checks both:

- the `play sound` / `switch costume` wrappers wait for a load already in
  progress instead of running against an unset `soundId`/`skinId`;
- concurrent plays join one shared load rather than each starting their own;
- `assets still loading` and `all assets loaded?` count in-flight assets;
- `costume [name] loaded?` / `sound [name] loaded?` report false while loading.

Checking only for the pending loader was wrong: a second access during a load
saw no loader and treated the asset as ready, which made a sound started during
its own load play silently.

### The shared `util`

When a wrapper defers a primitive, it must not hand the original `util` back to
it later. `util.target` is a getter returning `this.thread.target`, and in
compiled scripts `util` is the single `CompatibilityLayerBlockUtility` shared by
every script -- its `thread` is reassigned for each block that runs. Resuming
after an await therefore ran the primitive against whichever block ran most
recently:

- the sound played with another sprite's volume and effects, which sounds like
  stale or "old" properties;
- if that sprite had no sound of the same name, `_getSoundIndex` returned `-1`
  and the play was dropped entirely, so the game went quiet.

`pinTarget` copies `util` and redefines only `target` to the target captured
when the block ran. Everything else (`sequencer`, branch state) stays live
through the prototype chain.

### How it works

- `build/packager-app/scaffolding/lazy-assets.js` is the runtime shim. It is
  inlined into `scaffolding-min.js` and `scaffolding-full.js` by
  `tools/patch-lazy-assets.js`, which also rewrites the sb3/sb2 deserializers to
  register deferred loaders instead of loading immediately.
- `build/ai/extensions/asset-loading.js` implements the blocks. The editor
  registers it as a builtin extension; packaged projects get the same file
  inlined into their bundle.

Registration has to happen **before the project is deserialized**. A project
using these blocks lists `penguinAssetLoading` among its extension ids, and
`Runtime#installTargets` resolves those ids through
`ExtensionManager#isBuiltinExtension` while loading. Registering afterwards is
too late and the load fails with `Unknown extension: penguinAssetLoading`. The
extension also cannot self-register in a packaged runtime, because its
`Scratch.extensions` global only exists while an unsandboxed extension is being
loaded. `enable()` therefore calls `addBuiltinExtension` up front, and
`loadProject` re-asserts it before deserializing.

Regenerate the packaged runtime after changing either file:

```bash
npm run patch:lazy-assets
```

The patch is idempotent and only touches `build/packager-app/scaffolding/*`, so
the editor keeps its eager loading.

### Testing load latency in the editor

The editor loads everything up front, so a project that stutters or drops a
sound while assets arrive when packaged looks fine here. To reproduce it, click
the clock button in the stage header (next to the small/large/fullscreen
controls), tick **Simulate load delay**, and press the green flag. The button is
ringed in blue while the simulation is active.

The two asset kinds then behave the way a packaged build makes them behave:

- **Costumes** switch immediately, but the image is withheld. The sprite
  disappears for the configured time and then pops back in wearing the new
  costume. This is the visible pop-in that packaged projects have and the editor
  normally hides.
- **Sounds** hold their play block until the asset is ready, then start.

Loads are **serialised into a single queue**, one delay each, so assets arrive
one after another rather than all at the same moment. That is what a network
fetch does: the browser only runs so many requests concurrently, so asking for a
sprite's whole costume list does not deliver it instantly. With a 300 ms setting
the first asset lands at ~300 ms, the second at ~600 ms, and so on.

Waiting on the costume *block* instead would be wrong: the sprite would keep its
old image during the delay and then change in one step, so there would be no
pop-in at all, and the script would stall in a way packaged builds never do.
That is why the costume primitives are unwrapped again after the shim installs
them and the renderer suppresses the skin instead.

It is remembered across reloads, and `window.PenguinLoadDelay.setDelayMs(1500)`
works from the console for a quick change.

The button is a real stage-header button using the editor's own classes, and the
popover uses the theme's `--text-primary` and surface tokens, so it follows the
light and dark themes like the rest of the UI. The popover is fixed-positioned
because the GUI's flex wrapper sets `overflow: hidden`, which clipped it when it
was absolutely positioned inside the header.

The checkbox drives the real shim rather than a copy of the behaviour, so what
you see is the same code path packaged projects run:

- `build/packager-app/scaffolding/lazy-assets.js` is also loaded by
  `build/editor.html`, so `ScaffoldingLazyAssets.enable(runtime)` is available.
- `build/ai/penguin-load-delay.js` listens for `PROJECT_START`, and on each flag
  marks every costume and sound deferred with a loader that only waits. Nothing
  is unloaded, so the editor itself is unaffected and clearing the deferrals
  restores instant access.

The simulator is editor-only and is never included in the packaged bundles; a
test asserts that.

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

The code-syntax theme draws blocks as **outlines**: every block path has
`fill="none"` and the real colour is in `stroke`. So the variable became the
literal string `none`, `background-color: none` is invalid CSS, the declaration
was dropped, and the menu rendered fully transparent.

`tools/patch-context-menu.js` makes the addon resolve the colour defensively:
the fill when it is a real colour, otherwise the stroke, otherwise the computed
stroke. If nothing usable is found the variable is left unset, so the stylesheet
has no effect and the menu keeps its normal background instead of going
transparent.

```bash
npm run patch:context-menu
```

Idempotent.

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

The suite exercises the predictor with realistic block graphs, including a
10,000-block performance case, plus the lazy asset shim, the Asset Loading
extension, and the patcher.

`test/strip-packaged.test.js` covers the bundle trimmer. Its unit tests build a
small webpack bundle in memory; the integration tests run against `packertest/`
(the packaged project fixture) and are skipped when that directory is absent.

To run the integration test against a real project, point it at a **copy** of a
PMP file:

```bash
PAI_REAL_PROJECT=/path/to/copy.pmp npm test
```

The test reads `project.json` from the copy and never writes to it. Without the
variable, the real-project test is skipped.
