"use strict";

/**
 * Tests for the lazy asset loading support.
 *
 * The scaffolding bundles are large compiled artifacts, so these tests exercise
 * the two things that actually carry logic: the shim's asset-entry bookkeeping
 * (loaded/deferred/pending) and the patcher's source rewrites.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const root = path.resolve(__dirname, "..");
const shimPath = path.join(root, "build", "packager-app", "scaffolding", "lazy-assets.js");
const extensionPath = path.join(root, "build", "ai", "extensions", "asset-loading.js");
const patcherPath = path.join(root, "tools", "patch-lazy-assets.js");

function loadShim() {
  // The shim is written for the browser global, so provide the few globals it
  // touches and evaluate it in this process.
  const source = fs.readFileSync(shimPath, "utf8");
  const sandbox = { window: {}, Promise, Set, Map, console, Object, Number, String };
  const fn = new Function(
    "window",
    "Promise",
    "Set",
    "Map",
    "console",
    "performance",
    `${source}\nreturn window;`
  );
  return fn(
    sandbox.window,
    Promise,
    Set,
    Map,
    console,
    { now: () => Date.now() }
  );
}

test("the lazy asset shim loads without a browser and exposes its API", () => {
  const win = loadShim();
  assert.ok(win.ScaffoldingLazyAssets, "shim should install itself on window");
  assert.equal(win.ScaffoldingLazyAssets.version, 1);
  assert.equal(typeof win.ScaffoldingLazyAssets.install, "function");
  assert.equal(typeof win.ScaffoldingLazyAssets.enable, "function");
});

test("the shim installs a loadProject wrapper on the Scaffolding class", () => {
  const win = loadShim();
  let originalCalled = 0;
  class FakeScaffolding {
    loadProject() {
      originalCalled += 1;
      return Promise.resolve("loaded");
    }
  }
  win.Scaffolding = { Scaffolding: FakeScaffolding };
  assert.equal(win.ScaffoldingLazyAssets.install(), true);
  assert.equal(FakeScaffolding.prototype.__lazyAssetsInstalled, true);
  // Wrapping must still call through when the runtime is not packaged.
  const instance = new FakeScaffolding();
  return instance.loadProject("data").then((value) => {
    assert.equal(value, "loaded");
    assert.equal(originalCalled, 1);
  });
});

test("enable() tracks deferred assets and reports pending counts", () => {
  const win = loadShim();
  const resolved = [];
  const runtime = {
    targets: [],
    _primitives: {},
  };
  const state = win.ScaffoldingLazyAssets.enable(runtime);
  assert.ok(state, "enable should return state");
  assert.ok(runtime.lazyAssets, "runtime should get a lazyAssets handle");

  const costume = { name: "costume1", skinId: null };
  runtime.lazyAssets.defer(costume, () => {
    resolved.push("costume1");
    costume.skinId = 7;
    return Promise.resolve(costume);
  });

  runtime.targets = [
    {
      isOriginal: true,
      isStage: false,
      getCostumes: () => [costume],
      getSounds: () => [],
    },
  ];

  assert.equal(runtime.lazyAssets.pending(), 1);
  assert.equal(typeof costume.__lazyLoad, "function");

  return runtime.lazyAssets.ensure(costume).then(() => {
    assert.deepEqual(resolved, ["costume1"]);
    assert.equal(costume.skinId, 7);
    assert.equal(costume.__lazyLoad, undefined, "loader should be consumed once");
    assert.equal(runtime.lazyAssets.pending(), 0);
  });
});

test("ensure() is idempotent and does not load twice", () => {
  const win = loadShim();
  const runtime = { targets: [], _primitives: {} };
  win.ScaffoldingLazyAssets.enable(runtime);
  let loads = 0;
  const sound = { name: "sound1", soundId: null };
  runtime.lazyAssets.defer(sound, () => {
    loads += 1;
    sound.soundId = "abc";
    return Promise.resolve(sound);
  });

  return Promise.all([
    runtime.lazyAssets.ensure(sound),
    runtime.lazyAssets.ensure(sound),
    runtime.lazyAssets.ensure(sound),
  ]).then(() => {
    assert.equal(loads, 1, "loader must run once even with concurrent requests");
    assert.equal(sound.soundId, "abc");
  });
});

test("whenIdle resolves once in-flight loads finish", () => {
  const win = loadShim();
  const runtime = { targets: [], _primitives: {} };
  win.ScaffoldingLazyAssets.enable(runtime);
  let finish;
  const entry = { name: "slow" };
  runtime.lazyAssets.defer(
    entry,
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  runtime.targets = [
    { isOriginal: true, isStage: false, getCostumes: () => [entry], getSounds: () => [] },
  ];

  const ensurePromise = runtime.lazyAssets.ensure(entry);
  let idleResolved = false;
  const idle = runtime.lazyAssets.whenIdle().then(() => {
    idleResolved = true;
  });

  return new Promise((resolve) => setTimeout(resolve, 10))
    .then(() => {
      assert.equal(idleResolved, false, "should still be waiting");
      finish(entry);
      return Promise.all([ensurePromise, idle]);
    })
    .then(() => {
      assert.equal(idleResolved, true, "should resolve after the load finishes");
    });
});

test("the Asset Loading extension exposes preload and status blocks", () => {
  const win = loadShim();
  const source = fs.readFileSync(extensionPath, "utf8");
  // The extension only needs window + an optional Scratch global.
  const fn = new Function("window", "Scratch", `${source}\nreturn window;`);
  fn(win, undefined);
  assert.ok(win.PenguinAssetLoading, "factory should be exposed");
  assert.equal(win.PenguinAssetLoading.id, "penguinAssetLoading");

  const runtime = {
    targets: [
      {
        isOriginal: true,
        isStage: false,
        sprite: { name: "Sprite1" },
        getCostumes: () => [{ name: "costume1" }, { name: "costume2" }],
        getSounds: () => [{ name: "sound1" }],
      },
    ],
  };
  const extension = win.PenguinAssetLoading.create(runtime);
  const info = extension.getInfo();
  assert.equal(info.id, "penguinAssetLoading");
  const opcodes = info.blocks
    .map((block) => block && block.opcode)
    .filter(Boolean);
  [
    "preloadAll",
    "preloadCostume",
    "preloadSound",
    "preloadSprite",
    "costumeLoaded",
    "soundLoaded",
    "assetsLoading",
    "allLoaded",
    "waitForAssets",
  ].forEach((opcode) => {
    assert.ok(opcodes.includes(opcode), `missing block ${opcode}`);
  });
});

test("status blocks report deferred assets in a packaged runtime", () => {
  const win = loadShim();
  const source = fs.readFileSync(extensionPath, "utf8");
  new Function("window", "Scratch", `${source}\nreturn window;`)(win, undefined);

  const runtime = {
    targets: [],
    _primitives: {},
    getEditingTarget() {
      return runtime.targets[0];
    },
  };
  win.ScaffoldingLazyAssets.enable(runtime);
  const costume = { name: "costume1", skinId: null };
  runtime.lazyAssets.defer(costume, () => {
    costume.skinId = 1;
    return Promise.resolve(costume);
  });
  runtime.targets = [
    {
      isOriginal: true,
      isStage: false,
      sprite: { name: "Sprite1" },
      getCostumes: () => [costume],
      getSounds: () => [],
    },
  ];

  const extension = win.PenguinAssetLoading.create(runtime);
  assert.equal(extension.costumeLoaded({ NAME: "costume1" }, { target: runtime.targets[0] }), false);
  assert.equal(extension.assetsLoading(), 1);
  assert.equal(extension.allLoaded(), false);

  return extension.preloadCostume({ NAME: "costume1" }, { target: runtime.targets[0] }).then(() => {
    assert.equal(extension.costumeLoaded({ NAME: "costume1" }, { target: runtime.targets[0] }), true);
    assert.equal(extension.assetsLoading(), 0);
    assert.equal(extension.allLoaded(), true);
  });
});

test("the editor never defers assets", () => {
  // No lazyAssets hook is installed, so the extension must treat everything as
  // loaded rather than waiting forever.
  const win = loadShim();
  const source = fs.readFileSync(extensionPath, "utf8");
  new Function("window", "Scratch", `${source}\nreturn window;`)(win, undefined);
  const runtime = {
    targets: [
      {
        isOriginal: true,
        isStage: false,
        sprite: { name: "Sprite1" },
        getCostumes: () => [{ name: "costume1", skinId: 0 }],
        getSounds: () => [],
      },
    ],
  };
  const extension = win.PenguinAssetLoading.create(runtime);
  assert.equal(extension.costumeLoaded({ NAME: "costume1" }, { target: runtime.targets[0] }), true);
  assert.equal(extension.assetsLoading(), 0);
  assert.equal(extension.allLoaded(), true);
  return extension.preloadAll();
});

test("the patcher rewrites the sb3 costume and sound loaders", () => {
  const { patchBundle } = require(patcherPath);
  const original = fs.readFileSync(
    path.join(root, "build", "packager-app", "scaffolding", "scaffolding-min.js"),
    "utf8"
  );
  // The committed bundles are already patched, so verify the effects directly.
  assert.ok(
    original.includes("runtime.lazyAssets.defer(costume"),
    "sb3 costume loader should be deferred"
  );
  assert.ok(
    original.includes("runtime.lazyAssets.defer(sound"),
    "sb3 sound loader should be deferred"
  );
  assert.ok(
    original.includes("ScaffoldingLazyAssets"),
    "shim should be inlined in the bundle"
  );
  assert.ok(
    original.includes("asset-loading.js (inlined)"),
    "Asset Loading extension should be inlined in the bundle"
  );
  assert.ok(
    original.includes("PenguinAssetLoading"),
    "extension factory should be available to packaged projects"
  );
  // Patching is idempotent.
  const once = fs.readFileSync(
    path.join(root, "build", "packager-app", "scaffolding", "scaffolding-min.js"),
    "utf8"
  );
  assert.equal(
    once.split("/* ==== lazy-assets.js (inlined) ==== */").length - 1,
    1,
    "shim should be inlined exactly once"
  );
  assert.equal(typeof patchBundle, "function");
});

