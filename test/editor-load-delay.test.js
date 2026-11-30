"use strict";

/**
 * Tests for the editor load-delay simulator (build/ai/penguin-load-delay.js).
 *
 * The simulator reuses the real packaged lazy-asset shim, so these tests drive
 * both together: a fake editor VM, the shim, and the toggle module. They cover
 * the three states that matter (off, on, back off) plus the re-arm behaviour on
 * each green flag.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const togglePath = path.join(root, "build", "ai", "penguin-load-delay.js");
const shimPath = path.join(root, "build", "packager-app", "scaffolding", "lazy-assets.js");
const editorHtmlPath = path.join(root, "build", "editor.html");

function makeElement(tag) {
  const el = {
    tagName: tag,
    children: [],
    style: {},
    listeners: {},
    checked: false,
    value: "",
    id: "",
    type: "",
    className: "",
    title: "",
    parentNode: null,
    _attrs: {},
    _classes: new Set(),
    _text: "",
    _html: "",
    appendChild(child) {
      this.children.push(child);
      child.parentNode = this;
      return child;
    },
    setAttribute(name, value) {
      this._attrs[name] = String(value);
      if (name === "class") this.className = String(value);
    },
    getAttribute(name) {
      return name in this._attrs ? this._attrs[name] : null;
    },
    removeAttribute(name) {
      delete this._attrs[name];
    },
    contains(node) {
      if (node === this) return true;
      return this.children.some((child) => child === node || (child.contains && child.contains(node)));
    },
    querySelector(selector) {
      const key = String(selector).replace(/^[#.]/, "");
      return this.children.find((c) => c.id === key || c.className === key) || null;
    },
    getBoundingClientRect() {
      return { top: 10, bottom: 34, left: 100, right: 132, width: 32, height: 24 };
    },
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    },
    set textContent(value) {
      this._text = value;
    },
    get textContent() {
      return this._text;
    },
    set innerHTML(value) {
      this._html = value;
    },
    get innerHTML() {
      return this._html;
    },
  };
  el.classList = {
    add(name) {
      el._classes.add(name);
    },
    remove(name) {
      el._classes.delete(name);
    },
    contains(name) {
      return el._classes.has(name);
    },
  };
  return el;
}

function makePanel() {
  const el = makeElement("div");
  el.querySelector = (selector) => {
    if (!el.children.length) {
      const toggle = makeElement("input");
      toggle.id = "pld-toggle";
      const ms = makeElement("input");
      ms.id = "pld-ms";
      const status = makeElement("div");
      status.className = "pld-status";
      el.children.push(toggle, ms, status);
    }
    const key = String(selector).replace(/^[#.]/, "");
    return el.children.find((c) => c.id === key || c.className === key) || null;
  };
  return el;
}

/** Build a fake editor window with the shim and the toggle loaded. */
function loadEditor(options) {
  const store = (options && options.store) || {};

  // A stand-in for the editor's stage header, which the button mounts into.
  const headerRow = makeElement("div");
  headerRow.className = "stage-header_stage-size-row_14N65";
  const embedButtons = makeElement("div");
  embedButtons.className = "stage-header_embed-buttons_2Q7nj";
  headerRow.appendChild(embedButtons);
  headerRow.querySelector = (selector) => {
    const key = String(selector).replace(/^[#.]/, "");
    if (key === "stage-header_embed-buttons_2Q7nj") return embedButtons;
    return headerRow.children.find((c) => c.className === key) || null;
  };

  const document = {
    readyState: "complete",
    head: makeElement("head"),
    body: makeElement("body"),
    createElement: (tag) => (tag === "div" ? makePanel() : makeElement(tag)),
    getElementById: () => null,
    addEventListener() {},
    querySelector: (selector) =>
      String(selector).includes("stage-size-row") ? headerRow : null,
  };
  const window = {
    document,
    innerWidth: 1400,
    innerHeight: 900,
    localStorage: {
      getItem: (key) => (key in store ? store[key] : null),
      setItem: (key, value) => {
        store[key] = value;
      },
    },
    setTimeout,
    addEventListener() {},
    removeEventListener() {},
  };
  const sandbox = { window, document, Promise, Set, Map, console, performance: { now: () => Date.now() } };

  // The shim first: the simulator calls into it.
  new Function(
    "window",
    "Promise",
    "Set",
    "Map",
    "console",
    "performance",
    `${fs.readFileSync(shimPath, "utf8")}\n`
  )(window, Promise, Set, Map, console, sandbox.performance);

  const plays = [];
  const sprite = { name: "S", sounds: [{ name: "boom", md5: "b.wav", soundId: "sid" }], soundBank: {} };
  const costume = { name: "c1", md5: "c.png", skinId: 1 };
  const costume2 = { name: "c2", md5: "c2.png", skinId: 2 };
  const costumes = [costume, costume2];

  // A renderer stub that records what the drawable ends up with, so tests can
  // assert the skin is withheld (sprite hidden) and then restored (pop-in).
  const drawables = [{ skin: { id: 1 }, setTransformDirty() {} }];
  const renderer = {
    dirty: false,
    _allDrawables: drawables,
    _allSkins: { 1: { id: 1 }, 2: { id: 2 } },
    updateDrawableSkinId(drawableID, skinId) {
      const drawable = this._allDrawables[drawableID];
      if (drawable) drawable.skin = this._allSkins[skinId];
    },
  };

  // Mimics RenderedTarget#setCostume: select now, then tell the renderer.
  class FakeTarget {
    constructor() {
      this.sprite = sprite;
      this.isOriginal = true;
      this.currentCostume = 0;
      this.drawableID = 0;
      this.renderer = renderer;
      this.visible = true;
      this.runtime = null;
    }
    getCostumes() {
      return costumes;
    }
    getSounds() {
      return sprite.sounds;
    }
    setCostume(index) {
      index = Math.round(index);
      if (index === Infinity || index === -Infinity || !index) index = 0;
      const len = costumes.length;
      this.currentCostume = ((index % len) + len) % len;
      this.renderer.updateDrawableSkinId(this.drawableID, costumes[this.currentCostume].skinId);
      return this.currentCostume;
    }
  }

  const target = new FakeTarget();

  const runtime = {
    targets: [target],
    isPackaged: false,
    renderer,
    drawables,
    _primitives: {
      sound_play: (args, util) => {
        plays.push(util.target.sprite.sounds[0].soundId || "NULL");
      },
      looks_switchcostumeto: (args, util) => {
        util.target.setCostume(0);
      },
    },
    _listeners: {},
    on(event, fn) {
      (this._listeners[event] = this._listeners[event] || []).push(fn);
    },
    emit(event) {
      (this._listeners[event] || []).forEach((fn) => fn());
    },
    requestRedraw() {},
  };
  window.vm = { runtime };

  new Function(
    "window",
    "document",
    "Promise",
    "Set",
    "Map",
    "console",
    "setTimeout",
    fs.readFileSync(togglePath, "utf8")
  )(window, document, Promise, Set, Map, console, setTimeout);

  return { window, runtime, target, plays, sprite, costume, costumes, drawables, renderer, store };
}

test("the simulator loads and exposes its API", () => {
  const { window } = loadEditor();
  assert.ok(window.PenguinLoadDelay, "the toggle should be installed");
  assert.equal(typeof window.PenguinLoadDelay.setEnabled, "function");
  assert.equal(window.PenguinLoadDelay.isEnabled(), false, "off by default");
});

test("the toggle hooks the green flag", () => {
  const { window, runtime } = loadEditor();
  assert.equal(typeof window.PenguinLoadDelay.attach(runtime), "boolean");
  assert.ok(
    (runtime._listeners.PROJECT_START || []).length > 0,
    "PROJECT_START should be observed"
  );
});

test("with the delay off, a sound plays immediately", async () => {
  const { window, runtime, target, plays } = loadEditor();
  window.PenguinLoadDelay.setEnabled(false);
  runtime.emit("PROJECT_START");
  const started = Date.now();
  await runtime._primitives.sound_play({}, { target });
  assert.deepEqual(plays, ["sid"]);
  assert.ok(Date.now() - started < 25, "should not wait when the delay is off");
});

test("with the delay on, the first access waits for the configured time", async () => {
  const { window, runtime, target, plays } = loadEditor();
  window.PenguinLoadDelay.setEnabled(true);
  window.PenguinLoadDelay.setDelayMs(60);
  runtime.emit("PROJECT_START");
  const started = Date.now();
  await runtime._primitives.sound_play({}, { target });
  const waited = Date.now() - started;
  assert.deepEqual(plays, ["sid"], "the sound must still play, just later");
  assert.ok(waited >= 55, `expected at least ~60ms of delay, waited ${waited}ms`);
});

test("turning the delay back off restores instant access", async () => {
  const { window, runtime, target, plays } = loadEditor();
  window.PenguinLoadDelay.setEnabled(true);
  window.PenguinLoadDelay.setDelayMs(50);
  runtime.emit("PROJECT_START");
  await runtime._primitives.sound_play({}, { target });

  plays.length = 0;
  window.PenguinLoadDelay.setEnabled(false);
  window.PenguinLoadDelay.clear();
  const started = Date.now();
  await runtime._primitives.sound_play({}, { target });
  assert.deepEqual(plays, ["sid"]);
  assert.ok(Date.now() - started < 25, "should be instant again");
});

test("each green flag re-arms the delay", async () => {
  const { window, runtime, target } = loadEditor();
  window.PenguinLoadDelay.setEnabled(true);
  window.PenguinLoadDelay.setDelayMs(30);

  for (let press = 0; press < 3; press += 1) {
    runtime.emit("PROJECT_START");
    const started = Date.now();
    await runtime._primitives.sound_play({}, { target });
    const waited = Date.now() - started;
    assert.ok(waited >= 25, `press ${press + 1} should still wait, waited ${waited}ms`);
  }
});

test("an already-deferred asset is not deferred twice", () => {
  const { window, runtime, sprite } = loadEditor();
  window.PenguinLoadDelay.setEnabled(true);
  runtime.emit("PROJECT_START");
  const first = sprite.sounds[0].__lazyLoad;
  runtime.emit("PROJECT_START");
  assert.ok(sprite.sounds[0].__lazyLoad, "the asset stays deferred");
  assert.equal(
    sprite.sounds[0].__lazyLoad,
    first,
    "a second flag must not stack another loader on top"
  );
});

test("the delay is clamped to a sane range", () => {
  const { window } = loadEditor();
  window.PenguinLoadDelay.setDelayMs(-500);
  assert.equal(window.PenguinLoadDelay.getDelayMs(), 0);
  window.PenguinLoadDelay.setDelayMs(999999);
  assert.equal(window.PenguinLoadDelay.getDelayMs(), 10000);
  window.PenguinLoadDelay.setDelayMs("nonsense");
  assert.equal(window.PenguinLoadDelay.getDelayMs(), 800, "falls back to the default");
});

test("the setting persists across reloads", () => {
  const store = {};
  const first = loadEditor({ store });
  first.window.PenguinLoadDelay.setEnabled(true);
  first.window.PenguinLoadDelay.setDelayMs(450);

  // A fresh document with the same storage should pick the values back up.
  const second = loadEditor({ store });
  assert.equal(second.window.PenguinLoadDelay.isEnabled(), true);
  assert.equal(second.window.PenguinLoadDelay.getDelayMs(), 450);
});

test("the editor loads the simulator and the shim it depends on", () => {
  const html = fs.readFileSync(editorHtmlPath, "utf8");
  assert.match(
    html,
    /<script src="packager-app\/scaffolding\/lazy-assets\.js"><\/script>/,
    "the shim must be loaded for the simulator to reuse it"
  );
  assert.match(
    html,
    /<script src="ai\/penguin-load-delay\.js"><\/script>/,
    "the simulator must be loaded"
  );
  const shimIndex = html.indexOf("packager-app/scaffolding/lazy-assets.js");
  const toggleIndex = html.indexOf("ai/penguin-load-delay.js");
  assert.ok(shimIndex < toggleIndex, "the shim must load before the simulator");
});

test("the packaged bundles do not include the simulator", () => {
  for (const name of ["scaffolding-min.js", "scaffolding-full.js"]) {
    const file = path.join(root, "build", "packager-app", "scaffolding", name);
    const source = fs.readFileSync(file, "utf8");
    assert.ok(
      !source.includes("PenguinLoadDelay"),
      `${name} must not ship the editor-only simulator`
    );
  }
});

// The popover has to follow the editor theme. `--ui-primary` is a *surface*
// colour (rgb(17,17,17) in dark mode), so using it for text made the labels
// invisible on the dark background. Text must use `--text-primary`, which the
// editor sets to #eee in dark mode.
test("popover text uses the theme's text token, not a surface token", () => {
  const source = fs.readFileSync(togglePath, "utf8");
  assert.match(
    source,
    /#penguin-load-delay-popover\{[\s\S]*?color:var\(--text-primary/,
    "the popover should take its text colour from --text-primary"
  );
  assert.ok(
    !/color:var\(--ui-primary/.test(source),
    "--ui-primary is a surface colour and is unreadable as text in dark mode"
  );
});

test("the popover has a dark-theme override with a readable surface", () => {
  const source = fs.readFileSync(togglePath, "utf8");
  const dark = source.match(
    /\[theme="dark"\] #penguin-load-delay-popover\{[\s\S]*?\}/
  );
  assert.ok(dark, "a dark-theme rule should exist for the popover");
  assert.match(dark[0], /background:var\(--ui-secondary/, "uses the dark surface token");
  assert.match(dark[0], /color:var\(--text-primary/, "uses the dark text token");
});

test("the popover escapes the clipping ancestor", () => {
  const source = fs.readFileSync(togglePath, "utf8");
  // gui_flex-wrapper sets overflow:hidden, which clipped an absolute popover.
  assert.match(
    source,
    /#penguin-load-delay-popover\{[\s\S]*?position:fixed/,
    "the popover must be fixed-positioned to escape overflow:hidden"
  );
  assert.match(
    source,
    /document\.body\.appendChild\(panel\)/,
    "the fixed popover belongs on body, not inside the header"
  );
});

test("the control is a native stage-header button", () => {
  const source = fs.readFileSync(togglePath, "utf8");
  assert.match(
    source,
    /stage-header_stage-button_hkl9B/,
    "the button should use the editor's own stage-button class"
  );
  assert.match(source, /stage-header_stage-size-row_14N65/, "it mounts into the stage header row");
});

// The point of the simulation is to reproduce packaged *visual* latency: the
// costume switches at once and the image arrives late, so the sprite pops in.
// Waiting on the block instead would hide the sprite's old costume and then jump
// with no pop-in, and would stall the script - neither happens in a package.
test("a costume switch does not stall its block", async () => {
  const { window, runtime, target } = loadEditor();
  window.PenguinLoadDelay.setEnabled(true);
  window.PenguinLoadDelay.setDelayMs(120);
  runtime.emit("PROJECT_START");

  const started = Date.now();
  await runtime._primitives.looks_switchcostumeto({ COSTUME: "c2" }, { target });
  const waited = Date.now() - started;
  assert.ok(waited < 40, `switch costume must not wait, waited ${waited}ms`);
  assert.equal(target.currentCostume, 0, "the primitive picked the costume synchronously");
});

test("the costume image is withheld, then pops back in", async () => {
  const { window, runtime, target, drawables } = loadEditor();
  window.PenguinLoadDelay.setEnabled(true);
  window.PenguinLoadDelay.setDelayMs(80);
  runtime.emit("PROJECT_START");
  target.setCostume(0);

  // The costume is pending, so the drawable must have lost its skin: this is
  // what makes the renderer skip it (`if (!drawable.skin) continue`).
  assert.equal(drawables[0].skin, null, "the sprite should be hidden while loading");

  await new Promise((r) => setTimeout(r, 130));

  assert.ok(drawables[0].skin, "the skin should be restored after the delay");
  assert.equal(drawables[0].skin.id, 1, "and it should be the selected costume's skin");
});

test("with the simulation off the sprite keeps its skin", async () => {
  const { window, runtime, target, drawables } = loadEditor();
  window.PenguinLoadDelay.setEnabled(false);
  runtime.emit("PROJECT_START");
  target.setCostume(0);
  assert.ok(drawables[0].skin, "nothing should be withheld");
  assert.equal(drawables[0].skin.id, 1);
});

test("turning the simulation off restores a withheld skin", async () => {
  const { window, runtime, target, drawables } = loadEditor();
  window.PenguinLoadDelay.setEnabled(true);
  window.PenguinLoadDelay.setDelayMs(5000);
  runtime.emit("PROJECT_START");
  target.setCostume(0);
  assert.equal(drawables[0].skin, null, "hidden while the long delay runs");

  window.PenguinLoadDelay.setEnabled(false);
  window.PenguinLoadDelay.clear();

  assert.ok(drawables[0].skin, "the sprite must not stay invisible after turning it off");
});

test("sounds still wait for the asset like a packaged build", async () => {
  const { window, runtime, target, plays } = loadEditor();
  window.PenguinLoadDelay.setEnabled(true);
  window.PenguinLoadDelay.setDelayMs(60);
  runtime.emit("PROJECT_START");
  const started = Date.now();
  await runtime._primitives.sound_play({}, { target });
  assert.ok(Date.now() - started >= 55, "the play block waits for the sound");
  assert.deepEqual(plays, ["sid"]);
});

// A packaged build fetches over the network, so asking for several assets at
// once does not deliver them at once: they queue. Giving each asset its own
// timer made them all arrive together, which is what "they all load at once in
// the same time" described.
test("assets requested together arrive one after another", async () => {
  const { window, runtime, costumes } = loadEditor();
  window.PenguinLoadDelay.setEnabled(true);
  window.PenguinLoadDelay.setDelayMs(80);
  runtime.emit("PROJECT_START");

  // Every costume is still deferred, so requesting them all at once is what a
  // network burst looks like. They must settle one after another, not together.
  const lazy = runtime.lazyAssets;
  const arrivals = [];
  const started = Date.now();
  await Promise.all(
    costumes.map((costume) =>
      lazy.ensure(costume).then(() => {
        arrivals.push(Date.now() - started);
      })
    )
  );

  assert.equal(arrivals.length, costumes.length);
  assert.ok(
    arrivals[1] - arrivals[0] >= 55,
    `assets should be staggered, got arrivals ${arrivals.join(", ")}ms`
  );
  assert.ok(
    arrivals[0] >= 55,
    `the first should still wait one delay, got ${arrivals[0]}ms`
  );
});

test("a sound and a costume share the same queue", async () => {
  const { window, runtime, costumes, sprite } = loadEditor();
  window.PenguinLoadDelay.setEnabled(true);
  window.PenguinLoadDelay.setDelayMs(70);
  runtime.emit("PROJECT_START");

  const lazy = runtime.lazyAssets;
  const order = [];
  const started = Date.now();
  const sound = lazy.ensure(sprite.sounds[0]).then(() => order.push("sound"));
  const costume = lazy.ensure(costumes[0]).then(() => order.push("costume"));
  await Promise.all([sound, costume]);
  const elapsed = Date.now() - started;

  // Two queued loads at 70ms each cannot both be done before ~140ms.
  assert.ok(elapsed >= 120, `two loads should take two delays, took ${elapsed}ms`);
  assert.deepEqual(order, ["sound", "costume"], "loads settle in request order");
});

test("switching the simulation off settles queued loads immediately", async () => {
  const { window, runtime, target } = loadEditor();
  window.PenguinLoadDelay.setEnabled(true);
  window.PenguinLoadDelay.setDelayMs(5000);
  runtime.emit("PROJECT_START");

  const started = Date.now();
  const pending = runtime._primitives.sound_play({}, { target });
  await new Promise((r) => setTimeout(r, 30));

  window.PenguinLoadDelay.setEnabled(false);
  window.PenguinLoadDelay.clear();
  await pending;

  assert.ok(
    Date.now() - started < 500,
    "a queued load must not keep waiting after the simulation is switched off"
  );
});

test("a new flag press does not inherit the previous queue", async () => {
  const { window, runtime, target } = loadEditor();
  window.PenguinLoadDelay.setEnabled(true);
  window.PenguinLoadDelay.setDelayMs(5000);
  runtime.emit("PROJECT_START");
  const stale = runtime._primitives.sound_play({}, { target });

  // Re-press the flag: the stale load must resolve so the new run starts clean.
  window.PenguinLoadDelay.setDelayMs(40);
  runtime.emit("PROJECT_START");
  await stale;

  const started = Date.now();
  await runtime._primitives.sound_play({}, { target });
  const waited = Date.now() - started;
  assert.ok(waited < 500, `the new run should use the new delay, waited ${waited}ms`);
});
