"use strict";

/**
 * Fix the "colored context menus" addon when a block is painted with an
 * outline instead of a fill.
 *
 * The addon colours Blockly's right-click menu from the block's SVG fill:
 *
 *   const fill = removeAlpha(background.getAttribute("fill"));
 *   widgetDiv.style.setProperty("--sa-contextmenu-bg", fill);
 *
 * and its stylesheet applies `background-color: var(--sa-contextmenu-bg)
 * !important`. `removeAlpha` is just `hex.substring(0, 7)`, which assumes the
 * fill is a hex colour.
 *
 * A block path can legitimately have `fill="none"` with the colour in `stroke`
 * (an outline drawn by a theme or by CSS). Then the variable becomes the
 * literal string "none", `background-color: none` is invalid CSS, the
 * declaration is dropped, and the menu renders fully transparent.
 *
 * The fix resolves the colour defensively: use the fill when it is a real hex
 * colour, otherwise fall back to the stroke, otherwise read the computed
 * stroke. When nothing usable is found the variable is left unset so the
 * addon's stylesheet has no effect and the menu keeps its normal background.
 *
 * This repo no longer ships its own outline theme, but the assumption the
 * addon makes is still wrong for any outline-styled block, so the fix stays.
 *
 * Idempotent: a second run detects the patched text and does nothing.
 */

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");

// The addon is a lazy chunk, so it lives in its own file.
const ADDON_FILE = path.join(
  root,
  "build",
  "js",
  "addon-entry-editor-colored-context-menus.js"
);

const OLD = `    const fill = Object(_libraries_common_cs_text_color_esm_js__WEBPACK_IMPORTED_MODULE_0__["removeAlpha"])(background.getAttribute("fill"));
    const border = background.getAttribute("stroke") || "#0003";
    widgetDiv.classList.add("sa-contextmenu-colored");
    widgetDiv.style.setProperty("--sa-contextmenu-bg", fill);
    widgetDiv.style.setProperty("--sa-contextmenu-border", border);`;

const NEW = `    // Themes that outline blocks set fill="none" and put the colour in stroke,
    // so read whichever attribute actually holds a colour. Falling through to
    // the computed stroke covers themes that colour blocks purely in CSS.
    const asColor = value => {
      const text = String(value == null ? "" : value).trim();
      if (/^#[0-9a-fA-F]{3,8}$/.test(text)) {
        return text.substring(0, 7);
      }
      if (/^(rgb|rgba|hsl|hsla)\\(/i.test(text)) {
        return text;
      }
      if (/^[a-zA-Z]+$/.test(text) && text.toLowerCase() !== "none") {
        return text;
      }
      return null;
    };
    const fill =
      asColor(background.getAttribute("fill")) ||
      asColor(background.getAttribute("stroke")) ||
      asColor(window.getComputedStyle(background).stroke);
    const border =
      asColor(background.getAttribute("stroke")) || "#0003";
    widgetDiv.classList.add("sa-contextmenu-colored");
    // Only override when a real colour was found; an invalid value would drop
    // the declaration and leave the menu transparent.
    if (fill) {
      widgetDiv.style.setProperty("--sa-contextmenu-bg", fill);
    }
    widgetDiv.style.setProperty("--sa-contextmenu-border", border);`;

function patchFile(file) {
  if (!fs.existsSync(file)) return { file, skipped: "missing" };
  const original = fs.readFileSync(file, "utf8");
  if (original.includes("const asColor = value =>")) {
    return { file, applied: [], before: original.length, after: original.length };
  }
  const count = original.split(OLD).length - 1;
  if (count === 0) return { file, applied: [], before: original.length, after: original.length };
  if (count !== 1) {
    throw new Error(`${path.basename(file)}: anchor matched ${count} times, expected 1`);
  }
  const source = original.replace(OLD, NEW);
  fs.writeFileSync(file, source);
  return {
    file,
    applied: ["colored context menus resolve the real colour"],
    before: original.length,
    after: source.length,
  };
}

function main() {
  const result = patchFile(ADDON_FILE);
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

module.exports = { main, patchFile, ADDON_FILE };