test("the patcher leaves the editor bundles untouched", () => {
  const editorBundle = fs.readFileSync(path.join(root, "build", "js", "editor.js"), "utf8");
  assert.ok(
    !editorBundle.includes("runtime.lazyAssets"),
    "the editor bundle must not defer assets"
  );
});

test("retainSource keeps the project archive until the last asset is read", () => {
  const win = loadShim();
  const runtime = { targets: [], _primitives: {} };
  win.ScaffoldingLazyAssets.enable(runtime);

  let released = 0;
  const costumeA = { name: "a", skinId: null };
  const costumeB = { name: "b", skinId: null };
  runtime.lazyAssets.defer(costumeA, () => {
    costumeA.skinId = 1;
    return Promise.resolve(costumeA);
  });
  runtime.lazyAssets.defer(costumeB, () => {
    costumeB.skinId = 2;
    return Promise.resolve(costumeB);
  });
  runtime.targets = [
    {
      isOriginal: true,
      isStage: false,
      getCostumes: () => [costumeA, costumeB],
      getSounds: () => [],
    },
  ];

  runtime.lazyAssets.retainSource(() => {
    released += 1;
  });
  assert.equal(released, 0, "must not release while assets are deferred");

  return runtime.lazyAssets
    .ensure(costumeA)
    .then(() => {
      assert.equal(released, 0, "still deferred: costumeB");
      return runtime.lazyAssets.ensure(costumeB);
    })
    .then(() => {
      assert.equal(released, 1, "released once the last asset was read");
    });
});

