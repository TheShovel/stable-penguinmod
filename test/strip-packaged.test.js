"use strict";

/**
 * Tests for tools/strip-packaged.js.
 *
 * The unit tests build a tiny faithful webpack bundle so they run anywhere.
 * The integration tests use the packaged project in packertest/ when it is
 * present, and are skipped otherwise (that directory is a local fixture).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const strip = require("../tools/strip-packaged.js");

const root = path.resolve(__dirname, "..");
const packertest = path.join(root, "packertest");
const hasPackertest = fs.existsSync(path.join(packertest, "script.js")) && fs.existsSync(path.join(packertest, "assets", "project.json"));

// ---------------------------------------------------------------------------
// A tiny webpack-style bundle
// ---------------------------------------------------------------------------

function moduleSource(key, body) {
  return (
    `/***/ ${JSON.stringify(key)}:\n` +
    "/*! test module */\n" +
    "/***/ (function(module, exports, __webpack_require__) {\n" +
    body +
    "\n/***/ }),\n\n"
  );
}

function buildBundle({ entryKey, modules }) {
  let out = "/*! synthetic bundle */\n";
  out += "/******/ (function(modules) {\n";
  out += "/******/ \tfunction __webpack_require__(id) { return modules[id].call(modules[id].exports, modules[id], modules[id].exports, __webpack_require__); }\n";
  out += `/******/ \treturn __webpack_require__(__webpack_require__.s = ${JSON.stringify(entryKey)});\n`;
  out += "/******/ })\n";
  out += "/******/ ({\n\n";
  for (const entry of modules) out += moduleSource(entry.key, entry.body);
  out += "\n/******/ });\n";
  return out;
}

const EXTENSION_MANAGER_KEY = "./src/vm/extension-manager.js";

const extensionManagerBody = `const defaultBuiltinExtensions = {
  // a used extension
  usedExt: () => __webpack_require__(/*! ../extensions/used */ "./src/ext/used.js"),
  // an unused extension
  unusedExt: () => __webpack_require__(/*! ../extensions/unused */ "./src/ext/unused.js"),
  lateExt: () => __webpack_require__(/*! ../extensions/late */ "./src/ext/late.js")
};
module.exports = { defaultBuiltinExtensions };`;

const FONT_MAP_KEY = "./src/fonts/index.js";
const fontMapBody = `let FONTS;
const getFonts = function getFonts() {
  if (FONTS) return FONTS;
  FONTS = {
    'Sans Serif': __webpack_require__(/*! base64-loader!./Noto.ttf */ "./src/fonts/Noto.ttf"),
    'Pixel': __webpack_require__(/*! base64-loader!./Pixel.ttf */ "./src/fonts/Pixel.ttf"),
    'Serif': __webpack_require__(/*! base64-loader!./Serif.ttf */ "./src/fonts/Serif.ttf")
  };
  return FONTS;
};
module.exports = getFonts;`;

function fontFileBody(payload) {
  return `module.exports = __webpack_require__(/*! ./to-array-buffer */ "./src/fonts/to-array-buffer.js")(${JSON.stringify(payload)});`;
}

function baseModules() {
  return [
    {
      key: "./src/entry.js",
      body: [
        `const manager = __webpack_require__(/*! ./vm/extension-manager */ ${JSON.stringify(EXTENSION_MANAGER_KEY)});`,
        `const fonts = __webpack_require__(/*! ./fonts/index */ ${JSON.stringify(FONT_MAP_KEY)});`,
        "module.exports = { manager, fonts };",
      ].join("\n"),
    },
    { key: EXTENSION_MANAGER_KEY, body: extensionManagerBody },
    { key: FONT_MAP_KEY, body: fontMapBody },
    { key: "./src/ext/used.js", body: `module.exports = { id: 'usedExt' };` },
    {
      key: "./src/ext/unused.js",
      body: [
        `const heavy = __webpack_require__(/*! ./heavy-lib */ "./src/lib/heavy.js");`,
        "module.exports = heavy;",
      ].join("\n"),
    },
    {
      key: "./src/ext/late.js",
      body: [
        `module.exports = { id: 'lateExt', run: function (vm) { vm.extensionManager.loadExtensionURL('lateExt'); } };`,
      ].join("\n"),
    },
    {
      key: "./src/lib/heavy.js",
      body: `// ${"x".repeat(4000)}\nmodule.exports = 'heavy library code';`,
    },
    { key: "./src/fonts/to-array-buffer.js", body: `module.exports = (b) => b;` },
    { key: "./src/fonts/Noto.ttf", body: fontFileBody("NOTO" + "A".repeat(500)) },
    { key: "./src/fonts/Pixel.ttf", body: fontFileBody("PIXEL" + "B".repeat(500)) },
    { key: "./src/fonts/Serif.ttf", body: fontFileBody("SERIF" + "C".repeat(500)) },
  ];
}

