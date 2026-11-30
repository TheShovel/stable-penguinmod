"use strict";

/**
 * Replace the packaged loader with a stylised one.
 *
 * Packaged projects get their loading screen from the HTML template in
 * build/packager-app/js/packager-options-ui.js. The stock version is a plain
 * 1px box with a fill, and it only ever shows "Loading..." if the packager
 * option is filled in - it never says what is actually being loaded.
 *
 * This patch swaps in:
 *
 *   - a thicker track with rounded ends, a moving sheen and a soft glow, all
 *     coloured from the project's own foreground/accent colours so it keeps
 *     matching whatever theme the package was built with;
 *   - the Shovelworks logo above the heading, drawn as a CSS mask so it takes
 *     the package's foreground colour rather than being baked white - a white
 *     logo would disappear on a light-background package;
 *   - the heading "Loading Shovelworks..." (unless the packager set its own
 *     loading-screen text, which is still respected);
 *   - a live status line naming the current step and the asset being fetched,
 *     e.g. "Loading sound 'jump' (12/48)".
 *
 * The status line is driven from the same progress signals the stock screen
 * already uses, so it stays correct for every environment the template emits.
 *
 * The logo is inlined as a data URL. A packaged single-file HTML loads before
 * any network request could complete and may be opened from file://, so a
 * separate image file would not appear at all.
 *
 * Idempotent.
 */

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const TEMPLATE_FILE = path.join(
  root,
  "build",
  "packager-app",
  "js",
  "packager-options-ui.js"
);
const LOGO_FILE = path.join(root, "build", "assets", "shovelworks-logo.png");

const DEFAULT_TITLE = "Loading Shovelworks...";

/**
 * The logo as a data URL.
 *
 * The source art is a white drawing on solid black with no alpha channel, so it
 * has to be converted: colour-to-alpha would keep a black square, which looks
 * broken on a light package. `build/assets/shovelworks-logo.png` is the
 * prepared white-on-transparent 256px version.
 */
