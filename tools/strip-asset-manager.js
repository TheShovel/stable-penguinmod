"use strict";

/**
 * Removes the lazy-asset ("Asset Loading") system from the packaged runtime.
 *
 * The feature was added by tools/patch-lazy-assets.js, which rewrote the sb2/sb3
 * deserializers to register deferred loaders and appended the runtime shim plus
 * the Asset Loading extension to both scaffolding bundles. It is no longer
 * wanted, so this restores those four call sites to eager loading and removes
 * the appended block.
 *
 * What it changes
 * ---------------
 *  - build/packager-app/scaffolding/scaffolding-{min,full}.js: revert the four
 *    `if (runtime.lazyAssets) { ... }` sites, and delete the inlined
 *    `lazy-assets.js` + `asset-loading.js` section.
 *  - build/editor.html: drop the three <script> tags (the shim, the extension
 *    and the load-delay simulator).
 *  - packertest/script.js: the checked-in packaged fixture, same rewrite.
 *
 * The source files (lazy-assets.js, the extension, the load-delay simulator and
 * patch-lazy-assets.js itself) are deleted by the caller; this script only
 * touches generated bundles, so it can be re-run safely and is idempotent.
 *
 * Every rewrite is anchored on exact text and must match the expected number of
 * times, so a bundle built from different sources fails loudly instead of being
 * silently mangled.
 */

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const scaffoldDir = path.join(root, "build", "packager-app", "scaffolding");
const editorHtml = path.join(root, "build", "editor.html");
const fixtures = [path.join(root, "packertest", "script.js")];

const SHIM_BEGIN = "/* ==== lazy-assets.js (inlined) ==== */";
const SHIM_END = "/* ==== end lazy-assets.js ==== */";

// The four deserializer rewrites, in reverse. Each entry maps the patched text
// back to the upstream line. The patched bodies are exactly what
// patch-lazy-assets.js wrote, so the reverse is a literal replacement.
const DESERIALIZER_REVERSIONS = [
  {
    name: "sb3 costume",
    from: [
      "if (runtime.lazyAssets) {",
      "      runtime.lazyAssets.defer(costume, () => deserializeCostume(costume, runtime, zip).then(() => loadCostume(costumeMd5Ext, costume, runtime)));",
      "      return Promise.resolve(costume);",
      "    }",
      "    return deserializeCostume(costume, runtime, zip).then(() => loadCostume(costumeMd5Ext, costume, runtime));",
    ].join("\n    "),
    to: "return deserializeCostume(costume, runtime, zip).then(() => loadCostume(costumeMd5Ext, costume, runtime));",
  },
  {
    name: "sb3 sound",
    from: [
      "if (runtime.lazyAssets) {",
      "      runtime.lazyAssets.defer(sound, () => deserializeSound(sound, runtime, zip).then(() => loadSound(sound, runtime, assets.soundBank)));",
      "      return Promise.resolve(sound);",
      "    }",
      "    return deserializeSound(sound, runtime, zip).then(() => loadSound(sound, runtime, assets.soundBank));",
    ].join("\n    "),
    to: "return deserializeSound(sound, runtime, zip).then(() => loadSound(sound, runtime, assets.soundBank));",
  },
  {
    name: "sb2 costume",
    from: [
      "if (runtime.lazyAssets) {",
      "        runtime.lazyAssets.defer(costume, () => deserializeCostume(costume, runtime, zip, assetFileName, textLayerFileName).then(() => loadCostume(costume.md5, costume, runtime, 2 /* optVersion */)));",
      "        costumePromises.push(Promise.resolve(costume));",
      "      } else {",
      "        costumePromises.push(deserializeCostume(costume, runtime, zip, assetFileName, textLayerFileName).then(() => loadCostume(costume.md5, costume, runtime, 2 /* optVersion */)));",
      "      }",
    ].join("\n        "),
    to: "costumePromises.push(deserializeCostume(costume, runtime, zip, assetFileName, textLayerFileName).then(() => loadCostume(costume.md5, costume, runtime, 2 /* optVersion */)));",
  },
  {
    name: "sb2 sound",
    from: [
      "if (runtime.lazyAssets) {",
      "        runtime.lazyAssets.defer(sound, () => deserializeSound(sound, runtime, zip, assetFileName).then(() => loadSound(sound, runtime, soundBank)));",
      "        soundPromises.push(Promise.resolve(sound));",
      "      } else {",
      "        soundPromises.push(deserializeSound(sound, runtime, zip, assetFileName).then(() => loadSound(sound, runtime, soundBank)));",
      "      }",
    ].join("\n        "),
    to: "soundPromises.push(deserializeSound(sound, runtime, zip, assetFileName).then(() => loadSound(sound, runtime, soundBank)));",
  },
];

