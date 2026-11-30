"use strict";

/**
 * Remove the packaged loading screen and start the game as early as possible.
 *
 * The stock template shows a full-screen loader while the project deserializes,
 * then either starts the game (autoplay) or shows a click-to-start overlay.
 * Both cost time the player spends not playing:
 *
 *   - the loader covers the stage until `loadProject` resolves, so even a fast
 *     load looks like a blank screen followed by a hard cut;
 *   - with autoplay off, the game does not start until the player clicks, which
 *     is a second deliberate pause.
 *
 * This patch:
 *
 *   1. deletes the loading screen entirely - markup, styles and the progress
 *      plumbing that fed it;
 *   2. starts the VM as soon as the project is deserialized, with no
 *      click-to-start overlay;
 *   3. keeps the pre-loader work off the critical path where it is safe: the
 *      project archive is fetched in parallel with the scaffolding script
 *      (it already was), and the first frame is requested without waiting for
 *      anything decorative.
 *
 * What it deliberately does NOT do:
 *
 *   - It does not skip `loadProject`. The VM cannot run a project it has not
 *     deserialized, so that await stays. Everything removed here is either
 *     pixels or an optional interaction.
 *   - It does not remove the error screen. A project that fails to load would
 *     otherwise present a blank window with no explanation.
 *   - It does not stop showing *something* while loading. Removing the loader
 *     without a replacement leaves the page blank, which looks like a crash;
 *     the body already has the configured background colour, so the window is
 *     simply the project's background until the first frame.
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

// The whole loading screen, markup and all.
const OLD_MARKUP = `  <div id="loading" class="screen">
    <noscript>Enable JavaScript</noscript>
    \${this.options.loadingScreen.text ? \`<h1 class="loading-text">\${Object(_common_escape_xml__WEBPACK_IMPORTED_MODULE_2__["default"])(this.options.loadingScreen.text)}</h1>\` : ''}
    \${this.options.loadingScreen.image && this.options.loadingScreen.imageMode === 'normal' ? \`<div class="loading-image"><img src="\${await _adapter__WEBPACK_IMPORTED_MODULE_12__["Adapter"].readAsURL(this.options.loadingScreen.image, 'loading-screen')}"></div>\` : ''}
    \${this.options.loadingScreen.progressBar ? '<div class="progress-bar-outer"><div class="progress-bar-inner" id="loading-inner"></div></div>' : ''}
  </div>

`;

const NEW_MARKUP = `  <noscript>Enable JavaScript</noscript>

`;

// The loader's own styles. `#loading` also loses its entry in the shared
// full-screen selector below.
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
    }
    .loading-image {
      margin: 0 0 16px;
    }`;

const NEW_CSS = `    noscript {
      font-weight: normal;
      font-size: 36px;
      margin: 0 0 16px;
    }`;

// `#loading` is gone, and the stretch-image rule that targeted it goes with it.
const OLD_SELECTOR = `    #app, #loading, #error, #launch {`;

const NEW_SELECTOR = `    #app, #error, #launch, noscript {`;

const OLD_STRETCH_CSS = `    #loading {
      \${this.options.loadingScreen.image && this.options.loadingScreen.imageMode === 'stretch'
        ? \`background-image: url(\${await _adapter__WEBPACK_IMPORTED_MODULE_12__["Adapter"].readAsURL(this.options.loadingScreen.image, 'stretched loading screen')});
      background-repeat: no-repeat;
      background-size: contain;
      background-position: center;\`
        : ''}
    }
`;

// The bootstrap loses the elements it no longer has, and the progress helpers
// that only existed to drive the bar.
const OLD_PRELUDE = `    const appElement = document.getElementById('app');
    const launchScreen = document.getElementById('launch');
    const loadingScreen = document.getElementById('loading');
    const loadingInner = document.getElementById('loading-inner');
    const errorScreen = document.getElementById('error');
    const errorScreenMessage = document.getElementById('error-message');
    const errorScreenStack = document.getElementById('error-stack');
`;

// `launchScreen` and the loader elements are gone with their markup, so their
// lookups go too. The error screen stays: a project that fails to load would
// otherwise leave a blank window with no explanation.
const NEW_PRELUDE = `    const appElement = document.getElementById('app');
    const errorScreen = document.getElementById('error');
    const errorScreenMessage = document.getElementById('error-message');
    const errorScreenStack = document.getElementById('error-stack');
`;

const OLD_PROGRESS = `    const setProgress = (progress) => {
      if (loadingInner) loadingInner.style.width = progress * 100 + '%';
    };
    const interpolate = (a, b, t) => a + t * (b - a);

    try {
      setProgress(\${PROGRESS_LOADED_SCRIPTS});
`;

// Nothing left to draw, so the helpers and the seed call go too rather than
// lingering as no-ops.
const NEW_PROGRESS = `    try {
`;

// The asset-store progress hook existed only to move the bar. Removing it also
// removes a callback that ran on every single asset load.
const OLD_ONPROGRESS = `        const storage = scaffolding.storage;
        storage.onprogress = (total, loaded) => {
          setProgress(interpolate(\${storageProgressStart}, \${storageProgressEnd}, loaded / total));
        };
`;

const NEW_ONPROGRESS = `        const storage = scaffolding.storage;
`;

// Start as soon as the project is in the VM. No click, no overlay, no wait.
const OLD_RUN = `    const run = async () => {
      const projectData = await getProjectData();
      await scaffolding.loadProject(projectData);
      setProgress(1);
      loadingScreen.hidden = true;
      if (\${this.options.autoplay}) {
        scaffolding.start();
      } else {
        launchScreen.hidden = false;
        launchScreen.addEventListener('click', () => {
          launchScreen.hidden = true;
          scaffolding.start();
        });
        launchScreen.focus();
      }
    };`;

/**
 * Start the moment `loadProject` resolves.
 *
 * `scaffolding.start()` is `vm.start()` followed by `vm.greenFlag()`, and
 * `vm.start()` only installs the frame loop (an interval, or a rAF loop when
 * the framerate is 0), so the hats are queued in the same task that requests
 * the first frame. Nothing else is needed to get moving.
 *
 * The autoplay option no longer changes anything: with no loader to hide and no
 * overlay to dismiss there is nothing left to gate on, and waiting for a click
 * is exactly the pause this patch exists to remove.
 */