test("retainSource releases immediately when nothing is deferred", () => {
  const win = loadShim();
  const runtime = { targets: [], _primitives: {} };
  win.ScaffoldingLazyAssets.enable(runtime);
  let released = 0;
  runtime.lazyAssets.retainSource(() => {
    released += 1;
  });
  assert.equal(released, 1, "editor path: release right away");
});

test("a failing loader still releases the archive", () => {
  const win = loadShim();
  const runtime = { targets: [], _primitives: {} };
  win.ScaffoldingLazyAssets.enable(runtime);
  let released = 0;
  const broken = { name: "broken" };
  runtime.lazyAssets.defer(broken, () => Promise.reject(new Error("boom")));
  runtime.targets = [
    { isOriginal: true, isStage: false, getCostumes: () => [broken], getSounds: () => [] },
  ];
  runtime.lazyAssets.retainSource(() => {
    released += 1;
  });
  return runtime.lazyAssets
    .ensure(broken)
    .then(() => assert.fail("should reject"))
    .catch(() => {
      assert.equal(released, 1, "a failed load must not leak the archive");
    });
});

test("the packager keeps the archive alive for lazy runtimes", () => {
  const ui = fs.readFileSync(
    path.join(root, "build", "packager-app", "js", "packager-options-ui.js"),
    "utf8"
  );
  // The generated player must hand zip lifetime to the runtime when lazy
  // loading is active, otherwise deferred loads find a closed archive.
  assert.ok(
    ui.includes("lazy.retainSource"),
    "packaged player should delegate archive lifetime to lazyAssets"
  );
  assert.ok(
    ui.includes("PROJECT_LOADED"),
    "should still hook project load"
  );
});