function countOf(source, needle) {
  return source.split(needle).length - 1;
}

/**
 * Deletes the inlined shim + extension block, including the single newline that
 * patch-lazy-assets.js inserted on each side, so repeated runs are identical.
 */
function removeInlinedShim(source) {
  const start = source.indexOf(SHIM_BEGIN);
  if (start === -1) return { source, removed: false };
  const end = source.indexOf(SHIM_END);
  if (end === -1) throw new Error("found shim start without end");
  let before = start;
  if (before > 0 && source[before - 1] === "\n") before -= 1;
  let after = end + SHIM_END.length;
  if (after < source.length && source[after] === "\n") after += 1;
  return { source: source.slice(0, before) + source.slice(after), removed: true };
}

function stripBundle(file) {
  if (!fs.existsSync(file)) return { file, skipped: "missing" };
  const original = fs.readFileSync(file, "utf8");
  let source = original;
  const applied = [];

  for (const revision of DESERIALIZER_REVERSIONS) {
    const count = countOf(source, revision.from);
    // An absent site is already eager (some bundles only carry one
    // deserializer); that is not work performed.
    if (count === 0) continue;
    if (count !== 1) {
      throw new Error(`${path.basename(file)}: ${revision.name} matched ${count} times, expected 1`);
    }
    source = source.replace(revision.from, revision.to);
    applied.push(revision.name);
  }

  const shim = removeInlinedShim(source);
  source = shim.source;
  if (shim.removed) applied.push("inlined shim removed");

  // Nothing in the runtime should still reference the hook.
  const leftovers = countOf(source, "runtime.lazyAssets") + countOf(source, "lazyAssets.defer");
  if (leftovers !== 0) {
    throw new Error(`${path.basename(file)}: ${leftovers} lazyAssets reference(s) remain`);
  }

  if (source !== original) fs.writeFileSync(file, source);
  return { file, applied, before: original.length, after: source.length };
}

// The three script tags the feature added to the editor. They are adjacent, but
// they are removed individually so a partially-edited page still converges.
const EDITOR_SCRIPTS = [
  '<script src="ai/extensions/asset-loading.js"></script>',
  '<script src="packager-app/scaffolding/lazy-assets.js"></script>',
  '<script src="ai/penguin-load-delay.js"></script>',
];

function stripEditorHtml(file) {
  if (!fs.existsSync(file)) return { file, skipped: "missing" };
  const original = fs.readFileSync(file, "utf8");
  let source = original;
  const applied = [];
  for (const tag of EDITOR_SCRIPTS) {
    const count = countOf(source, tag);
    if (count === 0) continue;
    if (count !== 1) throw new Error(`editor.html: ${tag} matched ${count} times`);
    source = source.replace(tag, "");
    applied.push(tag.replace(/<script src="|"><\/script>/g, ""));
  }
  if (source !== original) fs.writeFileSync(file, source);
  return { file, applied, before: original.length, after: source.length };
}

function main() {
  const bundles = ["scaffolding-min.js", "scaffolding-full.js"].map((name) =>
    path.join(scaffoldDir, name)
  );
  const results = [
    ...bundles.map(stripBundle),
    ...fixtures.map(stripBundle),
    stripEditorHtml(editorHtml),
  ];

  for (const result of results) {
    const rel = path.relative(root, result.file);
    if (result.skipped) {
      console.log(`skipped ${rel}: ${result.skipped}`);
      continue;
    }
    console.log(
      `stripped ${rel}: ` +
        `${result.applied.length ? result.applied.join(", ") : "already clean"} ` +
        `(${result.before} -> ${result.after} bytes)`
    );
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  main,
  stripBundle,
  stripEditorHtml,
  removeInlinedShim,
  DESERIALIZER_REVERSIONS,
  EDITOR_SCRIPTS,
  SHIM_BEGIN,
  SHIM_END,
};
