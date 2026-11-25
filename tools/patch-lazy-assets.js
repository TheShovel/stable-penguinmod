"use strict";

/**
 * Makes packaged projects load costumes and sounds lazily.
 *
 * The scaffolding bundles are compiled artifacts, but the deserializer that
 * enumerates assets is still readable. This script rewrites the two eager
 * `deserializeX(...).then(() => loadX(...))` call sites so they register a
 * deferred loader instead, and appends lazy-assets.js so the runtime has the
 * hooks that activate the deferred loaders.
 *
 * The editor is untouched: only build/packager-app/scaffolding/* are patched,
 * so the editor keeps loading everything up front.
 */

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const scaffoldDir = path.join(root, "build", "packager-app", "scaffolding");
const shimPath = path.join(scaffoldDir, "lazy-assets.js");
const extensionPath = path.join(root, "build", "ai", "extensions", "asset-loading.js");
const bundles = ["scaffolding-min.js", "scaffolding-full.js"];

// sb3 costumes. The comment lines are part of the original source and make the
// match unambiguous.
const SB3_COSTUME_OLD =
  "return deserializeCostume(costume, runtime, zip).then(() => loadCostume(costumeMd5Ext, costume, runtime));";
const SB3_COSTUME_NEW = [
  "if (runtime.lazyAssets) {",
  "      runtime.lazyAssets.defer(costume, () => deserializeCostume(costume, runtime, zip).then(() => loadCostume(costumeMd5Ext, costume, runtime)));",
  "      return Promise.resolve(costume);",
  "    }",
  "    return deserializeCostume(costume, runtime, zip).then(() => loadCostume(costumeMd5Ext, costume, runtime));",
].join("\n    ");

const SB3_SOUND_OLD =
  "return deserializeSound(sound, runtime, zip).then(() => loadSound(sound, runtime, assets.soundBank));";
const SB3_SOUND_NEW = [
  "if (runtime.lazyAssets) {",
  "      runtime.lazyAssets.defer(sound, () => deserializeSound(sound, runtime, zip).then(() => loadSound(sound, runtime, assets.soundBank)));",
  "      return Promise.resolve(sound);",
  "    }",
  "    return deserializeSound(sound, runtime, zip).then(() => loadSound(sound, runtime, assets.soundBank));",
].join("\n    ");

// sb2 costumes and sounds (same idea, different argument lists).
const SB2_COSTUME_OLD =
  "costumePromises.push(deserializeCostume(costume, runtime, zip, assetFileName, textLayerFileName).then(() => loadCostume(costume.md5, costume, runtime, 2 /* optVersion */)));";
const SB2_COSTUME_NEW = [
  "if (runtime.lazyAssets) {",
  "        runtime.lazyAssets.defer(costume, () => deserializeCostume(costume, runtime, zip, assetFileName, textLayerFileName).then(() => loadCostume(costume.md5, costume, runtime, 2 /* optVersion */)));",
  "        costumePromises.push(Promise.resolve(costume));",
  "      } else {",
  "        costumePromises.push(deserializeCostume(costume, runtime, zip, assetFileName, textLayerFileName).then(() => loadCostume(costume.md5, costume, runtime, 2 /* optVersion */)));",
  "      }",
].join("\n        ");

const SB2_SOUND_OLD =
  "soundPromises.push(deserializeSound(sound, runtime, zip, assetFileName).then(() => loadSound(sound, runtime, soundBank)));";
const SB2_SOUND_NEW = [
  "if (runtime.lazyAssets) {",
  "        runtime.lazyAssets.defer(sound, () => deserializeSound(sound, runtime, zip, assetFileName).then(() => loadSound(sound, runtime, soundBank)));",
  "        soundPromises.push(Promise.resolve(sound));",
  "      } else {",
  "        soundPromises.push(deserializeSound(sound, runtime, zip, assetFileName).then(() => loadSound(sound, runtime, soundBank)));",
  "      }",
].join("\n        ");

// Only the sb3 sites are matched globally. sb2's deserializer contains the same
// deserialize/load calls but different argument lists, so it is patched inside
// its own region (see patchSb2) to keep both deserializers correct.
const SB3_REPLACEMENTS = [
  { name: "sb3 costume", from: SB3_COSTUME_OLD, to: SB3_COSTUME_NEW },
  { name: "sb3 sound", from: SB3_SOUND_OLD, to: SB3_SOUND_NEW },
];

