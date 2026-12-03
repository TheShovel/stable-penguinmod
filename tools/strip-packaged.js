#!/usr/bin/env node
"use strict";

/**
 * Shrink a packaged PenguinMod project by removing code the project cannot use.
 *
 * A packaged `script.js` is a webpack bundle (scaffolding-min.js) containing the
 * VM, renderer, storage, every built-in extension and every bundled font. Only a
 * fraction of that is reachable for a given project: a project that does not use
 * the 3D, music, hardware or operator-expansion blocks still ships three.js,
 * mathjs, cannon.js and dozens of extensions, plus all fourteen font families
 * three times over (one copy per nested scratch-render / scratch-vm copy).
 *
 * This tool reads the packaged project alongside the bundle and removes:
 *   - built-in extensions the project does not reference,
 *   - libraries that only those extensions pulled in,
 *   - font families the project never uses.
 *
 * It does this without guessing: it only deletes modules that become
 * unreachable from the bundle's entry point once unused extension registrations
 * and unused font families are removed. Every kept module is copied byte for
 * byte. Before writing anything it verifies that no surviving `require` points
 * at a deleted module, so a mistake aborts instead of producing a broken file.
 *
 * Usage:
 *   node tools/strip-packaged.js <packaged-project-dir> [options]
 *
 *   <packaged-project-dir> must contain script.js and assets/project.json
 *   (the layout produced by the PenguinMod packager's zip export).
 *
 * Options:
 *   --out <file|dir>      Where to write the result. A directory receives
 *                         `script.min.js`; a file path is written as given.
 *                         Default: <dir>/script.min.js
 *   --in-place            Overwrite <dir>/script.js (a .orig backup is kept).
 *   --keep-all-fonts      Do not prune any font family.
 *   --keep-all-extensions Do not prune any extension.
 *   --keep-extensions a,b Extra extension ids to keep regardless of usage.
 *   --dry-run             Analyse and report, write nothing.
 *   --no-verify           Skip the headless-browser smoke test (faster).
 *   --no-dedupe-fonts     Keep duplicate copies of font data.
 *   --quiet               Only print the final summary.
 *
 * The headless verification is skipped automatically when Chromium is missing.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

// ---------------------------------------------------------------------------
// Bundle parsing
// ---------------------------------------------------------------------------

const ENTRY_RE = /__webpack_require__\.s\s*=\s*("(?:[^"\\]|\\.)*")/;
const KEY_LINE_RE = /^\/\*\*\*\/ (".*?"):$/gm;
const EXT_MAP_ANCHOR = "const defaultBuiltinExtensions = {";
const FONT_MAP_ANCHOR = "const getFonts = function getFonts() {";

/**
 * Split a packaged script.js into the webpack bootstrap, its generated module
 * map and the trailing shim the lazy-asset patcher appends outside the graph.
 *
 * Returns:
 *   prefix        everything up to and including the `({` that opens the map
 *   modules       ordered [{ key, text }] for every top-level module
 *   suffix        the map's closing `});` plus everything after it
 *   entryKey      the module id the bootstrap starts from
 */
function parseBundle(source) {
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const lineCount = lineStarts.length;

  let openLine = -1;
  let closeLine = -1;
  for (let i = 0; i < lineCount; i++) {
    const end = i + 1 < lineCount ? lineStarts[i + 1] : source.length;
    const line = source.slice(lineStarts[i], end).replace(/\n$/, "");
    if (line === "/******/ ({") {
      openLine = i;
      break;
    }
  }
  if (openLine < 0) throw new Error("could not find the webpack module map (`/******/ ({`)");
  for (let i = lineCount - 1; i > openLine; i--) {
    const end = i + 1 < lineCount ? lineStarts[i + 1] : source.length;
    const line = source.slice(lineStarts[i], end).replace(/\n$/, "");
    if (line === "/******/ });") {
      closeLine = i;
      break;
    }
  }
  if (closeLine < 0) throw new Error("could not find the end of the webpack module map (`/******/ });`)");

  const bodyStart = lineStarts[openLine + 1] !== undefined ? lineStarts[openLine + 1] : lineStarts[openLine];
  const bodyEnd = lineStarts[closeLine];
  const body = source.slice(bodyStart, bodyEnd);

  const matches = [];
  KEY_LINE_RE.lastIndex = 0;
  let m;
  while ((m = KEY_LINE_RE.exec(body))) matches.push({ key: JSON.parse(m[1]), start: m.index });
  if (matches.length === 0) throw new Error("the module map contains no modules");

  const modules = matches.map((entry, i) => ({
    key: entry.key,
    text: body.slice(entry.start, i + 1 < matches.length ? matches[i + 1].start : body.length),
  }));

  const entryMatch = source.match(ENTRY_RE);
  const entryKey = entryMatch ? JSON.parse(entryMatch[1]) : null;
  if (!entryKey) throw new Error("could not find the webpack entry point");

  // Keep everything before the first module key (the `({` line and its blank
  // line) in the prefix, so concatenating the modules reproduces the input
  // byte for byte when nothing is dropped.
  const firstKeyStart = bodyStart + matches[0].start;
  return {
    prefix: source.slice(0, firstKeyStart),
    modules,
    suffix: source.slice(bodyEnd),
    entryKey,
  };
}

