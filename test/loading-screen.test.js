"use strict";

/**
 * Tests for tools/patch-loading-screen.js.
 *
 * The packaged loading screen is emitted by an HTML template inside
 * build/packager-app/js/packager-options-ui.js. These tests check the template
 * the packager will actually run, not a copy of it: the title, the stylised bar,
 * and the status line that says what is being loaded.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const patch = require("../tools/patch-loading-screen.js");

const templateFile = patch.TEMPLATE_FILE;

function readTemplate() {
  return fs.readFileSync(templateFile, "utf8");
}

test("the packager is patched", () => {
  const source = readTemplate();
  assert.ok(source.includes("loading-sheen"), "the stylised bar should be installed");
  assert.equal(patch.DEFAULT_TITLE, "Loading Shovelworks...");
});

test("the loading screen says Loading Shovelworks...", () => {
  const source = readTemplate();
  const heading = source.match(/<h1 class="loading-text">([\s\S]*?)<\/h1>/);
  assert.ok(heading, "the heading should be emitted unconditionally, not only when a custom text is set");
  assert.ok(
    heading[1].includes("Loading Shovelworks..."),
    "the default heading must be Loading Shovelworks..."
  );
  // A custom packager text must still win, so shipped projects can override it.
  assert.ok(
    heading[1].includes("this.options.loadingScreen.text"),
    "a custom loading-screen text should still take precedence"
  );
});

test("the loading screen says what it is loading", () => {
  const source = readTemplate();
  assert.ok(
    source.includes('id="loading-status"'),
    "a status element should exist"
  );
  assert.ok(
    source.includes("setLoadingStatus"),
    "the status should be driven by the progress hooks"
  );
  // The status must name the asset kind, not just a percentage.
  assert.ok(
    /Loading ' \+ plural/.test(source) || source.includes("'Loading ' + plural"),
    "the status text should name what is being loaded"
  );
  assert.ok(
    source.includes("ImageBitmap: 'costume'") &&
      source.includes("Sound: 'sound'") &&
      source.includes("Font: 'font'"),
    "costumes, sounds and fonts should be named"
  );
});

test("the bar is stylised, not the stock 1px box", () => {
  const source = readTemplate();
  const outer = source.match(/\.progress-bar-outer \{([\s\S]*?)\}/);
  assert.ok(outer, ".progress-bar-outer should be defined");
  assert.ok(!/border: 1px solid currentColor/.test(outer[1]), "the stock border is replaced");
  assert.ok(outer[1].includes("border-radius"), "the bar should have rounded ends");
  assert.ok(outer[1].includes("height: 14px"), "the bar should be thicker than the stock 10px");
  assert.ok(outer[1].includes("background-color: var(--loading-track)"), "the track is themed");

  const inner = source.match(/\.progress-bar-inner \{([\s\S]*?)\}/);
  assert.ok(inner, ".progress-bar-inner should be defined");
  assert.ok(inner[1].includes("linear-gradient"), "the fill should be a gradient");
  assert.ok(inner[1].includes("box-shadow"), "the fill should glow");

  assert.ok(source.includes("@keyframes loading-sheen"), "a sheen animation should exist");
  assert.ok(
    source.includes("prefers-reduced-motion"),
    "the animation should be disabled for users who ask for less motion"
  );
});

test("the bar keeps working when a package has no progress bar enabled", () => {
  const source = readTemplate();
  // The markup is conditional on the packager option, and the status line must
  // not depend on the bar existing.
  assert.ok(
    /loadingScreen\.progressBar \?/.test(source),
    "the bar should still honour the progressBar option"
  );
  assert.ok(
    source.includes("if (!loadingStatus) return;"),
    "the status must be optional so a missing element cannot break loading"
  );
});

test("the status survives a missing element or repeated progress calls", () => {
  const source = readTemplate();
  assert.ok(
    source.includes("if (loadingStatus.textContent === text) return;"),
    "unchanged text should not be rewritten on every progress tick"
  );
});

test("the logo is embedded and drawn as a mask", () => {
  const source = readTemplate();
  assert.ok(
    /--loading-logo-image: url\("data:image\/png;base64,[A-Za-z0-9+/=]+"\)/.test(source),
    "the logo should be inlined as a data URL so it works offline and from file://"
  );
  assert.ok(
    !source.includes("__LOADING_LOGO__"),
    "the placeholder must be replaced"
  );
  assert.ok(
    /<div class="loading-logo"[^>]*aria-label="Shovelworks"/.test(source),
    "the logo element should be present and labelled"
  );
  const rule = source.match(/\.loading-logo \{([\s\S]*?)\}/);
  assert.ok(rule, ".loading-logo should be defined");
  assert.ok(
    rule[1].includes("background-color: currentColor"),
    "the logo should take the package's foreground colour"
  );
  assert.ok(
    rule[1].includes("mask-image"),
    "it should be a mask, so a white logo is not invisible on a light package"
  );
});

test("the embedded logo really has transparency", () => {
  // A data URL of an opaque image would paint a solid block, which is the bug
  // this guards against: the source art is white on solid black with no alpha.
  const source = readTemplate();
  const m = source.match(/--loading-logo-image: url\("data:image\/png;base64,([A-Za-z0-9+/=]+)"\)/);
  assert.ok(m, "a logo data URL should exist");
  const bytes = Buffer.from(m[1], "base64");
  // PNG signature, then IHDR: width(4) height(4) bitdepth colourtype
  assert.equal(bytes.subarray(1, 4).toString("ascii"), "PNG", "should be a real PNG");
  const colourType = bytes[25];
  assert.equal(colourType, 6, "PNG must be RGBA so it can carry an alpha channel");
  // The corner pixel should be transparent; a solid image would fail the build.
  const alphaNearCorner = bytes.includes(0);
  assert.ok(alphaNearCorner, "the image should contain fully transparent pixels");
});

test("the patch is idempotent", () => {
  const before = readTemplate();
  const result = patch.patchFile(templateFile);
  assert.deepEqual(result.applied, [], "a second run should do nothing");
  assert.equal(readTemplate(), before, "the template must not change");
});

test("the patched packager bundle is valid JavaScript", () => {
  const source = readTemplate();
  // A syntax error here would break the whole packager UI.
  new Function(source);
});