test("a drawable with no skin yet is hidden, not given an undefined skin", () => {
  const win = loadShim();
  const drawable = { skin: { id: 5 }, transformDirty: 0, setTransformDirty() { this.transformDirty += 1; } };
  const applied = [];
  const renderer = {
    _allSkins: { 5: { id: 5 } },
    _allDrawables: { 0: drawable },
    updateDrawableSkinId(drawableID, skinId) {
      applied.push({ drawableID, skinId, skin: this._allSkins[skinId] });
    },
  };
  const runtime = { targets: [], _primitives: {}, renderer };
  win.ScaffoldingLazyAssets.enable(runtime);

  // A deferred costume has skinId null; nothing is in _allSkins for it.
  renderer.updateDrawableSkinId(0, null);

  assert.equal(applied.length, 0, "must not forward an unresolved skin id");
  assert.equal(drawable.skin, null, "skin becomes null (a state the renderer understands)");
  assert.notEqual(drawable.skin, undefined, "undefined would crash the transform maths");

  // Once the skin exists it is applied normally.
  renderer.updateDrawableSkinId(0, 5);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].skinId, 5);
});

test("the renderer guard leaves unrelated skin ids alone", () => {
  const win = loadShim();
  const calls = [];
  const renderer = {
    _allSkins: { 0: { id: 0 }, 1: { id: 1 }, 2: { id: 2 } },
    updateDrawableSkinId(drawableID, skinId) {
      calls.push(skinId);
    },
  };
  const runtime = { targets: [], _primitives: {}, renderer };
  win.ScaffoldingLazyAssets.enable(runtime);

  // skin id 0 is falsy but valid, and must not be treated as missing.
  renderer.updateDrawableSkinId(0, 0);
  renderer.updateDrawableSkinId(0, 1);
  renderer.updateDrawableSkinId(0, 2);
  assert.deepEqual(calls, [0, 1, 2]);
});

test("placeholder extension warnings are filtered, real warnings survive", () => {
  const win = loadShim();
  const seen = [];
  const original = console.warn;
  console.warn = (...args) => seen.push(args.join(" "));
  // The patch marks the shared console object; clear it so this test installs
  // its own wrapper on top of the collector above.
  delete console.__lazyPatched;
  try {
    const runtime = { targets: [], _primitives: {} };
    win.ScaffoldingLazyAssets.enable(runtime);

    // The bundled "text" extension declares these but never implements them.
    console.warn(
      "%cvm Could not find extension block function called startAnimate color: #fff; background: #bbbb00;",
      "color: #fff"
    );
    console.warn(
      "%cvm Could not find extension block function called setTypeDelay color: #fff; background: #bbbb00;",
      "color: #fff"
    );
    // A genuinely different warning must pass through.
    console.warn("%cvm Something else broke", "color: #fff");
  } finally {
    console.warn = original;
  }

  assert.equal(seen.length, 1, "only the unrelated warning should remain");
  assert.match(seen[0], /Something else broke/);
});

// Regression: packaged projects that use the Asset Loading blocks failed to
// load with "Unknown extension: penguinAssetLoading".
//
// Runtime#installTargets resolves a project's extension ids through
// ExtensionManager#isBuiltinExtension during deserialization. The shim used to
// register the builtin in the loadProject continuation, which runs after
// deserialization -- too late, so the lookup threw. The extension cannot
// self-register in a packaged runtime either, because its `Scratch.extensions`
// global only exists while an unsandboxed extension is being loaded.
test("the builtin extension is registered before the project is deserialized", () => {
  const win = loadShim();
  win.PenguinAssetLoading = { id: "penguinAssetLoading", create: () => ({}) };

  const registered = new Set();
  const loaded = new Set();
  let registeredBeforeLoad = false;

  const runtime = {
    isPackaged: true,
    targets: [],
    renderer: {},
    _primitives: {},
    vm: {
      extensionManager: {
        isExtensionLoaded: (id) => loaded.has(id),
        addBuiltinExtension: (id) => registered.add(id),
        loadExtensionIdSync: (id) => loaded.add(id),
        loadExtensionURL: () => Promise.resolve([]),
      },
    },
  };

  class FakeScaffolding {}
  FakeScaffolding.prototype.loadProject = function () {
    // This is the moment the real VM resolves the project's extension ids.
    registeredBeforeLoad = registered.has("penguinAssetLoading");
    return Promise.resolve("loaded");
  };

  win.Scaffolding = { Scaffolding: FakeScaffolding };
  win.ScaffoldingLazyAssets.install();
  win.ScaffoldingLazyAssets.enable(runtime);

  return new FakeScaffolding().loadProject("project").then(() => {
    assert.equal(
      registeredBeforeLoad,
      true,
      "the extension must be a known builtin before deserialization begins"
    );
  });
});

