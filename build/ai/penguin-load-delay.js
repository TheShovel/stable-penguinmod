/*
 * Load-delay simulator for the editor.
 *
 * Packaged projects load costumes and sounds lazily, so the first frame after
 * the green flag can touch an asset that is not ready yet. That is hard to
 * reproduce in the editor, where everything is already loaded, so projects tend
 * to look fine here and then stutter or drop a sound when packaged.
 *
 * This adds a checkbox that, while ticked, makes every costume and sound wait
 * before it is usable on each green flag. It reuses the real lazy-asset shim
 * (build/packager-app/scaffolding/lazy-assets.js) rather than reimplementing
 * the behaviour, so what you test here is the same code path that ships.
 *
 * How it works: on the flag, each asset is marked deferred with a loader that
 * only waits. The shim's existing wrappers then hold the first play or costume
 * switch until that loader resolves. Nothing is unloaded or mutated, so turning
 * the toggle off restores instant access and the editor stays intact.
 *
 * Editor only. Packaged builds never load this file.
 */
(function () {
  "use strict";

  if (typeof window === "undefined") return;
  if (window.__penguinLoadDelayStarted) return;
  window.__penguinLoadDelayStarted = true;

  var STORAGE_KEY = "penguin:loadDelay";
  var DEFAULT_MS = 800;
  var MIN_MS = 0;
  var MAX_MS = 10000;

  var state = {
    enabled: false,
    delayMs: DEFAULT_MS,
    runtime: null,
    flagHooked: false,
  };

  var panel;
  var checkbox;
  var msInput;
  var statusEl;
  var button;
  var host;

  function noop() {}

  function clampMs(value) {
    var ms = Math.round(Number(value));
    if (!Number.isFinite(ms)) return DEFAULT_MS;
    if (ms < MIN_MS) return MIN_MS;
    if (ms > MAX_MS) return MAX_MS;
    return ms;
  }

  // ── Persistence ───────────────────────────────────────────────────────────
  // Remembered across reloads so a debugging session does not need it re-ticked
  // every time. Storage can throw (private mode, blocked cookies), hence try.

  function readSettings() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      var parsed = JSON.parse(raw);
      if (typeof parsed.enabled === "boolean") state.enabled = parsed.enabled;
      if (parsed.delayMs !== undefined) state.delayMs = clampMs(parsed.delayMs);
    } catch (error) {
      noop();
    }
  }

  function writeSettings() {
    try {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ enabled: state.enabled, delayMs: state.delayMs })
      );
    } catch (error) {
      noop();
    }
  }

  // ── Deferral ──────────────────────────────────────────────────────────────

  function shim() {
    return window.ScaffoldingLazyAssets;
  }

  function lazyApi(runtime) {
    return runtime && runtime.lazyAssets ? runtime.lazyAssets : null;
  }

  /** Every costume and sound of every original target. */
  function assetsOf(runtime) {
    var out = [];
    var targets = (runtime && runtime.targets) || [];
    for (var i = 0; i < targets.length; i += 1) {
      var target = targets[i];
      if (!target) continue;
      var costumes = target.getCostumes ? target.getCostumes() : [];
      for (var c = 0; c < costumes.length; c += 1) out.push(costumes[c]);
      var sounds = target.getSounds ? target.getSounds() : [];
      for (var s = 0; s < sounds.length; s += 1) out.push(sounds[s]);
    }
    return out;
  }

  function deferAll(runtime) {
    var api = shim();
    if (!api || typeof api.enable !== "function") return 0;
    var lazyState = api.enable(runtime);
    if (!lazyState) return 0;
    var lazy = lazyApi(runtime);
    if (!lazy || typeof lazy.defer !== "function") return 0;

    var assets = assetsOf(runtime);
    for (var i = 0; i < assets.length; i += 1) {
      var entry = assets[i];
      // Already deferred: leave the existing loader alone so repeated flag
      // presses do not stack waits.
      if (!entry || entry.__lazyLoad || entry.__lazyInFlight) continue;
      lazy.defer(entry, makeWaitLoader());
    }
    return assets.length;
  }

  // A loader that only waits. The asset itself is already loaded, so once this
  // resolves the primitive runs normally -- the point is the delay, not the
  // data.
  function makeWaitLoader() {
    return function () {
      return new Promise(function (resolve) {
        setTimeout(resolve, state.delayMs);
      });
    };
  }

  /** Drop every simulated deferral so access is instant again. */
  function clearDeferrals(runtime) {
    var targets = runtime || state.runtime;
    if (!targets) return;
    var assets = assetsOf(targets);
    for (var i = 0; i < assets.length; i += 1) {
      var entry = assets[i];
      if (!entry) continue;
      try {
        entry.__lazyLoad = undefined;
      } catch (error) {
        noop();
      }
    }
    // Reset the pending bookkeeping so the shim's counters do not drift. The
    // editor never registers a source release, so this only affects reporting.
    var lazyState = targets.__lazyAssetsState;
    if (lazyState) {
      lazyState.pendingDeferred = 0;
      lazyState.pending = 0;
      lazyState.waiting = [];
    }
  }

  // ── Flag hook ─────────────────────────────────────────────────────────────

  function attachTo(vm) {
    if (!vm || !vm.runtime) return false;
    var runtime = vm.runtime;
    state.runtime = runtime;
    if (state.flagHooked) return true;
    if (typeof runtime.on !== "function") return false;
    runtime.on("PROJECT_START", onProjectStart);
    state.flagHooked = true;
    return true;
  }

  function onProjectStart() {
    var runtime = state.runtime;
    if (!runtime) return;
    if (!state.enabled) {
      // Flag pressed with the toggle off: make sure nothing from a previous run
      // is still deferred.
      clearDeferrals(runtime);
      return;
    }
    var count = deferAll(runtime);
    updateStatus(count ? count + " assets delayed by " + state.delayMs + " ms" : "no assets found");
  }

  function updateStatus(text) {
    if (!statusEl) return;
    statusEl.textContent = text || "";
  }

  // ── UI ────────────────────────────────────────────────────────────────────
  //
  // The control is a real stage-header button, inserted next to the fullscreen
  // button, using the editor's own classes. The popover borrows the context
  // menu styling. Nothing floats over the workspace, so it sits in the UI the
  // same way the built-in controls do.

  // Text and surfaces use the same custom properties as the rest of the GUI so
  // the control follows the theme. Use --text-primary for text: --ui-primary is
  // a surface colour (rgb(17,17,17) in dark mode) and is unreadable as text.
  var STYLE = [
    "#penguin-load-delay-popover{",
    // Fixed rather than absolute: the GUI's flex wrapper sets overflow:hidden,
    // which clipped an absolutely positioned popover. Fixed positioning is not
    // clipped by ancestors, and the coordinates are set when it opens.
    "position:fixed;z-index:620;",
    "display:none;flex-direction:column;gap:6px;min-width:190px;",
    'font-family:"Helvetica Neue",Helvetica,Arial,sans-serif;font-size:0.75rem;line-height:1.35;',
    "padding:8px 10px;",
    "border:1px solid var(--ui-black-transparent,hsla(0,0%,0%,0.15));",
    "border-radius:4px;",
    "background:var(--ui-white,hsla(0,100%,100%,1));",
    "color:var(--text-primary,hsla(225,15%,40%,1));",
    "box-shadow:0 0 5px 1px hsla(0,0%,0%,0.15);",
    "text-align:left;cursor:default;",
    "}",
    "#penguin-load-delay-popover.pld-open{display:flex;}",
    "#penguin-load-delay-popover label{display:flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap;}",
    "#penguin-load-delay-popover input[type=checkbox]{margin:0;cursor:pointer;}",
    "#penguin-load-delay-popover input[type=number]{",
    "width:64px;font:inherit;padding:1px 4px;",
    "border:1px solid var(--ui-black-transparent,hsla(0,0%,0%,0.15));border-radius:3px;",
    "background:var(--ui-white,hsla(0,100%,100%,1));",
    "color:inherit;",
    "}",
    "#penguin-load-delay-popover .pld-status{",
    "color:var(--text-primary,hsla(225,15%,40%,1));opacity:0.75;min-height:1em;",
    "}",
    '[theme="dark"] #penguin-load-delay-popover{',
    "background:var(--ui-secondary,hsla(215,75%,95%,1));",
    "color:var(--text-primary,#eee);",
    "}",
    '[theme="dark"] #penguin-load-delay-popover input[type=number]{',
    "background:var(--ui-tertiary,hsla(215,50%,90%,1));",
    "color:var(--text-primary,#eee);",
    "}",
    "#penguin-load-delay-button.pld-active img{filter:none;}",
    "#penguin-load-delay-button.pld-active{",
    "box-shadow:inset 0 0 0 2px hsla(194,100%,50%,1);",
    "}",
  ].join("");

  /** The host the button is appended to: the stage header's button row. */
  function findAnchor() {
    var row = document.querySelector(".stage-header_stage-size-row_14N65");
    if (row) {
      var group = row.querySelector(".stage-header_embed-buttons_2Q7nj");
      if (group) return group;
      return row;
    }
    return null;
  }

  function buildUI() {
    var style = document.createElement("style");
    style.textContent = STYLE;
    document.head.appendChild(style);

    // Same markup the editor uses for a stage-header button.
    button = document.createElement("span");
    button.id = "penguin-load-delay-button";
    button.className =
      "button_outlined-button_1bS__ stage-header_stage-button_hkl9B";
    button.setAttribute("role", "button");
    button.setAttribute("tabindex", "0");
    button.title = "Simulate load delay";
    button.innerHTML =
      '<div class="button_content_3jdgj">' +
      '<svg class="stage-header_stage-button-icon_3zzFK" viewBox="0 0 24 24" ' +
      'fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" draggable="false">' +
      '<circle cx="12" cy="12" r="9"></circle>' +
      '<path d="M12 7v5l3 2"></path>' +
      "</svg>" +
      "</div>";

    panel = document.createElement("div");
    panel.id = "penguin-load-delay-popover";
    panel.innerHTML = [
      "<label>",
      '<input type="checkbox" id="pld-toggle" />',
      "<span>Simulate load delay</span>",
      "</label>",
      "<label>",
      '<input type="number" id="pld-ms" min="' + MIN_MS + '" max="' + MAX_MS + '" step="100" />',
      "<span>ms on green flag</span>",
      "</label>",
      '<div class="pld-status"></div>',
    ].join("");

    // The popover needs a positioned parent; the wrapper provides that without
    // affecting the flex row the button lives in.
    host = document.createElement("div");
    host.style.position = "relative";
    host.style.display = "inline-flex";
    host.appendChild(button);
    // The popover is fixed-positioned, so it lives on body rather than inside
    // the header: that keeps it out of the header's layout and away from any
    // ancestor with overflow hidden.
    document.body.appendChild(panel);

    checkbox = panel.querySelector("#pld-toggle");
    msInput = panel.querySelector("#pld-ms");
    statusEl = panel.querySelector(".pld-status");

    checkbox.checked = state.enabled;
    msInput.value = String(state.delayMs);

    button.addEventListener("click", function (event) {
      event.stopPropagation();
      togglePopover();
    });
    button.addEventListener("keydown", function (event) {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        togglePopover();
      }
    });

    checkbox.addEventListener("change", function () {
      state.enabled = checkbox.checked;
      writeSettings();
      syncButton();
      if (!state.enabled) {
        clearDeferrals();
        updateStatus("off");
      } else {
        updateStatus("press the green flag");
      }
    });

    msInput.addEventListener("change", function () {
      state.delayMs = clampMs(msInput.value);
      msInput.value = String(state.delayMs);
      writeSettings();
      // Re-apply now so changing the number takes effect without a reload.
      if (state.enabled && state.runtime) {
        clearDeferrals();
        updateStatus("press the green flag");
      }
    });

    document.addEventListener("click", function (event) {
      // The popover is on body, not in host, so both have to be checked.
      if (host && host.contains(event.target)) return;
      if (panel && panel.contains(event.target)) return;
      closePopover();
    });

    syncButton();
    updateStatus(state.enabled ? "press the green flag" : "");
    mountButton();
  }

  /** Reflect the current state on the header button. */
  function syncButton() {
    if (!button) return;
    if (state.enabled) {
      button.classList.add("pld-active");
      button.setAttribute("aria-pressed", "true");
    } else {
      button.classList.remove("pld-active");
      button.setAttribute("aria-pressed", "false");
    }
  }

  /** Place the popover just below the button, right-aligned to it. */
  function positionPopover() {
    if (!panel || !button) return;
    var rect = button.getBoundingClientRect();
    // right:0 relative to the button means right edge aligns with the button's
    // right edge, which keeps it on screen at the end of the header row.
    panel.style.top = Math.round(rect.bottom + 6) + "px";
    panel.style.right = Math.round(window.innerWidth - rect.right) + "px";
    panel.style.left = "auto";
  }

  function togglePopover() {
    if (!panel) return;
    if (panel.classList.contains("pld-open")) {
      closePopover();
    } else {
      positionPopover();
      panel.classList.add("pld-open");
      if (msInput) msInput.focus();
    }
  }

  function closePopover() {
    if (panel) panel.classList.remove("pld-open");
  }

  /**
   * Put the button in the stage header. The header is React-rendered, so this
   * is re-checked on boot and after resize: if React re-creates the row, the
   * button is inserted again rather than disappearing.
   */
  function mountButton() {
    if (!host) return false;
    var anchor = findAnchor();
    if (!anchor) return false;
    if (host.parentNode === anchor) return true;
    anchor.appendChild(host);
    return true;
  }

  // ── Bootstrap ─────────────────────────────────────────────────────────────
  // The editor sets window.vm after its own boot, so poll briefly the same way
  // the other editor-side scripts do.

  function boot() {
    if (!document.body) {
      setTimeout(boot, 100);
      return;
    }
    if (!panel) buildUI();
    mountButton();
    if (!window.vm) {
      setTimeout(boot, 250);
      return;
    }
    attachTo(window.vm);
    window.removeEventListener("resize", onResize);
    window.addEventListener("resize", onResize);
  }

  function onResize() {
    mountButton();
    if (panel && panel.classList.contains("pld-open")) positionPopover();
  }

  readSettings();

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }

  // Exposed for tests and for poking at it from the console.
  window.PenguinLoadDelay = {
    isEnabled: function () {
      return state.enabled;
    },
    getDelayMs: function () {
      return state.delayMs;
    },
    setEnabled: function (value) {
      state.enabled = Boolean(value);
      if (checkbox) checkbox.checked = state.enabled;
      syncButton();
      writeSettings();
      if (!state.enabled) clearDeferrals();
    },
    setDelayMs: function (value) {
      state.delayMs = clampMs(value);
      if (msInput) msInput.value = String(state.delayMs);
      writeSettings();
    },
    attach: attachTo,
    apply: function () {
      if (!state.runtime) return 0;
      return deferAll(state.runtime);
    },
    clear: function () {
      clearDeferrals();
    },
    mount: mountButton,
    openPopover: function () {
      if (panel) panel.classList.add("pld-open");
    },
    closePopover: closePopover,
    _onProjectStart: onProjectStart,
    _assetsOf: assetsOf,
  };
})();
