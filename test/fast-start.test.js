"use strict";

/**
 * Tests for tools/patch-fast-start.js.
 *
 * The packaged template used to show a full-screen loader and then wait for a
 * click before starting. These tests check the template the packager actually
 * emits: no loader markup or styles, and a run flow that starts the VM as soon
 * as the project is deserialized.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const patch = require("../tools/patch-fast-start.js");

const templateFile = patch.TEMPLATE_FILE;

function readSource() {
  return fs.readFileSync(templateFile, "utf8");
}

/** The packaged-project HTML template, not the separate preview template. */
function readTemplate() {
  const source = readSource();
  const marker = source.indexOf('<div id="launch"');
  assert.notEqual(marker, -1, "the packaged template should exist");
  const start = source.lastIndexOf("`", marker);
  const end = source.indexOf("`;", marker);
  return source.slice(start, end);
}

test("the packager is patched", () => {
  assert.ok(readTemplate().includes("scaffolding.start();"));
});

test("the loading screen markup is gone", () => {
  const template = readTemplate();
  assert.ok(!template.includes('id="loading"'), "no #loading element");
  assert.ok(!template.includes("loading-inner"), "no progress bar element");
  assert.ok(!template.includes("progress-bar-outer"), "no progress bar markup");
  assert.ok(!template.includes("loading-text"), "no loading text");
  assert.ok(!template.includes("loading-image"), "no loading image");
});

test("the loading screen styles are gone", () => {
  const source = readSource();
  for (const selector of [
    ".progress-bar-outer",
    ".progress-bar-inner",
    ".loading-text",
    ".loading-image",
  ]) {
    assert.ok(!source.includes(selector), `${selector} should be removed`);
  }
  // The shared full-screen rule must no longer reference #loading, or it would
  // keep a rule for an element that does not exist.
  const shared = source.match(/#app[^{]*\{/);
  assert.ok(shared, "the shared full-screen rule should exist");
  assert.ok(!shared[0].includes("#loading"), "#loading should be dropped from it");
});

test("nothing reads the removed elements", () => {
  const template = readTemplate();
  assert.ok(!template.includes("loadingScreen"), "no loader element lookup");
  assert.ok(!template.includes("loadingInner"), "no bar element lookup");
  assert.ok(!template.includes("launchScreen"), "no launch overlay lookup");
});

test("the game starts without waiting for a click", () => {
  const template = readTemplate();
  assert.ok(!template.includes("launchScreen.hidden = false"), "no overlay is shown");
  // Control buttons legitimately listen for clicks; the launch overlay must not.
  const run = template.match(/const run = async \(\) => \{([\s\S]*?)\n    \};/);
  assert.ok(run, "the run flow should exist");
  const body = run[1];
  assert.ok(
    !body.includes("addEventListener('click'"),
    "the run flow must not wait for a click"
  );
  assert.ok(body.includes("await scaffolding.loadProject(projectData);"));
  assert.ok(
    body.includes("scaffolding.start();"),
    "it should start as soon as the project is loaded"
  );
  // start() must come after loadProject: starting earlier would run an empty VM.
  assert.ok(
    body.indexOf("scaffolding.start();") > body.indexOf("loadProject"),
    "start must follow the load"
  );
});

test("the autoplay option no longer gates the start", () => {
  const template = readTemplate();
  assert.ok(
    !/if \(\$\{this\.options\.autoplay\}\)/.test(template),
    "there is nothing left to gate on once the overlay is gone"
  );
});

test("the error screen survives", () => {
  const template = readTemplate();
  // Removing the loader must not remove the only way a failed load is reported.
  assert.ok(template.includes('id="error"'), "the error screen stays");
  assert.ok(template.includes("handleError"), "errors are still handled");
  assert.ok(template.includes("run().catch(handleError)"), "a failed run is reported");
});

test("no progress plumbing is left behind", () => {
  const template = readTemplate();
  assert.ok(!template.includes("setProgress"), "no progress helper");
  assert.ok(!template.includes("interpolate"), "no progress interpolation");
  assert.ok(!template.includes("storage.onprogress"), "no per-asset progress callback");
});

test("the patch is idempotent", () => {
  const before = readSource();
  const result = patch.patchFile(templateFile);
  assert.deepEqual(result.applied, [], "a second run should do nothing");
  assert.equal(readSource(), before, "the template must not change");
});

test("the patched packager bundle is valid JavaScript", () => {
  new Function(readSource());
});