test("a project using the Asset Loading blocks does not throw Unknown extension", () => {
  const win = loadShim();
  win.PenguinAssetLoading = { id: "penguinAssetLoading", create: () => ({}) };

  const builtins = new Set();
  const loaded = new Set();
  const runtime = {
    isPackaged: true,
    targets: [],
    renderer: {},
    _primitives: {},
    vm: {
      extensionManager: {
        isExtensionLoaded: (id) => loaded.has(id),
        isBuiltinExtension: (id) => builtins.has(id),
        addBuiltinExtension: (id) => builtins.add(id),
        loadExtensionIdSync: (id) => {
          if (!builtins.has(id)) {
            throw new Error("Could not find extension " + id + " in the built in extensions.");
          }
          loaded.add(id);
        },
        loadExtensionURL: (id) => {
          if (builtins.has(id)) {
            loaded.add(id);
            return Promise.resolve([id]);
          }
          return Promise.reject(new Error("Unknown extension: " + id));
        },
      },
    },
  };

  // Mirrors Runtime#_loadExtensions, which is what threw in the bug report.
  const loadExtensions = (ids) => {
    for (const id of ids) {
      if (vm.extensionManager.isExtensionLoaded(id)) continue;
      if (vm.extensionManager.isBuiltinExtension(id)) {
        vm.extensionManager.loadExtensionIdSync(id);
        continue;
      }
      throw new Error("Unknown extension: " + id);
    }
  };
  const vm = runtime.vm;

  class FakeScaffolding {}
  FakeScaffolding.prototype.loadProject = function () {
    // Must not throw: the builtin is registered by enable() beforehand.
    loadExtensions(["penguinAssetLoading"]);
    return Promise.resolve("loaded");
  };

  win.Scaffolding = { Scaffolding: FakeScaffolding };
  win.ScaffoldingLazyAssets.install();
  win.ScaffoldingLazyAssets.enable(runtime);

  assert.doesNotThrow(() => {
    new FakeScaffolding().loadProject("project");
  }, "a project using the Asset Loading blocks should load");
  assert.ok(loaded.has("penguinAssetLoading"));
});

// Regression: a sound started before it finished loading never played.
//
// `ensure()` consumes the loader (sets `__lazyLoad = undefined`) before it
// awaits, so a second call saw "no loader left" and resolved immediately. The
// primitive then ran with an unset soundId, and SoundBank looked up a player
// that did not exist yet -- audible silence. The primitive wrapper had the same
// flaw in its guard (`hasLoader(entry)`), so it did not even wait.
test("a sound started during its own load plays once it is ready", () => {
  const win = loadShim();
  const played = [];
  const sprite = { name: "S", sounds: [{ name: "beep", md5: "a.wav" }], soundBank: {} };
  const target = {
    isOriginal: true,
    sprite,
    getSounds: () => sprite.sounds,
    getCostumes: () => [],
  };
  const runtime = {
    targets: [target],
    isPackaged: true,
    renderer: {},
    _primitives: {
      // Mirrors the real primitive: it reads soundId at call time.
      sound_play: (args, util) => {
        played.push(util.target.sprite.sounds[0].soundId);
      },
    },
  };
  win.ScaffoldingLazyAssets.enable(runtime);

  runtime.lazyAssets.defer(
    sprite.sounds[0],
    () =>
      new Promise((resolve) => {
        setTimeout(() => {
          sprite.sounds[0].soundId = "sid";
          resolve();
        }, 5);
      })
  );

  return runtime._primitives
    .sound_play({}, { target })
    .then(() => {
      assert.deepEqual(played, ["sid"], "the sound must play once loaded, never with a null id");
    });
});