const SHIM_BEGIN = "/* ==== lazy-assets.js (inlined) ==== */";
const SHIM_END = "/* ==== end lazy-assets.js ==== */";
const SOURCE_MAP_COMMENT = /\n\/\/# sourceMappingURL=[^\n]*$/;

/**
 * sb2's deserializer builds its own `assets` object; patching inside that region
 * keeps the sb3 replacements from ever touching it.
 */
function patchSb2(source) {
  const anchor = "const assets = {\n    costumePromises: [],";
  const start = source.indexOf(anchor);
  if (start === -1) return { source, applied: [] };
  const end = source.indexOf("return assets;\n};", start);
  if (end === -1) return { source, applied: [] };

  let window = source.slice(start, end);
  const applied = [];
  if (window.includes(SB2_COSTUME_OLD) && !window.includes("runtime.lazyAssets.defer(costume")) {
    window = window.replace(SB2_COSTUME_OLD, SB2_COSTUME_NEW);
    applied.push("sb2 costume");
  }
  if (window.includes(SB2_SOUND_OLD) && !window.includes("runtime.lazyAssets.defer(sound")) {
    window = window.replace(SB2_SOUND_OLD, SB2_SOUND_NEW);
    applied.push("sb2 sound");
  }
  return { source: source.slice(0, start) + window + source.slice(end), applied };
}

function patchBundle(file) {
  const full = path.join(scaffoldDir, file);
  let source = fs.readFileSync(full, "utf8");
  const originalLength = source.length;

  // Remove any previous shim so the script is idempotent.
  const shimStart = source.indexOf(SHIM_BEGIN);
  if (shimStart !== -1) {
    const shimStop = source.indexOf(SHIM_END);
    if (shimStop === -1) throw new Error(`${file}: found shim start without end`);
    // Insertion adds exactly one newline on each side of the inlined block, so
    // removal must consume exactly one on each side. Keeping them symmetric is
    // what makes repeated runs byte-identical.
    let before = shimStart;
    if (before > 0 && source[before - 1] === "\n") before -= 1;
    let after = shimStop + SHIM_END.length;
    if (after < source.length && source[after] === "\n") after += 1;
    source = source.slice(0, before) + source.slice(after);
  }

  const applied = [];
  for (const replacement of SB3_REPLACEMENTS) {
    if (source.includes(replacement.to)) {
      applied.push(replacement.name + " (already)");
      continue;
    }
    const count = source.split(replacement.from).length - 1;
    if (count === 0) {
      // Some bundles only contain one of the two deserializers.
      applied.push(replacement.name + " (absent)");
      continue;
    }
    if (count !== 1) {
      throw new Error(`${file}: ${replacement.name} matched ${count} times`);
    }
    source = source.replace(replacement.from, replacement.to);
    applied.push(replacement.name);
  }

  const sb2 = patchSb2(source);
  source = sb2.source;
  applied.push(...sb2.applied);

  const shim = fs.readFileSync(shimPath, "utf8");
  const extension = fs.readFileSync(extensionPath, "utf8");
  // The Asset Loading extension is inlined too, so packaged projects ship
  // the same blocks the editor shows without a second copy of the source.
  const inlined =
    `\n${SHIM_BEGIN}\n${shim}\n/* ==== asset-loading.js (inlined) ==== */\n` +
    `${extension}\n${SHIM_END}\n`;

  // Insert before the sourcemap comment so tooling still finds it last.
  const mapMatch = source.match(SOURCE_MAP_COMMENT);
  if (mapMatch) {
    source = source.replace(SOURCE_MAP_COMMENT, inlined + mapMatch[0]);
  } else {
    source += inlined;
  }

  fs.writeFileSync(full, source);
  return {
    file,
    applied,
    before: originalLength,
    after: source.length,
  };
}

function main() {
  if (!fs.existsSync(shimPath)) {
    throw new Error(`missing shim: ${shimPath}`);
  }
  const results = bundles.map(patchBundle);
  results.forEach((result) => {
    console.log(
      `patched ${result.file}: ${result.applied.join(", ")} ` +
        `(${result.before} -> ${result.after} bytes)`
    );
  });
}

if (require.main === module) {
  main();
}

module.exports = { main, patchBundle, patchSb2, SB3_REPLACEMENTS };
