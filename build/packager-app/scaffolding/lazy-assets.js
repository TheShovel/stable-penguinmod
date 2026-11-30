/*
 * Lazy asset loading for packaged projects.
 *
 * A packaged project normally fetches and decodes every costume and sound
 * before the first frame. Projects with hundreds of assets therefore spend
 * seconds in loading and hold all decoded data in memory at once. This shim
 * keeps each asset's metadata (name, id, rotation centre, size, sample rate)
 * but defers the expensive part - fetching bytes, building renderer skins and
 * decoding audio - until the asset is actually used.
 *
 * Packaged only. The editor keeps loading everything up front so the sprite
 * pane, thumbnails and blocks behave exactly as before.
 *
 * If an asset is used before it is ready, the shim starts loading it and
 * applies it when it arrives, so nothing breaks - a costume may just appear a
 * frame or two late, which is what Scratch already does while assets load.
 * Scripts that cannot tolerate that latency can use the bundled "Asset
 * Loading" extension to preload specific assets or everything.
 *
 * This file is inlined into scaffolding-min.js / scaffolding-full.js by
 * tools/patch-lazy-assets.js. It is appended outside the webpack module graph,
 * so it depends only on globals and on the runtime's public-ish surface.
 */
(function () {
  "use strict";

  if (typeof window === "undefined") return;
  if (window.ScaffoldingLazyAssets) return;

  var VERSION = 1;
  var COSTUME_OPS = [
    "looks_switchcostumeto",
    "looks_nextcostume",
    "looks_costumenumbername",
  ];
  var SOUND_OPS = [
    "sound_play",
    "sound_playuntildone",
    "sound_playfromstart",
    "sound_seteffectto",
    "sound_changeeffectby",
    "sound_setvolumeto",
    "sound_changevolumeby",
    "sound_stopallsounds",
  ];

  function noop() {}

  function isThenable(value) {
    return value && typeof value.then === "function";
  }

  function hasLoader(entry) {
    return Boolean(entry && typeof entry.__lazyLoad === "function");
  }

  function createState(runtime) {
    return {
      runtime: runtime,
      enabled: true,
      pending: 0,
      waiting: [],
      // Called once when every deferred asset has been read, so the caller can
      // release the project archive (in the single-file HTML build the archive
      // is the only copy of the assets).
      releaseSource: null,
      pendingDeferred: 0,
    };
  }

  // ── Loading ───────────────────────────────────────────────────────────────

  function settle(state) {
    if (state.pending > 0) return;
    var waiters = state.waiting.slice();
    state.waiting.length = 0;
    waiters.forEach(function (resolve) {
      resolve();
    });
  }

  function whenIdle(state) {
    if (!state || state.pending === 0) return Promise.resolve();
    return new Promise(function (resolve) {
      state.waiting.push(resolve);
    });
  }

  function track(state, promise) {
    state.pending += 1;
    var done = function (value) {
      state.pending -= 1;
      settle(state);
      return value;
    };
    var failed = function (error) {
      state.pending -= 1;
      settle(state);
      throw error;
    };
    return promise.then(done, failed);
  }

  // ── Loading ───────────────────────────────────────────────────────────────

  /**
   * Marks an asset entry as deferred. The loader closure is provided by the
   * deserializer, which owns the knowledge of how to build the skin or sound
   * player for that kind of asset.
   */
  function defer(state, entry, loader) {
    if (!entry || typeof loader !== "function") return entry;
    try {
      Object.defineProperty(entry, "__lazyLoad", {
        value: loader,
        writable: true,
        configurable: true,
        enumerable: false,
      });
      Object.defineProperty(entry, "__lazyState", {
        value: state,
        writable: true,
        configurable: true,
        enumerable: false,
      });
      state.pendingDeferred += 1;
    } catch (error) {
      // Frozen entry: load it immediately so it still works.
      try {
        loader();
      } catch (ignored) {
        noop();
      }
    }
    return entry;
  }

  /**
   * Loads one asset if it is still deferred. Safe to call repeatedly.
   *
   * Concurrent calls must share the same in-flight promise. The loader is
   * consumed (set to undefined) before it is awaited, so without a
   * per-entry record of the running load a second caller sees "no loader left"
   * and resolves immediately -- while `soundId`/`skinId` are still unset. That
   * made a sound started during its own load play silently. Keeping the
   * in-flight promise on the entry means every caller waits for the same
   * completion.
   */
  function ensure(state, entry) {
    if (!entry) return Promise.resolve(entry);
    // Already loading: join the existing load rather than resolving early.
    if (entry.__lazyInFlight) return entry.__lazyInFlight;
    if (!hasLoader(entry)) return Promise.resolve(entry);
    var loader = entry.__lazyLoad;
    entry.__lazyLoad = undefined;
    var started;
    try {
      started = loader();
    } catch (error) {
      consumeDeferred(state);
      return Promise.reject(error);
    }
    var promise = isThenable(started) ? started : Promise.resolve(started);
    var tracked = track(state, promise).then(
      function (value) {
        consumeDeferred(state);
        clearInFlight(entry);
        return value || entry;
      },
      function (error) {
        consumeDeferred(state);
        clearInFlight(entry);
        throw error;
      }
    );
    setInFlight(entry, tracked);
    return tracked;
  }

  // The in-flight promise is stored non-enumerably so it never shows up in
  // property dumps or serialization of costume/sound metadata.
  function setInFlight(entry, promise) {
    try {
      Object.defineProperty(entry, "__lazyInFlight", {
        value: promise,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    } catch (error) {
      // Frozen entry: nothing to record, and nothing to join.
      noop();
    }
  }

  function clearInFlight(entry) {
    try {
      entry.__lazyInFlight = undefined;
    } catch (error) {
      noop();
    }
  }

  /**
   * One fewer deferred asset remains. When the last one is read, release the
   * project archive (or whatever the caller registered) so its memory can be
   * reclaimed. Loading errors count too, otherwise a broken asset would keep
   * the archive alive forever.
   */
  function consumeDeferred(state) {
    if (state.pendingDeferred > 0) state.pendingDeferred -= 1;
    if (state.pendingDeferred > 0) return;
    var release = state.releaseSource;
    state.releaseSource = null;
    if (release) {
      try {
        release();
      } catch (error) {
        noop();
      }
    }
  }

  /**
   * How many assets are not usable yet. An asset counts while it is still
   * deferred *and* while its load is in flight -- a mid-load asset has no
   * loader left but is not ready, and counting only deferred assets made the
   * "assets still loading" / "all assets loaded?" blocks report done early.
   */
  function isPendingAsset(item) {
    return Boolean(item && (hasLoader(item) || item.__lazyInFlight));
  }

  function pendingCount(runtime) {
    var total = 0;
    var seen = new Set();
    ((runtime && runtime.targets) || []).forEach(function (target) {
      if (!target) return;
      (target.getCostumes ? target.getCostumes() : []).forEach(function (item) {
        if (isPendingAsset(item) && !seen.has(item)) {
          seen.add(item);
          total += 1;
        }
      });
      (target.getSounds ? target.getSounds() : []).forEach(function (item) {
        if (isPendingAsset(item) && !seen.has(item)) {
          seen.add(item);
          total += 1;
        }
      });
    });
    return total;
  }

  // ── Lookups used by the wrapped primitives ────────────────────────────────

  function costumeIndexByName(target, name) {
    var costumes = (target && target.getCostumes ? target.getCostumes() : []) || [];
    var text = String(name === undefined || name === null ? "" : name);
    for (var i = 0; i < costumes.length; i += 1) {
      if (costumes[i] && costumes[i].name === text) return i;
    }
    var index = Number(text);
    if (Number.isFinite(index) && index >= 1 && index <= costumes.length) {
      return index - 1;
    }
    return -1;
  }

  function costumeForRequest(target, args) {
    if (!target) return null;
    var costumes = target.getCostumes ? target.getCostumes() : [];
    if (!costumes.length) return null;
    var name = args ? args.COSTUME : undefined;
    if (name === undefined || name === null || name === "") {
      return costumes[target.currentCostume] || costumes[0];
    }
    var index = costumeIndexByName(target, name);
    if (index >= 0) return costumes[index];
    var text = String(name).toLowerCase();
    if (text === "next costume") {
      return costumes[(target.currentCostume + 1) % costumes.length];
    }
    if (text === "previous costume") {
      return costumes[(target.currentCostume - 1 + costumes.length) % costumes.length];
    }
    return null;
  }

  function soundForRequest(target, args) {
    if (!target) return null;
    var sounds = (target.getSounds ? target.getSounds() : []) || [];
    if (!sounds.length) return null;
    var name = args ? args.SOUND_MENU : undefined;
    if (name === undefined || name === null || name === "") return sounds[0];
    var text = String(name);
    for (var i = 0; i < sounds.length; i += 1) {
      if (sounds[i] && sounds[i].name === text) return sounds[i];
    }
    var index = Number(text);
    if (Number.isFinite(index) && index >= 1 && index <= sounds.length) {
      return sounds[index - 1];
    }
    return null;
  }

  // ── Primitive wrappers ────────────────────────────────────────────────────

  /**
   * Swap `util` for a copy that pins the target captured at call time.
   *
   * `util.target` is a getter (`this.thread.target`), and in compiled scripts
   * `util` is the single shared CompatibilityLayerBlockUtility whose `.thread`
   * is reassigned for every block that runs. Deferring the primitive and then
   * calling it with the original `util` therefore resumes against whatever
   * block ran most recently: the sound plays with another target's effects and
   * volume, which is what made audio sound like it had stale properties, or
   * like several sounds were fighting.
   *
   * Everything else on `util` must stay live (the sequencer, branch state), so
   * this copies the object and redefines only `target`.
   */
  function pinTarget(util, target) {
    if (!util || !target) return util;
    var pinned = Object.create(util);
    Object.defineProperty(pinned, "target", {
      value: target,
      writable: true,
      configurable: true,
      enumerable: true,
    });
    return pinned;
  }

  function wrapPrimitive(runtime, state, opcode, resolveAsset) {
    var primitives = runtime && runtime._primitives;
    if (!primitives || typeof primitives[opcode] !== "function") return;
    var original = primitives[opcode];
    if (original.__lazyWrapped) return;
    var wrapped = function (args, util) {
      var target = util && util.target;
      var entry = resolveAsset(target, args);
      // `hasLoader` is false once a load has started (the loader is consumed
      // before it is awaited), so it cannot be used to decide whether to wait.
      // Checking the in-flight record as well is what makes a sound started
      // during its own load play once loading finishes instead of silently
      // doing nothing.
      var pending = entry && (hasLoader(entry) || entry.__lazyInFlight);
      if (!pending) return original.apply(this, arguments);
      var self = this;
      // Pin the target now: after the await, the shared util belongs to some
      // other thread and util.target would resolve to the wrong sprite.
      var args0 = args;
      var pinnedUtil = pinTarget(util, target);
      // Start loading, then run the primitive once the asset is ready so the
      // first play or switch is not silently dropped.
      return ensure(state, entry).then(
        function () {
          return original.call(self, args0, pinnedUtil);
        },
        function () {
          // Loading failed. Running the primitive now would use an unset
          // soundId/skinId: `SoundBank#getSoundPlayer` returns undefined for a
          // missing id and the following `player.stop()` throws. Resolve
          // instead so the script continues and the failure stays a load error
          // rather than turning into a confusing runtime exception.
          return undefined;
        }
      );
    };
    wrapped.__lazyWrapped = true;
    wrapped.__lazyOriginal = original;
    primitives[opcode] = wrapped;
  }

  function hookPrimitives(state) {
    var runtime = state.runtime;
    SOUND_OPS.forEach(function (opcode) {
      wrapPrimitive(runtime, state, opcode, function (target, args) {
        if (opcode === "sound_stopallsounds") return null;
        return soundForRequest(target, args);
      });
    });
    COSTUME_OPS.forEach(function (opcode) {
      if (opcode === "looks_costumenumbername") return;
      wrapPrimitive(runtime, state, opcode, function (target, args) {
        return costumeForRequest(target, args);
      });
    });
  }

  /**
   * The bundled "text" extension ships 14 blocks marked "(NOT USABLE YET)" and
   * `hideFromPalette`, but never implements them. The VM warns for every
   * declared-but-missing block function, which floods the console with 14
   * warnings x 4 (one per menu refresh) about blocks the project may not even
   * use. Those warnings are noise from an upstream placeholder, so filter just
   * that message and leave every other warning intact.
   */
  var SUPPRESSED_WARN = "Could not find extension block function called";
  var PLACEHOLDER_FUNCS = [
    "startAnimate",
    "animateUntilDone",
    "isAnimating",
    "getAnimateDuration",
    "setAnimateDuration",
    "resetAnimateDuration",
    "getTypeDelay",
    "setTypeDelay",
    "resetTypeDelay",
    "getTextAttribute",
    "getLines",
    "setAlignment",
    "setWidthValue",
    "resetWidth",
  ];

  function silencePlaceholderWarnings() {
    if (typeof console === "undefined" || console.__lazyPatched) return;
    var originalWarn = console.warn;
    if (typeof originalWarn !== "function") return;
    console.warn = function () {
      try {
        var first = arguments[0];
        if (typeof first === "string" && first.indexOf(SUPPRESSED_WARN) !== -1) {
          var text = "";
          for (var i = 0; i < arguments.length; i += 1) {
            text += String(arguments[i]) + " ";
          }
          for (var j = 0; j < PLACEHOLDER_FUNCS.length; j += 1) {
            if (text.indexOf(PLACEHOLDER_FUNCS[j]) !== -1) return;
          }
        }
      } catch (error) {
        // Fall through to the real warn.
      }
      return originalWarn.apply(console, arguments);
    };
    console.__lazyPatched = true;
  }

  /**
   * A deferred costume has no skin yet, so `skinId` is null. The renderer's
   * `updateDrawableSkinId` assigns `this._allSkins[skinId]`, which is
   * `undefined` when the skin is missing - and both the transform maths (which
   * only guards `!== null`) and the draw path break on that.
   *
   * Assigning `null` instead makes the drawable behave exactly like a freshly
   * created one: the transform maths skips the rotation-centre step and
   * `_drawThese` skips the drawable entirely (`if (!drawable.skin) continue`).
   * The sprite therefore is not rendered until its skin has loaded, and appears
   * as soon as it has.
   */
  function hookRenderer(state) {
    var renderer = state.runtime && state.runtime.renderer;
    if (!renderer || typeof renderer.updateDrawableSkinId !== "function") return;
    if (renderer.updateDrawableSkinId.__lazyWrapped) return;
    var original = renderer.updateDrawableSkinId;
    renderer.updateDrawableSkinId = function (drawableID, skinId) {
      var skins = this._allSkins;
      var skin = null;
      try {
        skin = skins ? skins[skinId] : null;
      } catch (error) {
        skin = null;
      }
      if (!skin) {
        // Not loaded yet: hide the drawable rather than handing it an
        // undefined skin.
        var drawable = this._allDrawables && this._allDrawables[drawableID];
        if (drawable) {
          drawable.skin = null;
          if (typeof drawable.setTransformDirty === "function") {
            drawable.setTransformDirty();
          }
          this.dirty = true;
        }
        return;
      }
      return original.call(this, drawableID, skinId);
    };
    renderer.updateDrawableSkinId.__lazyWrapped = true;
  }

  /**
   * `setCostume` is called directly by the renderer path and by clones, so it
   * needs the same treatment. It cannot await, so it starts the load and
   * re-applies the costume if the target still wants it when it arrives.
   */
  function hookSetCostume(state) {
    var runtime = state.runtime;
    var sample = null;
    try {
      sample = (runtime.targets || []).find(function (target) {
        return target && typeof target.setCostume === "function";
      });
    } catch (error) {
      sample = null;
    }
    if (!sample) return;
    var proto = Object.getPrototypeOf(sample);
    if (!proto || typeof proto.setCostume !== "function" || proto.setCostume.__lazyWrapped) {
      return;
    }
    var original = proto.setCostume;
    proto.setCostume = function (index) {
      var self = this;
      var costumes = self.getCostumes ? self.getCostumes() : [];
      // Resolve the same slot the original will use so the right asset loads.
      var resolved = index;
      if (resolved === Infinity || resolved === -Infinity || !resolved) resolved = 0;
      resolved = Math.round(resolved);
      if (costumes.length) {
        var len = costumes.length;
        resolved = ((resolved % len) + len) % len;
      }
      var pending = costumes[resolved];
      // A costume that is mid-load has no loader left but is still in flight,
      // so it must be treated as pending here too, exactly like the primitive
      // wrappers. Otherwise the second switch to a loading costume skips the
      // wait and shows the wrong skin.
      if (!pending || !(hasLoader(pending) || pending.__lazyInFlight)) {
        return original.call(self, index);
      }

      // The costume is deferred: select it immediately (so `currentCostume`,
      // blocks and the sprite pane are correct) and start loading. The
      // renderer guard keeps the drawable hidden until the skin exists, then
      // this re-applies the costume so it appears.
      var result = original.call(self, index);
      ensure(state, pending)
        .then(function () {
          if (self.currentCostume !== resolved) return;
          try {
            original.call(self, resolved);
          } catch (error) {
            noop();
          }
          if (self.runtime && self.runtime.requestRedraw) {
            self.runtime.requestRedraw();
          }
        })
        .catch(noop);
      return result;
    };
    proto.setCostume.__lazyWrapped = true;
  }

  // ── Asset Loading extension ───────────────────────────────────────────────
  // The extension implementation lives in build/ai/extensions/asset-loading.js
  // and is inlined into this bundle by tools/patch-lazy-assets.js, so both the
  // editor and packaged projects run exactly the same blocks.
  //
  // Registration must happen *before* deserialization, not after it. A project
  // that uses these blocks lists `penguinAssetLoading` in its extension ids, and
  // Runtime#installTargets resolves those ids through
  // ExtensionManager#isBuiltinExtension while loading. Registering in the
  // loadProject continuation is too late: the lookup fails first and the load
  // throws "Unknown extension: penguinAssetLoading".
  //
  // The extension cannot self-register either: its `Scratch.extensions` global is
  // only created while an unsandboxed extension is being loaded, so in a packaged
  // runtime the check at the bottom of asset-loading.js returns early.
  function registerBuiltinExtension(state) {
    var runtime = state.runtime;
    var vm = (runtime && runtime.vm) || (typeof window !== "undefined" ? window.vm : null);
    var factory = typeof window !== "undefined" ? window.PenguinAssetLoading : null;
    if (!vm || !vm.extensionManager || !factory) return false;
    var manager = vm.extensionManager;
    try {
      if (
        typeof manager.isExtensionLoaded === "function" &&
        manager.isExtensionLoaded(factory.id)
      ) {
        state.extensionRegistered = true;
        return true;
      }
      // addBuiltinExtension only records the constructor; it does not load the
      // extension or touch the running project. That makes it safe to call
      // before deserialization, and it is what lets installTargets recognise
      // the id.
      manager.addBuiltinExtension(factory.id, function () {
        return factory.create(runtime);
      });
      state.extensionRegistered = true;
      return true;
    } catch (error) {
      return false;
    }
  }

  function loadRegisteredExtension(state) {
    var runtime = state.runtime;
    var vm = (runtime && runtime.vm) || (typeof window !== "undefined" ? window.vm : null);
    var factory = typeof window !== "undefined" ? window.PenguinAssetLoading : null;
    if (!vm || !vm.extensionManager || !factory) return Promise.resolve(false);
    var manager = vm.extensionManager;
    try {
      if (
        typeof manager.isExtensionLoaded === "function" &&
        manager.isExtensionLoaded(factory.id)
      ) {
        return Promise.resolve(true);
      }
      // Loading the id synchronously cannot fail now that it is registered as a
      // builtin, and it makes the blocks available to the project immediately.
      if (typeof manager.loadExtensionIdSync === "function") {
        manager.loadExtensionIdSync(factory.id);
        return Promise.resolve(true);
      }
      return Promise.resolve(manager.loadExtensionURL(factory.id))
        .then(function () {
          return true;
        })
        .catch(function () {
          return false;
        });
    } catch (error) {
      return Promise.resolve(false);
    }
  }

  // ── Public entry points ───────────────────────────────────────────────────

  function enable(runtime) {
    if (!runtime) return null;
    if (runtime.__lazyAssetsState) return runtime.__lazyAssetsState;
    var state = createState(runtime);
    runtime.__lazyAssetsState = state;
    runtime.lazyAssets = {
      version: VERSION,
      enabled: true,
      defer: function (entry, loader) {
        return defer(state, entry, loader);
      },
      ensure: function (entry) {
        return ensure(state, entry);
      },
      whenIdle: function () {
        return whenIdle(state);
      },
      pending: function () {
        return pendingCount(runtime);
      },
      // Registers a callback for when the last deferred asset has been read.
      // Fires immediately if nothing is deferred. Used to release the project
      // archive that the single-file HTML build stores assets in.
      retainSource: function (release) {
        if (typeof release !== "function") return;
        if (state.pendingDeferred === 0) {
          try {
            release();
          } catch (error) {
            noop();
          }
          return;
        }
        state.releaseSource = release;
      },
    };
    hookPrimitives(state);
    // Targets do not exist yet at enable() time (that is the point: assets are
    // deferred during deserialization). The class prototype is installed once
    // the project has produced its first target.
    state.hooksRetry = function () {
      if (state.costumeHooked) return;
      if (!(runtime.targets || []).length) return;
      hookSetCostume(state);
      state.costumeHooked = true;
    };
    // The renderer exists as soon as the runtime is set up, well before the
    // project is deserialized, so guard it immediately.
    hookRenderer(state);
    silencePlaceholderWarnings();
    // Register the builtin here, not after loadProject resolves: the project's
    // extension ids are resolved during deserialization.
    registerBuiltinExtension(state);
    state.hooksRetry();
    return state;
  }

  /**
   * Wraps Scaffolding#loadProject: lazy mode is enabled before deserialization
   * (that is where assets are enumerated) and only for packaged runtimes.
   */
  function install() {
    // The library is exported as a namespace: window.Scaffolding.Scaffolding.
    var namespace = window.Scaffolding;
    var Scaffolding =
      namespace && typeof namespace.Scaffolding === "function"
        ? namespace.Scaffolding
        : namespace;
    if (!Scaffolding || !Scaffolding.prototype) return false;
    var prototype = Scaffolding.prototype;
    if (prototype.__lazyAssetsInstalled) return true;
    prototype.__lazyAssetsInstalled = true;

    var originalLoad = prototype.loadProject;
    if (typeof originalLoad !== "function") return true;

    prototype.loadProject = function (data) {
      var runtime = this.vm && this.vm.runtime;
      var packaged = Boolean(runtime && runtime.isPackaged);
      var state = null;
      if (packaged) {
        try {
          state = enable(runtime);
        } catch (error) {
          state = null;
        }
      }
      if (!state) return originalLoad.apply(this, arguments);

      // Assert registration once more immediately before deserializing. enable()
      // already did this, but this wrapper is the last code to run before the
      // project's extension ids are resolved, so it covers the case where the
      // runtime was created before this shim installed.
      registerBuiltinExtension(state);

      var finish = function (value) {
        try {
          if (state.hooksRetry) state.hooksRetry();
        } catch (error) {
          noop();
        }
        try {
          loadRegisteredExtension(state);
        } catch (error) {
          noop();
        }
        return value;
      };
      var result = originalLoad.call(this, data);
      // The rejection path matters: a project that uses these blocks used to
      // fail during deserialization, and without this handler the extension was
      // never registered at all.
      return isThenable(result) ? result.then(finish, finish) : finish(result);
    };

    return true;
  }

  window.ScaffoldingLazyAssets = {
    version: VERSION,
    install: install,
    enable: enable,
  };

  install();
})();