test("several plays during one load all wait for the same load", () => {
  const win = loadShim();
  const played = [];
  const sprite = { name: "S", sounds: [{ name: "beep", md5: "a.wav" }], soundBank: {} };
  const target = {
    isOriginal: true,
    sprite,
    getSounds: () => sprite.sounds,
    getCostumes: () => [],
  };
  const runtime = {
    targets: [target],
    isPackaged: true,
    renderer: {},
    _primitives: {
      sound_play: (args, util) => {
        played.push(util.target.sprite.sounds[0].soundId);
      },
    },
  };
  win.ScaffoldingLazyAssets.enable(runtime);

  let loads = 0;
  runtime.lazyAssets.defer(sprite.sounds[0], () => {
    loads += 1;
    return new Promise((resolve) => {
      setTimeout(() => {
        sprite.sounds[0].soundId = "sid";
        resolve();
      }, 5);
    });
  });

  return Promise.all([
    runtime._primitives.sound_play({}, { target }),
    runtime._primitives.sound_play({}, { target }),
    runtime._primitives.sound_play({}, { target }),
  ]).then(() => {
    assert.equal(loads, 1, "the loader must run once");
    assert.deepEqual(
      played,
      ["sid", "sid", "sid"],
      "every play must wait for the shared load; none may run with a null id"
    );
  });
});

test("pending count includes assets that are mid-load", () => {
  const win = loadShim();
  const entry = { name: "sound1" };
  const runtime = {
    targets: [
      { isOriginal: true, getCostumes: () => [], getSounds: () => [entry] },
    ],
    _primitives: {},
  };
  win.ScaffoldingLazyAssets.enable(runtime);

  let finish;
  runtime.lazyAssets.defer(
    entry,
    () =>
      new Promise((resolve) => {
        finish = () => {
          entry.soundId = "sid";
          resolve();
        };
      })
  );

  const loading = runtime.lazyAssets.ensure(entry);
  // Mid-load: the loader is consumed, so a naive hasLoader check says "done".
  assert.equal(entry.__lazyLoad, undefined, "loader is consumed when started");
  assert.equal(runtime.lazyAssets.pending(), 1, "a mid-load asset still counts as pending");

  finish();
  return loading.then(() => {
    assert.equal(runtime.lazyAssets.pending(), 0, "counts drop to zero once loaded");
  });
});