function serializeBundle(prefix, modules, suffix) {
  return prefix + modules.map((module) => module.text).join("") + suffix;
}

// ---------------------------------------------------------------------------
// Extension analysis
// ---------------------------------------------------------------------------

const EXT_ENTRY_RE = /^(\s*)([A-Za-z0-9_]+):\s*\(\)\s*=>\s*__webpack_require__\(\s*\/\*![\s\S]*?\*\/\s*"((?:[^"\\]|\\.)*)"\s*\)\s*,?\s*$/;

/**
 * Find the `defaultBuiltinExtensions` block and return every entry with the
 * exact source line that registers it, so unused lines can be removed.
 */
function findExtensionEntries(modules) {
  const module = modules.find((candidate) => candidate.text.includes(EXT_MAP_ANCHOR));
  if (!module) throw new Error("could not find the built-in extension registry");
  const start = module.text.indexOf(EXT_MAP_ANCHOR);
  const end = module.text.indexOf("\n};", start);
  if (end < 0) throw new Error("could not find the end of the built-in extension registry");

  const block = module.text.slice(start, end);
  const entries = [];
  for (const line of block.split("\n")) {
    const match = line.match(EXT_ENTRY_RE);
    if (match) {
      entries.push({
        id: match[2],
        moduleKey: JSON.parse('"' + match[3] + '"'),
        line,
      });
    }
  }
  return { module, start, end, entries };
}

function rewriteExtensionRegistry(extensionInfo, keepIds) {
  const block = extensionInfo.module.text.slice(extensionInfo.start, extensionInfo.end);
  const kept = [];
  const lines = [];
  for (const line of block.split("\n")) {
    const match = line.match(EXT_ENTRY_RE);
    if (match) {
      if (!keepIds.has(match[2])) continue;
      kept.push({ id: match[2], moduleKey: JSON.parse('"' + match[3] + '"'), line });
    }
    lines.push(line);
  }
  const rewritten = lines.join("\n");
  extensionInfo.module.text =
    extensionInfo.module.text.slice(0, extensionInfo.start) +
    rewritten +
    extensionInfo.module.text.slice(extensionInfo.end);
  return kept;
}

/**
 * Extensions that the runtime loads by id from a literal string somewhere in
 * the bundle. Scanning the kept modules after each pruning round keeps this
 * honest even for extensions loaded indirectly.
 */