function makeProjectDir({ svg, extraAssets = {}, project = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strip-test-"));
  const assets = path.join(dir, "assets");
  fs.mkdirSync(assets, { recursive: true });
  const projectJson = {
    targets: [
      {
        isStage: true,
        blocks: {},
        costumes: svg ? [{ name: "backdrop", dataFormat: "svg", md5ext: "abc.svg" }] : [],
      },
    ],
    extensions: [],
    extensionURLs: {},
    ...project,
  };
  fs.writeFileSync(path.join(assets, "project.json"), JSON.stringify(projectJson));
  if (svg) fs.writeFileSync(path.join(assets, "abc.svg"), svg);
  for (const [name, data] of Object.entries(extraAssets)) fs.writeFileSync(path.join(assets, name), data);
  return dir;
}

function stripSynthetic({ project, projectDir, options = {} }) {
  const source = buildBundle({ entryKey: "./src/entry.js", modules: baseModules() });
  return strip.stripBundle({ source, project, projectDir, options });
}

function parsedModuleKeys(output) {
  return new Set(strip.parseBundle(output).modules.map((module) => module.key));
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

test("parse + serialize reproduces the bundle byte for byte", () => {
  const source = buildBundle({ entryKey: "./src/entry.js", modules: baseModules() });
  const bundle = strip.parseBundle(source);
  assert.equal(bundle.entryKey, "./src/entry.js");
  assert.equal(strip.serializeBundle(bundle.prefix, bundle.modules, bundle.suffix), source);
});

test("the entry module is discovered", () => {
  const source = buildBundle({ entryKey: "./src/entry.js", modules: baseModules() });
  assert.equal(strip.parseBundle(source).entryKey, "./src/entry.js");
});

// ---------------------------------------------------------------------------
// Extension pruning
// ---------------------------------------------------------------------------

test("drops unused extensions and their libraries, keeps used ones", () => {
  const dir = makeProjectDir({ svg: '<svg><text font-family="Pixel">hi</text></svg>' });
  const project = {
    targets: [{ isStage: true, blocks: {}, costumes: [{ dataFormat: "svg", md5ext: "abc.svg" }] }],
    extensions: ["usedExt"],
  };
  const { output, stats } = stripSynthetic({ project, projectDir: dir });

  assert.deepEqual(stats.extensionsKept, ["usedExt"]);
  assert.ok(stats.extensionsDropped.includes("unusedExt"));
  assert.ok(!parsedModuleKeys(output).has("./src/ext/unused.js"), "unused extension removed");
  assert.ok(!parsedModuleKeys(output).has("./src/lib/heavy.js"), "unused extension's library removed");
  assert.ok(parsedModuleKeys(output).has("./src/ext/used.js"), "used extension kept");
  assert.ok(output.length < buildBundle({ entryKey: "./src/entry.js", modules: baseModules() }).length);
});

test("keeps extensions loaded dynamically by kept code", () => {
  const dir = makeProjectDir({ svg: '<svg><text font-family="Pixel">hi</text></svg>' });
  const project = {
    targets: [{ isStage: true, blocks: {}, costumes: [{ dataFormat: "svg", md5ext: "abc.svg" }] }],
    extensions: ["lateExt"],
  };
  const { output, stats } = stripSynthetic({ project, projectDir: dir });
  assert.ok(stats.extensionsKept.includes("lateExt"));
  assert.ok(parsedModuleKeys(output).has("./src/ext/late.js"));
});

test("keep-all-extensions disables extension pruning", () => {
  const dir = makeProjectDir({ svg: '<svg><text font-family="Pixel">hi</text></svg>' });
  const project = { targets: [], extensions: [] };
  const { stats } = stripSynthetic({ project, projectDir: dir, options: { keepAllExtensions: true } });
  assert.equal(stats.extensionsDropped.length, 0);
  assert.ok(stats.extensionsKept.includes("unusedExt"));
});

test("keepExtensions forces an extension to stay", () => {
  const dir = makeProjectDir({ svg: '<svg><text font-family="Pixel">hi</text></svg>' });
  const project = { targets: [], extensions: [] };
  const { stats } = stripSynthetic({ project, projectDir: dir, options: { keepExtensions: ["unusedExt"] } });
  assert.ok(stats.extensionsKept.includes("unusedExt"));
});

// ---------------------------------------------------------------------------
// Font pruning
// ---------------------------------------------------------------------------

test("keeps only font families referenced by SVG costumes", () => {
  const dir = makeProjectDir({ svg: '<svg><text font-family="Pixel">hi</text></svg>' });
  const project = {
    targets: [{ isStage: true, blocks: {}, costumes: [{ dataFormat: "svg", md5ext: "abc.svg" }] }],
    extensions: ["usedExt"],
  };
  const { output, stats } = stripSynthetic({ project, projectDir: dir });
  assert.deepEqual(stats.fontsKept, ["Pixel"]);
  assert.ok(stats.fontsDropped.includes("Serif"));
  const keys = parsedModuleKeys(output);
  assert.ok(keys.has("./src/fonts/Pixel.ttf"));
  assert.ok(!keys.has("./src/fonts/Serif.ttf"));
  assert.ok(!keys.has("./src/fonts/Noto.ttf"));
});

test("keeps a font family named in a text block", () => {
  const dir = makeProjectDir({ svg: null });
  const project = {
    targets: [
      {
        isStage: false,
        blocks: {
          a: { opcode: "text_setFont", inputs: { FONT: [1, "m"] }, fields: {} },
          m: { opcode: "text_menu_FONT", inputs: {}, fields: { FONT: ["Sans Serif", "id"] }, shadow: true },
        },
      },
    ],
    extensions: [],
  };
  const { stats } = stripSynthetic({ project, projectDir: dir });
  assert.ok(stats.fontsKept.includes("Sans Serif"));
  assert.ok(stats.fontsDropped.includes("Pixel"));
});

test("keeps every font when a font input is a runtime reporter", () => {
  const dir = makeProjectDir({ svg: null });
  const project = {
    targets: [
      {
        isStage: false,
        blocks: { a: { opcode: "text_setFont", inputs: { FONT: [3, [12, "family", "varid"], [10, "Pixel"]] }, fields: {} } },
      },
    ],
    extensions: [],
  };
  const { stats } = stripSynthetic({ project, projectDir: dir });
  assert.deepEqual(stats.fontsKept.sort(), ["Pixel", "Sans Serif", "Serif"]);
});

test("keeps every font when the project uses a random font", () => {
  const dir = makeProjectDir({ svg: null });
  const project = {
    targets: [
      {
        isStage: false,
        blocks: { m: { opcode: "text_menu_FONT", inputs: {}, fields: { FONT: ["Random", "id"] }, shadow: true } },
      },
    ],
    extensions: [],
  };
  const { stats } = stripSynthetic({ project, projectDir: dir });
  assert.equal(stats.fontsDropped.length, 0);
});

test("keeps every font when SVG assets cannot be read", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strip-test-noassets-"));
  // No assets dir at all.
  const project = {
    targets: [{ isStage: true, blocks: {}, costumes: [{ dataFormat: "svg", md5ext: "abc.svg" }] }],
    extensions: [],
  };
  const { stats } = stripSynthetic({ project, projectDir: dir });
  assert.equal(stats.fontsDropped.length, 0);
});

test("keep-all-fonts disables font pruning", () => {
  const dir = makeProjectDir({ svg: '<svg><text font-family="Pixel">hi</text></svg>' });
  const project = { targets: [], extensions: [] };
  const { stats } = stripSynthetic({ project, projectDir: dir, options: { keepAllFonts: true } });
  assert.equal(stats.fontsDropped.length, 0);
});

function fontMapSource(dir) {
  return `let FONTS;
const getFonts = function getFonts() {
  if (FONTS) return FONTS;
  FONTS = {
    'Pixel': __webpack_require__(/*! base64-loader!./P.ttf */ "${dir}/P.ttf")
  };
  return FONTS;
};
module.exports = getFonts;`;
}

function buildDedupeBundle(payloadA, payloadB) {
  return buildBundle({
    entryKey: "./src/entry.js",
    modules: [
      {
        key: "./src/entry.js",
        body: [
          `__webpack_require__(/*! ./vm/extension-manager */ ${JSON.stringify(EXTENSION_MANAGER_KEY)});`,
          `__webpack_require__(/*! ./a */ "./src/a/index.js");`,
          `__webpack_require__(/*! ./b */ "./src/b/index.js");`,
        ].join("\n"),
      },
      { key: EXTENSION_MANAGER_KEY, body: extensionManagerBody },
      { key: "./src/a/index.js", body: fontMapSource("./src/a") },
      { key: "./src/b/index.js", body: fontMapSource("./src/b") },
      { key: "./src/a/P.ttf", body: `module.exports = ${JSON.stringify(payloadA)};` },
      { key: "./src/b/P.ttf", body: `module.exports = ${JSON.stringify(payloadB)};` },
    ],
  });
}

const dedupeProject = () => ({
  targets: [{ isStage: true, costumes: [{ dataFormat: "svg", md5ext: "abc.svg" }], blocks: {} }],
  extensions: [],
});

test("dedupes byte-identical font modules across copies", () => {
  const payload = "PIXEL" + "A".repeat(600);
  const source = buildDedupeBundle(payload, payload);
  const dir = makeProjectDir({ svg: '<svg><text font-family="Pixel">hi</text></svg>' });
  const { output, stats } = strip.stripBundle({ source, project: dedupeProject(), projectDir: dir });
  assert.equal(stats.dedupedFontModules, 1);
  assert.ok(!parsedModuleKeys(output).has("./src/b/P.ttf"), "duplicate font data removed");
  assert.ok(parsedModuleKeys(output).has("./src/a/P.ttf"));
});

test("dedupe leaves different payloads alone", () => {
  const source = buildDedupeBundle("PIXEL" + "A".repeat(600), "PIXEL" + "B".repeat(600));
  const dir = makeProjectDir({ svg: '<svg><text font-family="Pixel">hi</text></svg>' });
  const { output, stats } = strip.stripBundle({ source, project: dedupeProject(), projectDir: dir });
  assert.equal(stats.dedupedFontModules, 0);
  assert.ok(parsedModuleKeys(output).has("./src/a/P.ttf"));
  assert.ok(parsedModuleKeys(output).has("./src/b/P.ttf"));
});

// ---------------------------------------------------------------------------
// Safety
// ---------------------------------------------------------------------------

test("output parses as JavaScript and keeps its entry point", () => {
  const dir = makeProjectDir({ svg: '<svg><text font-family="Pixel">hi</text></svg>' });
  const project = { targets: [], extensions: [] };
  const { output } = stripSynthetic({ project, projectDir: dir });
  assert.doesNotThrow(() => new vm.Script(output));
  assert.ok(parsedModuleKeys(output).has("./src/entry.js"));
});

test("no surviving require points at a removed module", () => {
  const dir = makeProjectDir({ svg: '<svg><text font-family="Pixel">hi</text></svg>' });
  const project = { targets: [], extensions: [] };
  const { output } = stripSynthetic({ project, projectDir: dir });
  const bundle = strip.parseBundle(output);
  const keys = new Set(bundle.modules.map((module) => module.key));
  const edges = strip.buildEdges(bundle.modules);
  for (const module of bundle.modules) {
    for (const dep of edges.get(module.key)) {
      if (dep.startsWith("./src/")) {
        assert.ok(keys.has(dep), `${module.key} still requires removed ${dep}`);
      }
    }
  }
});

test("stripping the result again is a no-op", () => {
  const dir = makeProjectDir({ svg: '<svg><text font-family="Pixel">hi</text></svg>' });
  const project = { targets: [], extensions: [] };
  const first = stripSynthetic({ project, projectDir: dir });
  const second = strip.stripBundle({ source: first.output, project, projectDir: dir });
  assert.equal(second.stats.outputBytes, first.stats.outputBytes);
});

// ---------------------------------------------------------------------------
// Integration against the real packaged project
// ---------------------------------------------------------------------------

test("real packaged project: byte-exact parse round-trip", { skip: !hasPackertest && "packertest/ not present" }, () => {
  const source = fs.readFileSync(path.join(packertest, "script.js"), "utf8");
  const bundle = strip.parseBundle(source);
  assert.equal(strip.serializeBundle(bundle.prefix, bundle.modules, bundle.suffix), source);
  assert.equal(bundle.entryKey, "./src/scaffolding/export.js");
});

test("real packaged project: strips unused extensions, libraries and fonts", { skip: !hasPackertest && "packertest/ not present" }, () => {
  const source = fs.readFileSync(path.join(packertest, "script.js"), "utf8");
  const project = JSON.parse(fs.readFileSync(path.join(packertest, "assets", "project.json"), "utf8"));
  const { output, stats } = strip.stripBundle({ source, project, projectDir: packertest });

  assert.ok(stats.outputBytes < stats.originalBytes * 0.6, "expected at least a 40% reduction");
  assert.ok(stats.extensionsKept.includes("pen"));
  assert.ok(stats.extensionsKept.includes("text"));
  assert.ok(stats.extensionsDropped.includes("jg3d"));
  assert.ok(stats.extensionsDropped.includes("fr3d"));
  assert.ok(stats.extensionsDropped.includes("music"));
  assert.ok(!parsedModuleKeys(output).has("./node_modules/scratch-vm/node_modules/three/build/three.module.js"), "three.js removed");
  assert.ok(!parsedModuleKeys(output).has("./node_modules/scratch-vm/src/extensions/pm_operatorsExpansion/mathjs.js"), "mathjs removed");
  assert.ok(stats.fontsKept.includes("Pixel"));
  assert.ok(stats.fontsDropped.includes("Playful"));
  assert.doesNotThrow(() => new vm.Script(output));
});

test("real packaged project: every kept module resolves", { skip: !hasPackertest && "packertest/ not present" }, () => {
  const source = fs.readFileSync(path.join(packertest, "script.js"), "utf8");
  const project = JSON.parse(fs.readFileSync(path.join(packertest, "assets", "project.json"), "utf8"));
  const { output } = strip.stripBundle({ source, project, projectDir: packertest });
  const bundle = strip.parseBundle(output);
  const keys = new Set(bundle.modules.map((module) => module.key));
  const edges = strip.buildEdges(bundle.modules);
  assert.ok(keys.has("./src/scaffolding/export.js"));
  for (const module of bundle.modules) {
    for (const dep of edges.get(module.key)) {
      assert.ok(keys.has(dep), `${module.key} still requires removed ${dep}`);
    }
  }
});

test("real packaged project: running it twice is stable", { skip: !hasPackertest && "packertest/ not present" }, () => {
  const source = fs.readFileSync(path.join(packertest, "script.js"), "utf8");
  const project = JSON.parse(fs.readFileSync(path.join(packertest, "assets", "project.json"), "utf8"));
  const first = strip.stripBundle({ source, project, projectDir: packertest });
  const second = strip.stripBundle({ source: first.output, project, projectDir: packertest });
  assert.equal(second.stats.outputBytes, first.stats.outputBytes);
});
