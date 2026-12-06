"use strict";

/**
 * Tests for tools/strip-asset-manager.js.
 *
 * The lazy-asset ("Asset Loading") system was removed from the packaged runtime.
 * These tests protect that removal: the generated bundles must stay free of the
 * shim and of the deferred-loading branches, and the tool must be idempotent so
 * it can be re-run on older packaged bundles.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const strip = require("../tools/strip-asset-manager.js");

const bundles = [
  path.join(root, "build", "packager-app", "scaffolding", "scaffolding-min.js"),
  path.join(root, "build", "packager-app", "scaffolding", "scaffolding-full.js"),
];
const editorHtml = path.join(root, "build", "editor.html");

function read(file) {
  return fs.readFileSync(file, "utf8");
}

// ── Files are gone ────────────────────────────────────────────────────────
test("the asset-manager sources are deleted", () => {
  const removed = [
    path.join(root, "build", "packager-app", "scaffolding", "lazy-assets.js"),
    path.join(root, "build", "ai", "extensions", "asset-loading.js"),
    path.join(root, "build", "ai", "penguin-load-delay.js"),
    path.join(root, "tools", "patch-lazy-assets.js"),
    path.join(root, "test", "lazy-assets.test.js"),
    path.join(root, "test", "editor-load-delay.test.js"),
  ];
  for (const file of removed) {
    assert.equal(fs.existsSync(file), false, `${path.relative(root, file)} should be gone`);
  }
});

test("the editor page no longer loads the removed scripts", () => {
  const html = read(editorHtml);
  for (const tag of strip.EDITOR_SCRIPTS) {
    assert.equal(html.includes(tag), false, `editor.html should not contain ${tag}`);
  }
});

// ── Packaged bundles are clean ────────────────────────────────────────────
test("packaged bundles contain no lazy-asset hook or shim", () => {
  for (const file of bundles) {
    const source = read(file);
    assert.equal(
      (source.match(/lazyAssets/g) || []).length,
      0,
      `${path.basename(file)} still references lazyAssets`
    );
    assert.equal(
      source.includes(strip.SHIM_BEGIN),
      false,
      `${path.basename(file)} still contains the inlined shim`
    );
  }
});

test("the deserializers load assets eagerly again", () => {
  for (const file of bundles) {
    const source = read(file);
    for (const revision of strip.DESERIALIZER_REVERSIONS) {
      assert.ok(
        source.includes(revision.to),
        `${path.basename(file)} is missing the eager form of ${revision.name}`
      );
      assert.equal(
        source.includes(revision.from),
        false,
        `${path.basename(file)} still has the deferred form of ${revision.name}`
      );
    }
  }
});

// ── Idempotency ───────────────────────────────────────────────────────────
test("stripping an already-clean bundle is a no-op", () => {
  for (const file of bundles) {
    const before = read(file);
    const result = strip.stripBundle(file);
    assert.deepEqual(result.applied, [], `${path.basename(file)} reported work`);
    assert.equal(read(file), before, `${path.basename(file)} changed`);
  }
});

test("stripping the editor page twice is stable", () => {
  const before = read(editorHtml);
  const result = strip.stripEditorHtml(editorHtml);
  assert.deepEqual(result.applied, []);
  assert.equal(read(editorHtml), before);
});

// ── The rewrite itself, on a synthetic bundle ─────────────────────────────
function makeBundle() {
  const parts = [];
  for (const revision of strip.DESERIALIZER_REVERSIONS) {
    parts.push(`// before ${revision.name}`);
    parts.push(revision.from);
    parts.push(`// after ${revision.name}`);
  }
  parts.push("/* class VideoProvider */");
  parts.push(strip.SHIM_BEGIN);
  parts.push("(function(){ window.lazyShim = true; })();");
  parts.push(strip.SHIM_END);
  parts.push("//# sourceMappingURL=bundle.js.map");
  return parts.join("\n");
}

test("a synthetic patched bundle is restored to eager loading", () => {
  const file = path.join(fs.mkdtempSync("/tmp/strip-asset-test-"), "bundle.js");
  fs.writeFileSync(file, makeBundle());

  const result = strip.stripBundle(file);
  assert.equal(result.applied.length, 5, "four deserializers plus the shim");

  const stripped = read(file);
  for (const revision of strip.DESERIALIZER_REVERSIONS) {
    assert.equal(stripped.includes(revision.from), false, revision.name);
    assert.equal(stripped.includes(revision.to), true, revision.name);
  }
  assert.equal(stripped.includes(strip.SHIM_BEGIN), false);
  assert.equal(stripped.includes("window.lazyShim"), false, "the shim body is gone");
  assert.ok(stripped.includes("//# sourceMappingURL=bundle.js.map"), "the source map comment survives");

  // Idempotent.
  const again = strip.stripBundle(file);
  assert.deepEqual(again.applied, []);
});

test("a bundle with no asset-manager text is left untouched", () => {
  const dir = fs.mkdtempSync("/tmp/strip-asset-test-");
  const file = path.join(dir, "plain.js");
  const plain = "var x = 1;\n//# sourceMappingURL=plain.js.map";
  fs.writeFileSync(file, plain);

  const result = strip.stripBundle(file);
  assert.deepEqual(result.applied, []);
  assert.equal(read(file), plain);
});

test("a half-patched bundle converges to the eager form", () => {
  const dir = fs.mkdtempSync("/tmp/strip-asset-test-");
  const file = path.join(dir, "partial.js");
  // Only the sb3 sites were patched; the sb2 ones and the shim are absent.
  const sb3 = strip.DESERIALIZER_REVERSIONS.slice(0, 2);
  fs.writeFileSync(file, sb3.map((revision) => revision.from).join("\n"));

  const result = strip.stripBundle(file);
  assert.deepEqual(
    result.applied.sort(),
    ["sb3 costume", "sb3 sound"],
    "the two present sites are reverted"
  );
  for (const revision of sb3) {
    assert.equal(read(file).includes(revision.to), true);
  }
});