function findLiteralExtensionLoads(modules, builtinIds) {
  const found = new Set();
  const patterns = [
    /(?:loadExtensionURL|loadExtensionIdSync)\(\s*(["'])([^"']+)\1\s*\)/g,
    /preload\.push\(\s*(["'])([^"']+)\1\s*\)/g,
    /addBuiltinExtension\(\s*(["'])([^"']+)\1/g,
  ];
  for (const module of modules) {
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(module.text))) {
        if (builtinIds.has(match[2])) found.add(match[2]);
      }
    }
  }
  return found;
}

/** Extension ids referenced by the project's own block opcodes. */
function extensionIdsFromBlocks(project) {
  const ids = new Set();
  for (const target of project.targets || []) {
    for (const blockId of Object.keys(target.blocks || {})) {
      const block = target.blocks[blockId];
      if (!block || typeof block.opcode !== "string") continue;
      const prefix = block.opcode.split("_")[0];
      if (prefix) ids.add(prefix);
    }
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Font analysis
// ---------------------------------------------------------------------------

const FONT_ENTRY_RE = /^\s*'([^']+)':\s*__webpack_require__\(\s*\/\*![\s\S]*?\*\/\s*"((?:[^"\\]|\\.)*)"\s*\)\s*,?\s*$/;
const FONT_FAMILY_RE = /font-family\s*[=:]\s*["']?([^"';\n>]+)/gi;

/**
 * The font data is loaded by a getFonts() map that names each family. Each of
 * the three bundled scratch-render-fonts copies has its own map. Return every
 * such module plus a way to drop unused families from it.
 */
function findFontMaps(modules) {
  const maps = [];
  for (const module of modules) {
    if (!module.text.includes(FONT_MAP_ANCHOR)) continue;
    const anchor = module.text.indexOf(FONT_MAP_ANCHOR);
    const mapStart = module.text.indexOf("FONTS = {", anchor);
    if (mapStart < 0) continue;
    const mapEnd = module.text.indexOf("\n  };", mapStart);
    if (mapEnd < 0) continue;
    const block = module.text.slice(mapStart, mapEnd);
    const families = [];
    for (const line of block.split("\n")) {
      const match = line.match(FONT_ENTRY_RE);
      if (match) families.push({ family: match[1], moduleKey: JSON.parse('"' + match[2] + '"'), line });
    }
    if (families.length) maps.push({ module, mapStart, mapEnd, families });
  }
  return maps;
}

function rewriteFontMap(map, keepFamilies) {
  const block = map.module.text.slice(map.mapStart, map.mapEnd);
  const lines = [];
  for (const line of block.split("\n")) {
    const match = line.match(FONT_ENTRY_RE);
    if (match && !keepFamilies.has(match[1])) continue;
    lines.push(line);
  }
  const rewritten = lines.join("\n");
  map.module.text =
    map.module.text.slice(0, map.mapStart) + rewritten + map.module.text.slice(map.mapEnd);
}

/**
 * The bundle carries three copies of scratch-render-fonts (one per nested
 * scratch-render / scratch-vm copy). Their font data is byte-identical, so the
 * duplicate modules are pure waste. Point every copy at a single shared module
 * per identical payload; the duplicates then become unreachable and are
 * removed by the normal dead-code pass. Only data modules whose bodies are
 * identical are merged, so rendering cannot change.
 */
function dedupeFontModules(fontMaps, originalText, keepFamilies) {
  const payloadCache = new Map();
  const payloadOf = (moduleKey) => {
    if (payloadCache.has(moduleKey)) return payloadCache.get(moduleKey);
    const text = originalText.get(moduleKey) || "";
    // base64-loader emits `module.exports = "<base64>"`; arraybuffer-loader emits
    // a call taking the base64 string. Accept either.
    const match =
      text.match(/module\.exports\s*=\s*"([A-Za-z0-9+/=]{20,})"/) ||
      text.match(/\("([A-Za-z0-9+/=]{20,})"\)/);
    const payload = match ? match[1] : null;
    payloadCache.set(moduleKey, payload);
    return payload;
  };

  const canonical = new Map();
  const remap = new Map();
  for (const map of fontMaps) {
    for (const entry of map.families) {
      if (!keepFamilies.has(entry.family)) continue;
      const payload = payloadOf(entry.moduleKey);
      if (!payload) continue;
      if (!canonical.has(payload)) {
        canonical.set(payload, entry.moduleKey);
      } else if (canonical.get(payload) !== entry.moduleKey) {
        remap.set(entry.moduleKey, canonical.get(payload));
      }
    }
  }

  for (const [oldKey, newKey] of remap) {
    const oldLiteral = JSON.stringify(oldKey);
    const newLiteral = JSON.stringify(newKey);
    for (const map of fontMaps) {
      if (map.module.text.includes(oldLiteral)) {
        map.module.text = map.module.text.split(oldLiteral).join(newLiteral);
      }
    }
  }
  return remap.size;
}

/** Read every SVG asset in the packaged project and collect its font families. */
function familiesFromSvgAssets(projectDir) {
  const families = new Set();
  const assetsDir = path.join(projectDir, "assets");
  let names;
  try {
    names = fs.readdirSync(assetsDir);
  } catch (error) {
    return { families, readable: false };
  }
  for (const name of names) {
    if (!/\.svg$/i.test(name)) continue;
    let text;
    try {
      text = fs.readFileSync(path.join(assetsDir, name), "utf8");
    } catch (error) {
      continue;
    }
    FONT_FAMILY_RE.lastIndex = 0;
    let match;
    while ((match = FONT_FAMILY_RE.exec(text))) {
      for (const part of match[1].split(",")) {
        const value = part.trim().replace(/^["']|["']$/g, "");
        if (value) families.add(value);
      }
    }
  }
  return { families, readable: true };
}

/** A font family that a `set font`-style input may resolve to at runtime. */
function familiesFromProject(project, knownFamilies = KNOWN_FAMILIES) {
  const families = new Set();
  let dynamic = false;
  let random = false;
  const blocks = new Map();
  for (const target of project.targets || []) {
    for (const id of Object.keys(target.blocks || {})) blocks.set(id, target.blocks[id]);
  }

  const noteValue = (value) => {
    if (typeof value !== "string") return;
    if (value === "Random" || value.toLowerCase() === "random font") random = true;
    else if (value) families.add(value);
  };

  for (const [, block] of blocks) {
    if (!block) continue;
    for (const fieldName of Object.keys(block.fields || {})) {
      if (!/font/i.test(fieldName)) continue;
      const field = block.fields[fieldName];
      if (Array.isArray(field)) noteValue(field[0]);
      else noteValue(field);
    }
    for (const inputName of Object.keys(block.inputs || {})) {
      if (!/font/i.test(inputName)) continue;
      const input = block.inputs[inputName];
      // [1, "<shadow id>"] is a menu shadow; anything else can be a reporter.
      if (Array.isArray(input) && input[0] === 1 && typeof input[1] === "string") {
        const shadow = blocks.get(input[1]);
        if (shadow && shadow.fields) {
          for (const fieldName of Object.keys(shadow.fields)) {
            if (!/font/i.test(fieldName)) continue;
            const field = shadow.fields[fieldName];
            if (Array.isArray(field)) noteValue(field[0]);
            else noteValue(field);
          }
          continue;
        }
      }
      if (Array.isArray(input) && input[0] === 1 && Array.isArray(input[1])) {
        noteValue(input[1][1]);
        continue;
      }
      dynamic = true;
    }
  }

  // Values can also be stored outside block inputs, e.g. costume font props, or
  // plain text that names a family. Scanning the serialized project catches
  // those; only families the bundle actually ships are considered.
  const raw = JSON.stringify(project);
  for (const family of knownFamilies) {
    if (raw.includes(JSON.stringify(family))) families.add(family);
  }
  if (raw.includes('"Random"') || raw.includes('"random font"')) random = true;

  return { families, dynamic, random };
}

// The families the bundled font maps use. Kept in sync at runtime from the
// actual map keys; this list only aids conservative string scanning.
const KNOWN_FAMILIES = [
  "Sans Serif",
  "Serif",
  "Handwriting",
  "Marker",
  "Curly",
  "Pixel",
  "Scratch",
  "Technological",
  "Bubbly",
  "Bits and Bytes",
  "Playful",
  "Arcade",
  "Archivo",
  "Archivo Black",
];

// ---------------------------------------------------------------------------
// Reachability
// ---------------------------------------------------------------------------

const REQUIRE_PATTERNS = [
  // The normal webpack form with a loader comment.
  /__webpack_require__\(\s*\/\*![\s\S]*?\*\/\s*("(?:[^"\\]|\\.)*")\s*\)/g,
  // Bare string argument (used when a build omits the comment).
  /__webpack_require__\(\s*("(?:[^"\\]|\\.)*")\s*\)/g,
  // Namespace helper: __webpack_require__.t.bind(null, "id", mode)
  /__webpack_require__\.t\.bind\(\s*null\s*,\s*("(?:[^"\\]|\\.)*")/g,
];

function buildEdges(modules) {
  const edges = new Map();
  for (const module of modules) {
    const deps = new Set();
    for (const pattern of REQUIRE_PATTERNS) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(module.text))) {
        try {
          deps.add(JSON.parse(match[1]));
        } catch (error) {
          /* ignore malformed id */
        }
      }
    }
    edges.set(module.key, deps);
  }
  return edges;
}

function reachableModules(modules, edges, entryKey, roots) {
  const known = new Set(modules.map((module) => module.key));
  const seen = new Set();
  const stack = [entryKey, ...roots];
  while (stack.length) {
    const key = stack.pop();
    if (seen.has(key) || !known.has(key)) continue;
    seen.add(key);
    for (const dep of edges.get(key) || []) {
      if (!seen.has(dep) && known.has(dep)) stack.push(dep);
    }
  }
  return seen;
}

// ---------------------------------------------------------------------------
// Main pruning pass
// ---------------------------------------------------------------------------

function stripBundle({ source, project, projectDir, options = {} }) {
  const bundle = parseBundle(source);
  const builtinIds = new Set();
  const extensionInfo = findExtensionEntries(bundle.modules);
  for (const entry of extensionInfo.entries) builtinIds.add(entry.id);

  const fontMaps = findFontMaps(bundle.modules);

  // --- decide which extensions must stay ---------------------------------
  // Extension ids the project lists. Those with a URL are fetched at runtime,
  // so the bundled copy of the same id (if any) is not needed - only ids that
  // resolve to the built-in registry have to stay.
  const urlExtensions = new Set(Object.keys(project.extensionURLs || {}));
  const projectExtensions = new Set(project.extensions || []);
  for (const id of Object.keys(project.extensionURLs || {})) projectExtensions.add(id);
  const blockExtensions = extensionIdsFromBlocks(project);

  let keepIds = new Set();
  if (!options.keepAllExtensions) {
    for (const id of projectExtensions) {
      if (!builtinIds.has(id)) continue;
      if (urlExtensions.has(id)) continue; // loaded from its URL instead
      keepIds.add(id);
    }
    for (const id of blockExtensions) {
      if (builtinIds.has(id) && !urlExtensions.has(id)) keepIds.add(id);
    }
  } else {
    keepIds = new Set(builtinIds);
  }
  for (const id of options.keepExtensions || []) keepIds.add(id);

  // --- decide which font families must stay ------------------------------
  const allFamilies = new Set();
  for (const map of fontMaps) for (const entry of map.families) allFamilies.add(entry.family);

  const svgFamilies = familiesFromSvgAssets(projectDir);
  const projectFonts = familiesFromProject(project, [...allFamilies]);

  let keepFamilies = new Set();
  let fontReason = "";
  const anySvgCostume = (project.targets || []).some((target) =>
    (target.costumes || []).some((costume) => (costume.dataFormat || costume.dataFormat) === "svg")
  );

  if (options.keepAllFonts) {
    keepFamilies = new Set(allFamilies);
    fontReason = "disabled";
  } else if (projectFonts.dynamic || projectFonts.random) {
    keepFamilies = new Set(allFamilies);
    fontReason = projectFonts.random ? "project chooses a random font" : "a font input is set at runtime";
  } else if (!svgFamilies.readable && anySvgCostume) {
    keepFamilies = new Set(allFamilies);
    fontReason = "SVG assets are not readable";
  } else {
    const wanted = new Set();
    for (const family of svgFamilies.families) wanted.add(family);
    for (const family of projectFonts.families) wanted.add(family);
    if (keepIds.has("text")) wanted.add("Handwriting"); // text extension default
    for (const family of allFamilies) if (wanted.has(family)) keepFamilies.add(family);
    if (keepFamilies.size === 0 && allFamilies.size > 0) {
      // Nothing references a font. Keep one default family so the font map is
      // never empty, rather than carrying all of them.
      const fallback = ["Sans Serif", "Scratch"].find((family) => allFamilies.has(family)) || [...allFamilies][0];
      keepFamilies = new Set([fallback]);
      fontReason = "no font references; kept the default family";
    }
  }

  // --- iterate: prune extension map, then follow dynamic loads -----------
  const originalText = new Map(bundle.modules.map((module) => [module.key, module.text]));

  let keptEntryIds = [];
  for (let round = 0; round < 8; round++) {
    // restore then rewrite so each round starts from the original text
    for (const module of bundle.modules) module.text = originalText.get(module.key);
    keptEntryIds = rewriteExtensionRegistry(extensionInfo, keepIds);
    const edges = buildEdges(bundle.modules);
    const reachable = reachableModules(bundle.modules, edges, bundle.entryKey, []);
    const reachableModulesList = bundle.modules.filter((module) => reachable.has(module.key));
    const dynamic = findLiteralExtensionLoads(reachableModulesList, builtinIds);
    let changed = false;
    for (const id of dynamic) {
      if (!keepIds.has(id)) {
        keepIds.add(id);
        changed = true;
      }
    }
    if (!changed) break;
  }

  // --- apply the final rewrites ------------------------------------------
  for (const module of bundle.modules) module.text = originalText.get(module.key);
  keptEntryIds = rewriteExtensionRegistry(extensionInfo, keepIds);
  for (const map of fontMaps) rewriteFontMap(map, keepFamilies);
  let dedupedFontModules = 0;
  if (options.dedupeFonts !== false) {
    dedupedFontModules = dedupeFontModules(fontMaps, originalText, keepFamilies);
  }

  const edges = buildEdges(bundle.modules);
  const reachable = reachableModules(bundle.modules, edges, bundle.entryKey, []);
  const keptModules = bundle.modules.filter((module) => reachable.has(module.key));
  const droppedModuleKeys = bundle.modules
    .filter((module) => !reachable.has(module.key))
    .map((module) => module.key);

  const output = serializeBundle(bundle.prefix, keptModules, bundle.suffix);

  // --- safety checks ------------------------------------------------------
  const keptKeys = new Set(keptModules.map((module) => module.key));
  for (const module of keptModules) {
    for (const dep of edges.get(module.key) || []) {
      if (originalText.has(dep) && !keptKeys.has(dep)) {
        throw new Error(
          `refusing to write: kept module ${module.key} still requires deleted module ${dep}`
        );
      }
    }
  }
  if (!keptKeys.has(bundle.entryKey)) {
    throw new Error("refusing to write: the entry module was removed");
  }
  for (const map of fontMaps) {
    const keptFamilies = map.families.filter((entry) => entry.family && keepFamilies.has(entry.family));
    if (keptFamilies.length === 0 && map.families.length > 0) {
      throw new Error("refusing to write: a font map was emptied");
    }
  }

  return {
    output,
    stats: {
      originalBytes: Buffer.byteLength(source),
      outputBytes: Buffer.byteLength(output),
      modulesBefore: bundle.modules.length,
      modulesAfter: keptModules.length,
      extensionsKept: keptEntryIds.map((entry) => entry.id).sort(),
      extensionsDropped: extensionInfo.entries
        .filter((entry) => !keepIds.has(entry.id))
        .map((entry) => entry.id)
        .sort(),
      fontsKept: [...keepFamilies].sort(),
      fontsDropped: [...allFamilies].filter((family) => !keepFamilies.has(family)).sort(),
      dedupedFontModules,
      fontReason,
      droppedModuleKeys,
    },
  };
}

// ---------------------------------------------------------------------------
// Headless verification
// ---------------------------------------------------------------------------

function findChromium() {
  const candidates = [
    process.env.CHROME_PATH,
    "chromium",
    "chromium-browser",
    "google-chrome",
    "google-chrome-stable",
    "chrome",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate.includes(path.sep)) {
      if (fs.existsSync(candidate)) return candidate;
      continue;
    }
    const result = spawnSyncSafe("which", [candidate]);
    if (result) return result;
  }
  return null;
}

function spawnSyncSafe(command, args) {
  const { spawnSync } = require("child_process");
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status === 0) {
    const out = (result.stdout || "").trim().split("\n")[0];
    if (out) return out;
  }
  return null;
}

const CONTENT_TYPES = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wav": "audio/wav",
  ".otf": "font/otf",
  ".ttf": "font/ttf",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Find the bundle path index.html loads, e.g. "script.js".
 */
function mainScriptPath(directory) {
  const indexPath = path.join(directory, "index.html");
  let html;
  try {
    html = fs.readFileSync(indexPath, "utf8");
  } catch (error) {
    return "script.js";
  }
  const matches = [...html.matchAll(/<script[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)];
  for (const match of matches) {
    const src = match[1];
    if (/^data:/i.test(src) || /^https?:/i.test(src)) continue;
    return src.replace(/^\.?\//, "");
  }
  return "script.js";
}

/**
 * Serve `directory` over HTTP, replacing the main bundle with `scriptOverride`,
 * and open index.html in headless Chromium over the DevTools protocol. Reports
 * whether the VM actually started. Returns `{ ok, detail }`.
 *
 * `scriptOverride` is `{ path, data }` where `path` is relative to the project
 * directory (usually "script.js").
 */
async function verifyInBrowser(directory, { scriptOverride, timeoutMs = 20000 } = {}) {
  const chromium = findChromium();
  if (!chromium) return { ok: null, detail: "chromium not found; skipped" };

  const overridePath = scriptOverride ? "/" + scriptOverride.path.replace(/^\/+/, "") : null;
  const port = 19100 + Math.floor(Math.random() * 400);
  const dbgPort = 19600 + Math.floor(Math.random() * 400);
  const server = http.createServer((req, res) => {
    let requestPath = decodeURIComponent((req.url || "/").split("?")[0]);
    if (requestPath === "/") requestPath = "/index.html";
    if (overridePath && requestPath === overridePath) {
      res.writeHead(200, { "content-type": "application/javascript" });
      res.end(scriptOverride.data);
      return;
    }
    const filePath = path.join(directory, requestPath);
    if (!filePath.startsWith(directory)) {
      res.writeHead(403);
      res.end();
      return;
    }
    fs.readFile(filePath, (error, data) => {
      if (error) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "content-type": CONTENT_TYPES[path.extname(filePath)] || "application/octet-stream" });
      res.end(data);
    });
  });
  await new Promise((resolve) => server.listen(port, resolve));

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "penguin-strip-"));
  const chrome = spawn(
    chromium,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--enable-unsafe-swiftshader",
      "--disable-extensions",
      `--remote-debugging-port=${dbgPort}`,
      `--user-data-dir=${profileDir}`,
      `http://localhost:${port}/index.html`,
    ],
    { stdio: ["ignore", "ignore", "ignore"] }
  );
  chrome.on("error", () => {
    /* handled by the readiness timeout */
  });

  let result;
  try {
    let target = null;
    for (let attempt = 0; attempt < 150 && !target; attempt++) {
      await sleep(100);
      try {
        const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json`)).json();
        target = list.find((item) => item.type === "page" && item.url.includes(`:${port}`));
      } catch (error) {
        /* not ready */
      }
    }
    if (!target) throw new Error("chromium did not expose a page target");

    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = () => reject(new Error("could not attach to the DevTools socket"));
    });
    let nextId = 0;
    const pending = new Map();
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    };
    const send = (method, params) =>
      new Promise((resolve) => {
        const id = ++nextId;
        pending.set(id, resolve);
        socket.send(JSON.stringify({ id, method, params }));
      });

    await send("Runtime.enable", {});
    const expression = `JSON.stringify((() => {
      const out = {};
      out.hasScaffolding = !!window.scaffolding;
      out.hasVM = !!window.vm;
      try {
        const runtime = window.vm && window.vm.runtime;
        out.targets = runtime ? runtime.targets.length : -1;
        out.sprites = runtime ? runtime.targets.filter(t => !t.isStage).map(t => t.getName()) : [];
        out.threads = runtime ? runtime.threads.length : -1;
        out.blocks = runtime && runtime.targets ? runtime.targets.reduce((a, t) => a + Object.keys(t.blocks._blocks || {}).length, 0) : -1;
        out.loadedExtensions = runtime && runtime._blockInfo ? runtime._blockInfo.map(b => b.id) : [];
        out.fontFamilies = runtime && runtime.fontManager ? runtime.fontManager.getFonts().map(f => f.name) : [];
      } catch (e) { out.runtimeError = String(e); }
      const errorScreen = document.getElementById('error');
      out.errorScreen = errorScreen ? !errorScreen.hidden : null;
      const errorMessage = document.getElementById('error-message');
      out.errorMessage = errorMessage ? errorMessage.textContent.slice(0, 400) : null;
      const canvas = document.querySelector('canvas');
      out.canvas = canvas ? canvas.width + 'x' + canvas.height : null;
      return out;
    })())`;

    // Poll until the project is deserialized and running, then inspect.
    const deadline = Date.now() + timeoutMs;
    let lastRead = null;
    while (Date.now() < deadline) {
      const reply = await send("Runtime.evaluate", { expression, returnByValue: true });
      const value = reply && reply.result && reply.result.result && reply.result.result.value;
      if (value) {
        lastRead = JSON.parse(value);
        if (lastRead.errorScreen === true) break;
        const started = lastRead.hasVM && lastRead.errorScreen === false &&
          Array.isArray(lastRead.loadedExtensions) && lastRead.targets > 0;
        if (started) break;
      }
      await sleep(200);
    }
    result = lastRead || { error: "could not read runtime state" };
    socket.close();
  } finally {
    try {
      chrome.kill("SIGKILL");
    } catch (error) {
      /* ignore */
    }
    server.close();
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch (error) {
      /* ignore */
    }
  }

  const ok =
    result.hasVM === true &&
    result.errorScreen === false &&
    typeof result.targets === "number" &&
    result.targets > 0 &&
    Array.isArray(result.loadedExtensions);
  return { ok, detail: result };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {
    projectDir: null,
    out: null,
    inPlace: false,
    keepAllFonts: false,
    keepAllExtensions: false,
    keepExtensions: [],
    dryRun: false,
    verify: true,
    dedupeFonts: true,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--out":
        options.out = argv[++i];
        break;
      case "--in-place":
        options.inPlace = true;
        break;
      case "--keep-all-fonts":
        options.keepAllFonts = true;
        break;
      case "--keep-all-extensions":
        options.keepAllExtensions = true;
        break;
      case "--keep-extensions":
        options.keepExtensions = (argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--no-verify":
        options.verify = false;
        break;
      case "--no-dedupe-fonts":
        options.dedupeFonts = false;
        break;
      case "--quiet":
        options.quiet = true;
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
        if (!options.projectDir) options.projectDir = arg;
        else throw new Error(`unexpected argument: ${arg}`);
    }
  }
  return options;
}

function humanBytes(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(2) + " MB";
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.projectDir) {
    console.log(
      [
        "Usage: node tools/strip-packaged.js <packaged-project-dir> [options]",
        "",
        "  --out <file|dir>       Output path (default: <dir>/script.min.js)",
        "  --in-place             Overwrite script.js, keeping script.js.orig",
        "  --keep-all-fonts       Keep every font family",
        "  --keep-all-extensions  Keep every built-in extension",
        "  --keep-extensions a,b  Always keep these extension ids",
        "  --dry-run              Analyse only",
        "  --no-verify            Skip the headless browser check",
        "  --no-dedupe-fonts      Keep duplicate font data",
        "  --quiet                Summary only",
      ].join("\n")
    );
    process.exit(options.help ? 0 : 1);
  }

  const projectDir = path.resolve(options.projectDir);
  const scriptPath = path.join(projectDir, "script.js");
  const projectPath = path.join(projectDir, "assets", "project.json");
  if (!fs.existsSync(scriptPath)) throw new Error(`missing ${scriptPath}`);
  if (!fs.existsSync(projectPath)) throw new Error(`missing ${projectPath}`);

  const source = fs.readFileSync(scriptPath, "utf8");
  const project = JSON.parse(fs.readFileSync(projectPath, "utf8"));

  const { output, stats } = stripBundle({ source, project, projectDir, options });

  if (!options.quiet) {
    console.log("Extensions kept:   " + (stats.extensionsKept.join(", ") || "(none)"));
    console.log("Extensions dropped:" + (stats.extensionsDropped.length ? " " + stats.extensionsDropped.join(", ") : " (none)"));
    console.log("Fonts kept:        " + (stats.fontsKept.join(", ") || "(none)"));
    console.log("Fonts dropped:     " + (stats.fontsDropped.join(", ") || "(none)") + (stats.fontReason ? ` [${stats.fontReason}]` : ""));
    console.log("Modules:           " + stats.modulesBefore + " -> " + stats.modulesAfter);
    if (stats.dedupedFontModules) {
      console.log("Font data merged:  " + stats.dedupedFontModules + " duplicate module(s)");
    }
  }
  console.log(
    `Size: ${humanBytes(stats.originalBytes)} -> ${humanBytes(stats.outputBytes)} ` +
      `(-${humanBytes(stats.originalBytes - stats.outputBytes)}, ` +
      `${(100 * (1 - stats.outputBytes / stats.originalBytes)).toFixed(1)}%)`
  );

  if (options.dryRun) {
    console.log("Dry run: nothing written.");
    return;
  }

  // Work out the destination.
  let destination;
  if (options.inPlace) {
    const backup = scriptPath + ".orig";
    if (!fs.existsSync(backup)) fs.copyFileSync(scriptPath, backup);
    destination = scriptPath;
  } else if (options.out) {
    const resolved = path.resolve(options.out);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      destination = path.join(resolved, "script.min.js");
    } else if (!path.extname(resolved)) {
      destination = path.join(resolved, "script.min.js");
      fs.mkdirSync(resolved, { recursive: true });
    } else {
      destination = resolved;
    }
  } else {
    destination = path.join(projectDir, "script.min.js");
  }

  // Verify before writing: serve the real project directory but hand the browser
  // the stripped bundle in place of the original, so no 60 MB copy is needed.
  if (options.verify) {
    console.log("Verifying in headless Chromium...");
    const script = mainScriptPath(projectDir);
    const verification = await verifyInBrowser(projectDir, {
      scriptOverride: { path: script, data: output },
    });
    if (verification.ok === null) {
      console.log("  skipped: " + verification.detail);
    } else if (verification.ok) {
      const detail = verification.detail;
      const fonts = Array.isArray(detail.fontFamilies) && detail.fontFamilies.length
        ? `, fonts [${detail.fontFamilies.join(", ")}]`
        : "";
      console.log(
        `  ok: ${detail.targets} targets, ${detail.blocks} blocks, ` +
          `${detail.loadedExtensions.length} extensions${fonts}`
      );
    } else {
      console.error("  FAILED, not writing: " + JSON.stringify(verification.detail));
      process.exitCode = 1;
      return;
    }
  }

  fs.writeFileSync(destination, output);
  console.log("Wrote " + destination);
}

module.exports = {
  parseBundle,
  serializeBundle,
  stripBundle,
  findExtensionEntries,
  findFontMaps,
  verifyInBrowser,
  extensionIdsFromBlocks,
  familiesFromProject,
  familiesFromSvgAssets,
  buildEdges,
  reachableModules,
};

if (require.main === module) {
  main().catch((error) => {
    console.error("error: " + (error && error.message ? error.message : error));
    process.exit(1);
  });
}