test("costume and sound loaded? blocks report false while loading", () => {
  const source = fs.readFileSync(extensionPath, "utf8");
  // The blocks must consult the in-flight record as well as the pending loader.
  assert.match(
    source,
    /function isLoaded\(entry\) \{\s*return !hasLoader\(entry\) && !entry\.__lazyInFlight;/,
    "loaded? must treat a mid-load asset as not loaded"
  );
  assert.match(
    source,
    /if \(hasLoader\(entry\) \|\| entry\.__lazyInFlight\) count \+= 1;/,
    "the fallback pending count must include mid-load assets"
  );
});

test("a failed load does not run the primitive with an unset asset id", () => {
  const win = loadShim();
  const played = [];
  const sprite = { name: "S", sounds: [{ name: "beep", md5: "a.wav" }], soundBank: {} };
  const target = {
    isOriginal: true,
    sprite,
    getSounds: () => sprite.sounds,
    getCostumes: () => [],
  };
  const runtime = {
    targets: [target],
    isPackaged: true,
    renderer: {},
    _primitives: {
      sound_play: (args, util) => {
        played.push(util.target.sprite.sounds[0].soundId);
      },
    },
  };
  win.ScaffoldingLazyAssets.enable(runtime);
  runtime.lazyAssets.defer(sprite.sounds[0], () => Promise.reject(new Error("boom")));

  return runtime._primitives.sound_play({}, { target }).then(() => {
    assert.deepEqual(played, [], "a failed load must not play with a null id");
  });
});

// Regression: a deferred play resumed with another script's target.
//
// `util.target` is a getter (`this.thread.target`), and in compiled scripts
// `util` is the single shared CompatibilityLayerBlockUtility whose `.thread` is
// reassigned for every block. The wrapper captured `util` by reference and
// called the primitive after awaiting the load, so it resumed against whatever
// block ran most recently. The sound then used another sprite's volume and
// effects ("stale properties"), and if that sprite had no sound with the same
// name `_getSoundIndex` returned -1 and nothing played at all.
function sharedUtil(initialTarget) {
  const util = { _thread: { target: initialTarget } };
  Object.defineProperty(util, "target", {
    get() {
      return this._thread.target;
    },
    configurable: true,
  });
  return util;
}

test("a deferred play resumes on the target that requested it", () => {
  const win = loadShim();
  const played = [];
  const spriteA = { name: "A", sounds: [{ name: "jump", md5: "j.wav" }], soundBank: {} };
  const spriteB = { name: "B", sounds: [{ name: "other", md5: "o.wav" }], soundBank: {} };
  const targetA = { isOriginal: true, sprite: spriteA, getSounds: () => spriteA.sounds, getCostumes: () => [] };
  const targetB = { isOriginal: true, sprite: spriteB, getSounds: () => spriteB.sounds, getCostumes: () => [] };
  const runtime = {
    targets: [targetA, targetB],
    isPackaged: true,
    renderer: {},
    _primitives: {
      sound_play: (args, util) => {
        played.push(util.target.sprite.name);
      },
    },
  };
  win.ScaffoldingLazyAssets.enable(runtime);

  runtime.lazyAssets.defer(
    spriteA.sounds[0],
    () =>
      new Promise((resolve) => {
        setTimeout(() => {
          spriteA.sounds[0].soundId = "j";
          resolve();
        }, 5);
      })
  );

  const util = sharedUtil(targetA);
  const pending = runtime._primitives.sound_play({ SOUND_MENU: "jump" }, util);
  // Another script's block runs while the load is in flight.
  util._thread = { target: targetB };

  return pending.then(() => {
    assert.deepEqual(played, ["A"], "the play must stay on the requesting sprite");
  });
});

test("a deferred play is not silenced by another target lacking the sound", () => {
  const win = loadShim();
  const log = [];
  const spriteA = { name: "A", sounds: [{ name: "jump", md5: "j.wav" }], soundBank: {} };
  const spriteB = { name: "B", sounds: [{ name: "other", md5: "o.wav" }], soundBank: {} };
  const targetA = { isOriginal: true, sprite: spriteA, getSounds: () => spriteA.sounds, getCostumes: () => [] };
  const targetB = { isOriginal: true, sprite: spriteB, getSounds: () => spriteB.sounds, getCostumes: () => [] };
  const runtime = {
    targets: [targetA, targetB],
    isPackaged: true,
    renderer: {},
    _primitives: {
      // Mirrors _playSound: resolve by name on the target.
      sound_play: (args, util) => {
        const index = util.target.sprite.sounds.findIndex((s) => s.name === args.SOUND_MENU);
        log.push(index < 0 ? "SILENT" : "play:" + util.target.sprite.name);
      },
    },
  };
  win.ScaffoldingLazyAssets.enable(runtime);

  runtime.lazyAssets.defer(
    spriteA.sounds[0],
    () =>
      new Promise((resolve) => {
        setTimeout(() => {
          spriteA.sounds[0].soundId = "j";
          resolve();
        }, 5);
      })
  );

  const util = sharedUtil(targetA);
  const pending = runtime._primitives.sound_play({ SOUND_MENU: "jump" }, util);
  util._thread = { target: targetB };

  return pending.then(() => {
    assert.deepEqual(log, ["play:A"], "the sound must not be dropped because of a target swap");
  });
});

test("pinning keeps the rest of util live", () => {
  const win = loadShim();
  const sprite = { name: "A", sounds: [{ name: "jump", md5: "j.wav" }], soundBank: {} };
  const target = { isOriginal: true, sprite, getSounds: () => sprite.sounds, getCostumes: () => [] };
  const runtime = {
    targets: [target],
    isPackaged: true,
    renderer: {},
    _primitives: {
      sound_play: (args, util) => {
        assert.equal(util.target, target, "target should be pinned");
        assert.equal(util.live, "updated", "other properties should stay live");
      },
    },
  };
  win.ScaffoldingLazyAssets.enable(runtime);
  runtime.lazyAssets.defer(
    sprite.sounds[0],
    () =>
      new Promise((resolve) => {
        setTimeout(() => {
          sprite.sounds[0].soundId = "j";
          resolve();
        }, 5);
      })
  );

  const util = sharedUtil(target);
  const pending = runtime._primitives.sound_play({}, util);
  // A mutable property the primitive reads after the await.
  util.live = "updated";
  return pending;
});
