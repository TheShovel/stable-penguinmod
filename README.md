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
- A block is only ever inserted if every required input and field could be
  filled. Anything that cannot be built completely is skipped rather than left
  as an empty shell.
- **Checks** appear as small markers next to the relevant block. Hover or focus
  a marker to read the note; click it to center the block.
- Markers use three levels: **errors** (red), **warnings** (amber), and
  **information** (blue).
- Runtime VM errors use the same markers as static checks.
- **Performance checks** flag work that costs frame time: heavy forever loops,
  loops nested without a wait, expensive `touching color?` chains, oversized
  scripts, and empty loops that still burn a frame slice. While a project runs,
  slow stacks are measured directly and reported with the block to fix.
- **Undo** on the prediction toast removes the inserted block.

The analyzer covers references, unreachable code, empty sockets, loops,
broadcasts, clones, custom blocks, variables/lists, costumes/backdrops/sounds,
sprite references, numeric edge cases, and common no-op patterns.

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

### How it works

- `build/packager-app/scaffolding/lazy-assets.js` is the runtime shim. It is
  inlined into `scaffolding-min.js` and `scaffolding-full.js` by
  `tools/patch-lazy-assets.js`, which also rewrites the sb3/sb2 deserializers to
  register deferred loaders instead of loading immediately.
- `build/ai/extensions/asset-loading.js` implements the blocks. The editor
  registers it as a builtin extension; packaged projects get the same file
  inlined into their bundle.

Regenerate the packaged runtime after changing either file:

```bash
npm run patch:lazy-assets
```

The patch is idempotent and only touches `build/packager-app/scaffolding/*`, so
the editor keeps its eager loading.

## Tests

```bash
npm test
```

The suite exercises the analyzer and predictor with realistic block graphs,
including a 10,000-block performance case, plus the lazy asset shim, the Asset
Loading extension, and the patcher.

To run the integration test against a real project, point it at a **copy** of a
PMP file:

```bash
PAI_REAL_PROJECT=/path/to/copy.pmp npm test
```

The test reads `project.json` from the copy and never writes to it. Without the
variable, the real-project test is skipped.
