"use strict";

/**
 * Tests for tools/patch-context-menu.js.
 *
 * The "colored context menus" addon reads a block's SVG fill to colour Blockly's
 * right-click menu. `removeAlpha` is `hex.substring(0, 7)`, which assumes a hex
 * colour. A block path can legitimately have `fill="none"` with the colour in
 * `stroke` (an outline drawn by a theme or by CSS), and then the variable became
 * the string "none", `background-color: none` was dropped as invalid, and the
 * menu rendered transparent.
 *
 * The repo's own outline theme has since been removed, but the addon still
 * assumes a hex fill, so the defensive resolver stays.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const patch = require("../tools/patch-context-menu.js");

const addonFile = patch.ADDON_FILE;

/** Pull the patched colour resolver out of the built addon. */
function loadResolver() {
  const source = fs.readFileSync(addonFile, "utf8");
  const start = source.indexOf("const asColor = value => {");
  assert.notEqual(start, -1, "the patched resolver should exist");
  // The function ends at the first "};" after its opening brace.
  const end = source.indexOf("};", source.indexOf("return null;", start)) + 2;
  const body = source.slice(start, end);
  // eslint-disable-next-line no-new-func
  return new Function(`${body}\nreturn asColor;`)();
}

test("the addon no longer truncates a non-hex fill", () => {
  const source = fs.readFileSync(addonFile, "utf8");
  assert.ok(
    source.includes("const asColor = value =>"),
    "the addon should use the defensive colour resolver"
  );
  assert.ok(
    !/removeAlpha"\]\)\(background\.getAttribute\("fill"\)\)/.test(source),
    "it should no longer blindly removeAlpha the fill"
  );
  assert.ok(
    source.includes('if (fill) {'),
    "it should only set the variable when a real colour was found"
  );
});

test("a real hex fill is still used directly", () => {
  const asColor = loadResolver();
  assert.equal(asColor("#4C97FF"), "#4C97FF");
  assert.equal(asColor("#4c97ff"), "#4c97ff");
});

test("an 8-digit hex keeps its colour and drops the alpha", () => {
  const asColor = loadResolver();
  assert.equal(asColor("#4C97FF80"), "#4C97FF");
});

test("fill=none is rejected so the caller falls back", () => {
  const asColor = loadResolver();
  assert.equal(asColor("none"), null, "'none' is not a colour");
  assert.equal(asColor("NONE"), null);
  assert.equal(asColor(""), null);
  assert.equal(asColor(null), null);
  assert.equal(asColor(undefined), null);
});

test("rgb/hsl values are passed through unchanged", () => {
  const asColor = loadResolver();
  assert.equal(asColor("rgb(153, 102, 255)"), "rgb(153, 102, 255)");
  assert.equal(asColor("rgba(153, 102, 255, 0.5)"), "rgba(153, 102, 255, 0.5)");
  assert.equal(asColor("hsl(215, 100%, 65%)"), "hsl(215, 100%, 65%)");
});

test("named colours are accepted but 'none' is not", () => {
  const asColor = loadResolver();
  assert.equal(asColor("purple"), "purple", "named colours are valid CSS");
  assert.equal(asColor("none"), null, "except the reject keyword");
});

test("the outlined-block case resolves to the stroke colour", () => {
  const asColor = loadResolver();
  // What an outline-styled block actually emits.
  const fillAttr = "none";
  const strokeAttr = "#9966FF";
  const resolved = asColor(fillAttr) || asColor(strokeAttr);
  assert.equal(resolved, "#9966FF", "the stroke colour should be used");
});

test("nothing usable leaves the variable unset rather than invalid", () => {
  const asColor = loadResolver();
  const resolved = asColor("none") || asColor("") || asColor("none");
  assert.equal(resolved, null);
  // The addon guards with `if (fill)`, so the stylesheet keeps its normal
  // background instead of applying an invalid declaration.
  const source = fs.readFileSync(addonFile, "utf8");
  assert.match(source, /if \(fill\) \{\s*widgetDiv\.style\.setProperty\("--sa-contextmenu-bg", fill\);/);
});

test("the context menu patch is idempotent", () => {
  const before = fs.readFileSync(addonFile, "utf8");
  const result = patch.patchFile(addonFile);
  assert.deepEqual(result.applied, [], "a second run should do nothing");
  assert.equal(fs.readFileSync(addonFile, "utf8"), before, "file must not change");
});

test("the patched addon is valid JavaScript", () => {
  const source = fs.readFileSync(addonFile, "utf8");
  // A syntax error here would break the whole addon chunk.
  new Function(source);
});

test("the addon only adds the coloured class when it has a colour", () => {
  const source = fs.readFileSync(addonFile, "utf8");
  // The class must not be applied unconditionally before the guard, or an
  // invalid variable would still blank the menu via !important.
  assert.match(
    source,
    /if \(fill\) \{[\s\S]*?--sa-contextmenu-bg[\s\S]*?\}/,
    "the background override should be guarded"
  );
});
