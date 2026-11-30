/*
 * Asset Loading extension.
 *
 * Packaged projects load costumes and sounds lazily (see
 * build/packager-app/scaffolding/lazy-assets.js). An asset that has not been
 * used yet is fetched and decoded the first time something asks for it, which
 * is normally invisible but can cost a frame. These blocks let a project pay
 * that cost up front where it matters - for example preloading a sound before
 * triggering it so playback starts with no delay.
 *
 * In the editor nothing is deferred, so the "loaded?" blocks report true and
 * the preload blocks resolve immediately. Projects therefore behave the same in
 * both environments.
 *
 * Two ways to use it:
 *  - As a normal extension script (loaded by the editor or a packaged project):
 *    the global `Scratch` object is present and it self-registers.
 *  - As a builtin editor extension: the editor calls
 *    `window.PenguinAssetLoading.create(runtime)` and registers the instance.
 *
 * Keep this dependency free: no imports, no build step.
 */
(function () {
  "use strict";

  var EXTENSION_ID = "penguinAssetLoading";

  function createExtension(runtime) {
    var BlockType = {
      COMMAND: "command",
      BOOLEAN: "Boolean",
      REPORTER: "reporter",
    };
    var ArgumentType = { STRING: "string" };

    function runtimeOf() {
      if (runtime) return runtime;
      if (typeof Scratch !== "undefined" && Scratch.vm) return Scratch.vm.runtime;
      return null;
    }

    // The packaged runtime installs this hook. Its absence means the editor,
    // where every asset is already loaded.
    function lazy() {
      var rt = runtimeOf();
      return rt && rt.lazyAssets ? rt.lazyAssets : null;
    }

    function hasLoader(entry) {
      return Boolean(entry && typeof entry.__lazyLoad === "function");
    }

    function targetsOf() {
      var rt = runtimeOf();
      return (rt && rt.targets) || [];
    }

    function originals() {
      return targetsOf().filter(function (target) {
        return target && target.isOriginal;
      });
    }

    function nameOf(value) {
      if (value === undefined || value === null) return "";
      return String(value);
    }

    function findCostume(target, name) {
      if (!target || typeof target.getCostumes !== "function") return null;
      var costumes = target.getCostumes() || [];
      var text = nameOf(name);
      for (var i = 0; i < costumes.length; i += 1) {
        if (costumes[i] && String(costumes[i].name) === text) return costumes[i];
      }
      var index = Number(text);
      if (Number.isFinite(index) && index >= 1 && index <= costumes.length) {
        return costumes[index - 1];
      }
      return null;
    }

    function findSound(target, name) {
      if (!target || typeof target.getSounds !== "function") return null;
      var sounds = target.getSounds() || [];
      var text = nameOf(name);
      for (var i = 0; i < sounds.length; i += 1) {
        if (sounds[i] && String(sounds[i].name) === text) return sounds[i];
      }
      var index = Number(text);
      if (Number.isFinite(index) && index >= 1 && index <= sounds.length) {
        return sounds[index - 1];
      }
      return null;
    }

    function findSprite(name) {
      var text = nameOf(name);
      return (
        originals().filter(function (target) {
          return target.sprite && String(target.sprite.name) === text;
        })[0] || null
      );
    }

    function entriesOf(target) {
      var entries = [];
      if (!target) return entries;
      if (typeof target.getCostumes === "function") {
        entries = entries.concat(target.getCostumes() || []);
      }
      if (typeof target.getSounds === "function") {
        entries = entries.concat(target.getSounds() || []);
      }
      return entries;
    }

    function preloadEntry(entry) {
      if (!entry) return Promise.resolve();
      var hook = lazy();
      if (hook && typeof hook.ensure === "function") {
        return Promise.resolve(hook.ensure(entry)).then(
          function () {},
          function () {}
        );
      }
      return Promise.resolve();
    }

    function preloadTarget(target) {
      return Promise.all(entriesOf(target).map(preloadEntry));
    }

    function countPending() {
      var hook = lazy();
      if (hook && typeof hook.pending === "function") return hook.pending();
      var count = 0;
      originals().forEach(function (target) {
        entriesOf(target).forEach(function (entry) {
          // Deferred *or* mid-load: a mid-load asset has no loader left but is
          // not usable yet, so it still counts as pending.
          if (hasLoader(entry) || entry.__lazyInFlight) count += 1;
        });
      });
      return count;
    }

    function currentTarget(util) {
      if (util && util.target) return util.target;
      var rt = runtimeOf();
      if (!rt) return null;
      if (typeof rt.getEditingTarget === "function") return rt.getEditingTarget();
      return originals()[0] || null;
    }

    function costumeNames() {
      var target = currentTarget();
      var names = (target && target.getCostumes ? target.getCostumes() : [])
        .map(function (costume) {
          return String(costume.name);
        })
        .filter(Boolean);
      return names.length ? names : [""];
    }

    function soundNames() {
      var target = currentTarget();
      var names = (target && target.getSounds ? target.getSounds() : [])
        .map(function (sound) {
          return String(sound.name);
        })
        .filter(Boolean);
      return names.length ? names : [""];
    }

    function spriteNames() {
      var names = originals()
        .filter(function (target) {
          return !target.isStage && target.sprite;
        })
        .map(function (target) {
          return String(target.sprite.name);
        })
        .filter(Boolean);
      return names.length ? names : [""];
    }

    function Extension() {
      this.runtime = runtimeOf();
    }

    Extension.prototype.getInfo = function () {
      return {
        id: EXTENSION_ID,
        name: "Asset Loading",
        color1: "#4C97FF",
        color2: "#3373CC",
        color3: "#2E64AD",
        blocks: [
          {
            opcode: "preloadAll",
            blockType: BlockType.COMMAND,
            text: "preload every costume and sound",
          },
          {
            opcode: "preloadCostume",
            blockType: BlockType.COMMAND,
            text: "preload costume [NAME]",
            arguments: {
              NAME: { type: ArgumentType.STRING, defaultValue: "costume1" },
            },
          },
          {
            opcode: "preloadSound",
            blockType: BlockType.COMMAND,
            text: "preload sound [NAME]",
            arguments: {
              NAME: { type: ArgumentType.STRING, defaultValue: "sound1" },
            },
          },
          {
            opcode: "preloadSprite",
            blockType: BlockType.COMMAND,
            text: "preload all assets of [SPRITE]",
            arguments: {
              SPRITE: { type: ArgumentType.STRING, defaultValue: "Sprite1" },
            },
          },
          "---",
          {
            opcode: "costumeLoaded",
            blockType: BlockType.BOOLEAN,
            text: "costume [NAME] loaded?",
            arguments: {
              NAME: { type: ArgumentType.STRING, defaultValue: "costume1" },
            },
          },
          {
            opcode: "soundLoaded",
            blockType: BlockType.BOOLEAN,
            text: "sound [NAME] loaded?",
            arguments: {
              NAME: { type: ArgumentType.STRING, defaultValue: "sound1" },
            },
          },
          {
            opcode: "assetsLoading",
            blockType: BlockType.REPORTER,
            text: "assets still loading",
          },
          {
            opcode: "allLoaded",
            blockType: BlockType.BOOLEAN,
            text: "all assets loaded?",
          },
          "---",
          {
            opcode: "waitForAssets",
            blockType: BlockType.COMMAND,
            text: "wait until all assets are loaded",
          },
        ],
        menus: {
          COSTUME: { acceptReporters: true, items: costumeNames },
          SOUND: { acceptReporters: true, items: soundNames },
          SPRITE: { acceptReporters: true, items: spriteNames },
        },
      };
    };

    Extension.prototype.preloadAll = function () {
      return Promise.all(originals().map(preloadTarget)).then(function () {});
    };

    Extension.prototype.preloadCostume = function (args, util) {
      var target = currentTarget(util);
      return preloadEntry(findCostume(target, args.NAME));
    };

    Extension.prototype.preloadSound = function (args, util) {
      var target = currentTarget(util);
      return preloadEntry(findSound(target, args.NAME));
    };

    Extension.prototype.preloadSprite = function (args) {
      var target = findSprite(args.SPRITE);
      if (!target) return Promise.resolve();
      return preloadTarget(target).then(function () {});
    };

    // An asset that is mid-load has no loader left but is not ready yet, so
    // "loaded?" must also treat the in-flight record as not-loaded. Otherwise
    // the block reports true while the asset is still arriving and a script
    // stops waiting too early.
    function isLoaded(entry) {
      return !hasLoader(entry) && !entry.__lazyInFlight;
    }

    Extension.prototype.costumeLoaded = function (args, util) {
      var target = currentTarget(util);
      var entry = findCostume(target, args.NAME);
      if (!entry) return false;
      return isLoaded(entry);
    };

    Extension.prototype.soundLoaded = function (args, util) {
      var target = currentTarget(util);
      var entry = findSound(target, args.NAME);
      if (!entry) return false;
      return isLoaded(entry);
    };

    Extension.prototype.assetsLoading = function () {
      return countPending();
    };

    Extension.prototype.allLoaded = function () {
      return countPending() === 0;
    };

    // Loads everything that is still deferred and resolves once finished. This
    // is the block to use before a synced sequence (a cutscene, a music-driven
    // game) where a mid-run hitch would be noticeable.
    Extension.prototype.waitForAssets = function () {
      return this.preloadAll();
    };

    return Extension;
  }

  // Factory used by the editor to register this as a builtin extension.
  try {
    window.PenguinAssetLoading = {
      id: EXTENSION_ID,
      create: function (runtime) {
        var Extension = createExtension(runtime);
        return new Extension();
      },
    };
  } catch (error) {
    // Non-browser environment: nothing to expose.
  }

  // Self-register when loaded as an extension script (packaged project or the
  // editor's extension manager), but never double-register.
  if (typeof Scratch === "undefined" || !Scratch.extensions) return;
  if (typeof Scratch.extensions.register !== "function") return;
  if (
    typeof Scratch.extensions.isExtensionLoaded === "function" &&
    Scratch.extensions.isExtensionLoaded(EXTENSION_ID)
  ) {
    return;
  }

  var Extension = createExtension(null);
  Scratch.extensions.register(new Extension());
})();