const NEW_RUN = `    const run = async () => {
      const projectData = await getProjectData();
      await scaffolding.loadProject(projectData);
      scaffolding.start();
    };`;

function patchFile(file) {
  if (!fs.existsSync(file)) return { file, skipped: "missing" };
  const before = fs.readFileSync(file, "utf8");
  if (before.includes("scaffolding.start();\n    };")) {
    return { file, applied: [], before: before.length, after: before.length };
  }

  const steps = [
    ["progress helpers", OLD_PROGRESS, NEW_PROGRESS],
    ["asset progress hook", OLD_ONPROGRESS, NEW_ONPROGRESS],
    ["bootstrap prelude", OLD_PRELUDE, NEW_PRELUDE],
    ["run flow", OLD_RUN, NEW_RUN],
    ["markup", OLD_MARKUP, NEW_MARKUP],
    ["stretch css", OLD_STRETCH_CSS, ""],
    ["loader css", OLD_CSS, NEW_CSS],
    ["fullscreen selector", OLD_SELECTOR, NEW_SELECTOR],
  ];

  let source = before;
  const applied = [];
  for (const [label, from, to] of steps) {
    const count = source.split(from).length - 1;
    if (count !== 1) {
      throw new Error(
        `${path.basename(file)}: ${label} anchor matched ${count} times, expected 1`
      );
    }
    source = source.replace(from, to);
    applied.push(label);
  }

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

module.exports = { main, patchFile, TEMPLATE_FILE };