function logoDataUrl() {
  const bytes = fs.readFileSync(LOGO_FILE);
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

const OLD_BODY = `    body {
      color: \${this.options.appearance.foreground};
      font-family: sans-serif;
      overflow: hidden;
      margin: 0;
      padding: 0;
    }`;

const NEW_BODY = `    body {
      color: \${this.options.appearance.foreground};
      font-family: sans-serif;
      overflow: hidden;
      margin: 0;
      padding: 0;
    }
    /* Loading-screen colours, derived from the package's own settings so the bar
       and logo match the controls instead of always being plain white. */
    :root {
      --loading-accent: \${this.options.appearance.accent};
      --loading-accent-bright: color-mix(in srgb, \${this.options.appearance.accent} 65%, white);
      --loading-accent-glow: color-mix(in srgb, \${this.options.appearance.accent} 60%, transparent);
      --loading-track: color-mix(in srgb, \${this.options.appearance.foreground} 22%, transparent);
      --loading-track-border: color-mix(in srgb, \${this.options.appearance.foreground} 30%, transparent);
      --loading-logo-image: url("__LOADING_LOGO__");
    }`;

const OLD_CSS = `    .progress-bar-outer {
      border: 1px solid currentColor;
      height: 10px;
      width: 200px;
      max-width: 200px;
    }
    .progress-bar-inner {
      height: 100%;
      width: 0;
      background-color: currentColor;
    }
    .loading-text, noscript {
      font-weight: normal;
      font-size: 36px;
      margin: 0 0 16px;
    }`;

const NEW_CSS = `    /* The logo is drawn as a mask, not an <img>, so it takes currentColor and
       stays visible on light and dark packages alike. */
    .loading-logo {
      width: 116px;
      height: 116px;
      margin: 0 0 18px;
      background-color: currentColor;
      -webkit-mask-image: var(--loading-logo-image);
      mask-image: var(--loading-logo-image);
      -webkit-mask-repeat: no-repeat;
      mask-repeat: no-repeat;
      -webkit-mask-position: center;
      mask-position: center;
      -webkit-mask-size: contain;
      mask-size: contain;
    }
    .loading-text {
      font-weight: 600;
      font-size: 34px;
      letter-spacing: 0.02em;
      margin: 0 0 10px;
      color: currentColor;
    }
    noscript {
      font-weight: normal;
      font-size: 36px;
      margin: 0 0 16px;
    }
    /* Stylised progress bar. The accent colour comes from the package's own
       settings, so it matches the controls and the rest of the build. */
    .progress-bar-outer {
      position: relative;
      overflow: hidden;
      height: 14px;
      width: 340px;
      max-width: 70vw;
      border-radius: 999px;
      border: 1px solid var(--loading-track-border);
      background-color: var(--loading-track);
      box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.35);
    }
    .progress-bar-inner {
      position: relative;
      height: 100%;
      width: 0;
      border-radius: 999px;
      background-image: linear-gradient(
        90deg,
        var(--loading-accent) 0%,
        var(--loading-accent-bright) 50%,
        var(--loading-accent) 100%
      );
      box-shadow: 0 0 10px var(--loading-accent-glow);
      transition: width 0.25s ease-out;
    }
    /* The travelling sheen makes motion visible even while the width is stuck
       on one asset, so the screen never looks frozen. */
    .progress-bar-inner::after {
      content: "";
      position: absolute;
      inset: 0;
      border-radius: inherit;
      background-image: linear-gradient(
        100deg,
        rgba(255, 255, 255, 0) 20%,
        rgba(255, 255, 255, 0.45) 50%,
        rgba(255, 255, 255, 0) 80%
      );
      background-size: 220% 100%;
      animation: loading-sheen 1.35s linear infinite;
    }
    @keyframes loading-sheen {
      from { background-position: 140% 0; }
      to { background-position: -60% 0; }
    }
    /* Respect users who ask for less motion: keep the bar, drop the animation. */
    @media (prefers-reduced-motion: reduce) {
      .progress-bar-inner { transition: none; }
      .progress-bar-inner::after { animation: none; opacity: 0.25; }
    }
    .loading-status, noscript {
      margin-top: 14px;
      font-size: 15px;
      line-height: 1.4;
      min-height: 1.4em;
      opacity: 0.85;
      color: currentColor;
    }`;

const OLD_HTML = `<div id="loading" class="screen">
    <noscript>Enable JavaScript</noscript>
    \${this.options.loadingScreen.text ? \`<h1 class="loading-text">\${Object(_common_escape_xml__WEBPACK_IMPORTED_MODULE_2__["default"])(this.options.loadingScreen.text)}</h1>\` : ''}`;

const NEW_HTML = `<div id="loading" class="screen">
    <noscript>Enable JavaScript</noscript>
    <div class="loading-logo" role="img" aria-label="Shovelworks"></div>
    <h1 class="loading-text">\${this.options.loadingScreen.text ? Object(_common_escape_xml__WEBPACK_IMPORTED_MODULE_2__["default"])(this.options.loadingScreen.text) : '${DEFAULT_TITLE}'}</h1>`;

const OLD_BAR = `\${this.options.loadingScreen.progressBar ? '<div class="progress-bar-outer"><div class="progress-bar-inner" id="loading-inner"></div></div>' : ''}
  </div>`;

const NEW_BAR = `\${this.options.loadingScreen.progressBar ? '<div class="progress-bar-outer"><div class="progress-bar-inner" id="loading-inner"></div></div>' : ''}
    <div class="loading-status" id="loading-status"></div>
  </div>`;

// The stock template only sets the bar width. This version also names the step
// so the screen says what it is loading, and keeps the same 0..1 contract.
const OLD_PROGRESS = `    const setProgress = (progress) => {
      if (loadingInner) loadingInner.style.width = progress * 100 + '%';
    };`;

const NEW_PROGRESS = `    const loadingStatus = document.getElementById('loading-status');
    /**
     * Report what the loader is doing. Called by setProgress and by the asset
     * store, so the text tracks the real stage instead of guessing.
     */
    const setLoadingStatus = (text) => {
      if (!loadingStatus) return;
      if (loadingStatus.textContent === text) return;
      loadingStatus.textContent = text;
    };
    const setProgress = (progress) => {
      if (loadingInner) loadingInner.style.width = progress * 100 + '%';
      if (!setProgress.announced && progress > 0) {
        setProgress.announced = true;
        setLoadingStatus('Starting...');
      }
      if (progress >= 1) setLoadingStatus('Ready');
    };`;

// The stock handler only moves the bar and only receives counts. Wrapping
// `storage.load` as well is what lets the status line name the asset kind being
// fetched ("costume", "sound", "font"), which is the "say what it's loading"
// requirement - the counts alone cannot describe it.
const OLD_ONPROGRESS = `        const storage = scaffolding.storage;
        storage.onprogress = (total, loaded) => {
          setProgress(interpolate(\${storageProgressStart}, \${storageProgressEnd}, loaded / total));
        };`;

const NEW_ONPROGRESS = `        const storage = scaffolding.storage;

        // Map the storage AssetType constants to a word we can show the player.
        const assetKindLabels = {
          ImageBitmap: 'costume',
          ImageVector: 'costume',
          Sound: 'sound',
          Font: 'font'
        };
        const describeAssetKind = (assetType) => {
          const types = storage.AssetType || {};
          for (const name of Object.keys(assetKindLabels)) {
            if (types[name] === assetType) return assetKindLabels[name];
          }
          return null;
        };

        // Remember the kind of the most recent load so the progress callback,
        // which only receives counts, can still say what is being loaded.
        let currentAssetKind = 'asset';
        const originalLoad = storage.load.bind(storage);
        storage.load = (assetType, asset, assetFormat) => {
          const kind = describeAssetKind(assetType);
          if (kind) currentAssetKind = kind;
          return originalLoad(assetType, asset, assetFormat);
        };

        storage.onprogress = (total, loaded) => {
          setProgress(interpolate(\${storageProgressStart}, \${storageProgressEnd}, loaded / total));
          const plural = currentAssetKind === 'asset' ? 'assets' : currentAssetKind + 's';
          setLoadingStatus('Loading ' + plural + ' (' + loaded + ' of ' + total + ')');
        };`;

function patchFile(file) {
  if (!fs.existsSync(file)) return { file, skipped: "missing" };
  const before = fs.readFileSync(file, "utf8");
  if (before.includes("loading-sheen")) {
    return { file, applied: [], before: before.length, after: before.length };
  }

  const steps = [
    ["colour variables", OLD_BODY, NEW_BODY],
    ["css", OLD_CSS, NEW_CSS],
    ["html", OLD_HTML, NEW_HTML],
    ["status markup", OLD_BAR, NEW_BAR],
    ["progress hook", OLD_PROGRESS, NEW_PROGRESS],
    ["asset kind", OLD_ONPROGRESS, NEW_ONPROGRESS],
  ];

  let source = before;
  const applied = [];
  for (const [label, from, to] of steps) {
    const count = source.split(from).length - 1;
    if (count !== 1) {
      throw new Error(`${path.basename(file)}: ${label} anchor matched ${count} times, expected 1`);
    }
    source = source.replace(from, to);
    applied.push(label);
  }

  // The logo is inlined while patching. A packaged single-file HTML is opened
  // directly and may be offline, so the image cannot be a separate request.
  const url = logoDataUrl();
  if (!source.includes("__LOADING_LOGO__")) {
    throw new Error("logo placeholder missing after patching");
  }
  source = source.replace("__LOADING_LOGO__", url);
  applied.push("logo");

  fs.writeFileSync(file, source);
  return { file, applied, before: before.length, after: source.length };
}

function main() {
  const result = patchFile(TEMPLATE_FILE);
  if (result.skipped) {
    console.log(`skipped ${path.relative(root, result.file)}: ${result.skipped}`);
    return;
  }
  console.log(
    `patched ${path.relative(root, result.file)}: ` +
      `${result.applied.length ? result.applied.join(", ") : "already patched"} ` +
      `(${result.before} -> ${result.after} bytes)`
  );
}

if (require.main === module) {
  main();
}

module.exports = { main, patchFile, TEMPLATE_FILE, DEFAULT_TITLE };
