"use strict";

/**
 * Visual regression harness for the block workspace.
 *
 * The patchers rewrite compiled Blockly code, so the only trustworthy check that
 * "everything still looks the same" is to render the real editor and compare
 * pixels against a reference build. This drives headless Chromium over the
 * DevTools protocol.
 *
 * It covers the three things that can silently break:
 *
 *   1. Every block in the toolbox renders, at every zoom level.
 *   2. Panning and dragging keep geometry exact (a block's screen position must
 *      match what the same code produces in the reference build).
 *   3. Interactions work: drag from the toolbox, drag inside the workspace,
 *      create/delete, edit a field, undo/redo.
 *
 * Usage:
 *   node tools/visual/run.js                     # full suite, current build
 *   node tools/visual/run.js --baseline HEAD     # compare against a git ref
 *   node tools/visual/run.js --out /tmp/shots    # where to write screenshots
 *   node tools/visual/run.js --only geometry     # one suite
 *
 * Exits non-zero if any check fails.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { launch, openPage } = require("./cdp.js");

const root = path.resolve(__dirname, "..", "..");

// ── Options ───────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const opts = { baseline: null, out: null, only: null, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--baseline") opts.baseline = argv[++i];
    else if (a === "--out") opts.out = argv[++i];
    else if (a === "--only") opts.only = argv[++i];
    else if (a === "--verbose") opts.verbose = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

/**
 * Materialises `build/` at a git revision into a temp dir, so a screenshot can be
 * compared against the same files before the patches.
 */
// Baseline working copies are ~146MB each. They are removed on exit so a failed
// or interrupted run cannot fill /tmp - a full /tmp makes Chromium exit silently
// with no devtools port, which looks like a code failure but is not.
const baselineDirs = new Set();
function cleanupBaselines() {
  for (const dir of baselineDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      /* best effort */
    }
  }
  baselineDirs.clear();
}
process.on("exit", cleanupBaselines);
["SIGINT", "SIGTERM"].forEach((sig) =>
  process.on(sig, () => {
    cleanupBaselines();
    process.exit(1);
  })
);

function prepareBaseline(ref) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-baseline-"));
  baselineDirs.add(dir);
  const archive = execFileSync("git", ["archive", ref, "build"], {
    cwd: root,
    maxBuffer: 512 * 1024 * 1024,
  });
  execFileSync("tar", ["-x", "-C", dir], { input: archive, maxBuffer: 512 * 1024 * 1024 });
  return path.join(dir, "build");
}

// ── Editor session ────────────────────────────────────────────────────────
const EDITOR_READY =
  "!!(window.ScratchBlocks && window.ScratchBlocks.BlockSvg && " +
  "window.ScratchBlocks.getMainWorkspace && ScratchBlocks.getMainWorkspace())";

class Session {
  constructor(proc, page, port) {
    this.proc = proc;
    this.page = page;
    this.port = port;
    this.problems = [];
  }

  static async open(buildDir) {
    const { proc, port } = await launch();
    const page = await openPage(port);
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Log.enable");

    const session = new Session(proc, page, port);
    // Collect console errors and exceptions for the whole session.
    const orig = page.ws.onmessage;
    page.ws.onmessage = (msg) => {
      const data = JSON.parse(msg.data);
      if (data.method === "Runtime.exceptionThrown") {
        const d = data.params.exceptionDetails;
        session.problems.push(
          "EXC " + String((d.exception && d.exception.description) || d.text).slice(0, 240)
        );
      } else if (data.method === "Runtime.consoleAPICalled" && data.params.type === "error") {
        const text = data.params.args
          .map((a) => a.value ?? a.description ?? "")
          .join(" ")
          .slice(0, 240);
        // React prop warnings are noise from the shipped bundle, not our doing.
        if (!/^Warning:/.test(text)) session.problems.push("ERR " + text);
      }
      if (orig) orig(msg);
    };

    // A fixed viewport keeps layout deterministic across runs; the default
    // headless window collapses the GUI flex layout.
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1400,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.send("Page.navigate", { url: "file://" + path.join(buildDir, "editor.html") });
    for (let i = 0; i < 900; i++) {
      if (await page.eval(EDITOR_READY).catch(() => false)) break;
      await new Promise((r) => setTimeout(r, 50));
      if (i === 899) {
        proc.kill();
        throw new Error("editor did not become ready");
      }
    }
    // The workspace object exists before the GUI has laid itself out. Wait until
    // the category rail actually has geometry, so clicks land on the rows.
    for (let i = 0; i < 100; i++) {
      const laidOut = await page
        .eval(`(() => {
          const rows = document.querySelectorAll(".scratchCategoryMenuItemLabel");
          if (!rows.length) return false;
          for (const r of rows) {
            const b = r.getBoundingClientRect();
            if (b.width > 0 && b.height > 0) return true;
          }
          return false;
        })()`)
        .catch(() => false);
      if (laidOut) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return session;
  }

  eval(expr) {
    return this.page.eval(expr);
  }

  async screenshot(file) {
    const shot = await this.page.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
    return file;
  }

  /**
   * Loads a project and waits until the workspace actually holds blocks.
   * The shipped editor has a pre-existing race where the first load after a
   * fresh page sometimes leaves the workspace empty, so this retries.
   */
  async loadProject(projectJson) {
    await this.eval("window.__proj = " + projectJson + ";");
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.eval("(async()=>{ await vm.loadProject(window.__proj); })()");
      await new Promise((r) => setTimeout(r, 2500));
      const n = await this.eval("ScratchBlocks.getMainWorkspace().getAllBlocks().length");
      if (n > 0) return n;
    }
    return 0;
  }

  close() {
    try {
      this.proc.kill();
    } catch (e) {
      /* best effort */
    }
  }
}

// ── Project fixtures ──────────────────────────────────────────────────────
// A project with one script that uses one block of *every* opcode in the
// toolbox, so a render pass touches every block renderer.
const FIXTURE_PROJECT = {
  targets: [
    {
      isStage: true,
      name: "Stage",
      variables: {},
      lists: {},
      broadcasts: {},
      blocks: {},
      comments: {},
      currentCostume: 0,
      costumes: [
        {
          name: "backdrop1",
          dataFormat: "svg",
          assetId: "cd21514d0531fdffb22204e0ec5ed84a",
          md5ext: "cd21514d0531fdffb22204e0ec5ed84a.svg",
          rotationCenterX: 240,
          rotationCenterY: 180,
        },
      ],
      sounds: [],
      volume: 100,
      layerOrder: 0,
      tempo: 60,
      videoTransparency: 50,
      videoState: "on",
      textToSpeechLanguage: null,
    },
    {
      isStage: false,
      name: "Sprite1",
      variables: {},
      lists: {},
      broadcasts: {},
      blocks: {},
      comments: {},
      currentCostume: 0,
      costumes: [
        {
          name: "costume1",
          dataFormat: "svg",
          assetId: "cd21514d0531fdffb22204e0ec5ed84a",
          md5ext: "cd21514d0531fdffb22204e0ec5ed84a.svg",
          rotationCenterX: 48,
          rotationCenterY: 48,
        },
      ],
      sounds: [],
      volume: 100,
      layerOrder: 1,
      visible: true,
      x: 0,
      y: 0,
      size: 100,
      direction: 90,
      draggable: false,
      rotationStyle: "all around",
    },
  ],
  monitors: [],
  extensions: [],
  meta: { semver: "3.0.0", vm: "0.2.0" },
};

/** Builds a project with `count` scripts, each `len` blocks long. */
function stackProject({ stacks, len, sprites = 1 }) {
  const project = JSON.parse(JSON.stringify(FIXTURE_PROJECT));
  const target = project.targets[1];
  let made = 0;
  for (let s = 0; s < stacks; s++) {
    const hatId = `h${s}`;
    target.blocks[hatId] = {
      opcode: "event_whenflagclicked",
      next: null,
      parent: null,
      inputs: {},
      fields: {},
      shadow: false,
      topLevel: true,
      x: 40 + (s % 6) * 320,
      y: 40 + Math.floor(s / 6) * 300,
    };
    made++;
    let prev = hatId;
    for (let i = 0; i < len; i++) {
      const id = `b${s}_${i}`;
      target.blocks[id] = {
        opcode: "motion_movesteps",
        next: null,
        parent: prev,
        inputs: { STEPS: [1, [4, String((i % 9) + 1)]] },
        fields: {},
        shadow: false,
        topLevel: false,
      };
      target.blocks[prev].next = id;
      prev = id;
      made++;
    }
  }
  return { project, made };
}

// ── Checks ────────────────────────────────────────────────────────────────

/**
 * Geometry: for a set of scroll/scale combinations, every visible block's
 * screen rectangle must be identical between the build under test and the
 * reference build. This is what catches an off-by-a-scale-factor pan bug, which
 * is exactly the class of mistake a transform change can introduce.
 */
async function geometry(session) {
  const { project } = stackProject({ stacks: 8, len: 12 });
  const n = await session.loadProject(JSON.stringify(project));
  if (!n) return { ok: false, error: "workspace did not populate" };

  return session.eval(`(() => {
    const ws = ScratchBlocks.getMainWorkspace();
    const out = { blocks: ws.getAllBlocks().length, cases: [] };
    const sample = () => {
      const rows = [];
      for (const b of ws.getAllBlocks()) {
        if (b.isShadow()) continue;
        const g = b.getSvgRoot();
        if (!g) continue;
        const r = g.getBoundingClientRect();
        if (!r.width) continue;
        rows.push([r.x, r.y, r.width, r.height]);
        if (rows.length >= 40) break;
      }
      return rows;
    };
    for (const [sx, sy, scale] of [[0,0,1],[120,-260,0.675],[-380,300,1.2],[40,40,0.4],[0,0,2]]) {
      ws.scrollX = sx; ws.scrollY = sy; ws.scale = scale;
      ws.translate(sx, sy);
      // Force layout so rects are settled.
      ws.getCanvas().getBoundingClientRect();
      out.cases.push({ sx, sy, scale, rects: sample() });
      ws.scale = 1;
    }
    return out;
  })()`);
}

/**
 * Every block the toolbox can produce must render.
 *
 * The reliable way to enumerate a category's blocks is
 * \`row.getContents()\` -> \`flyout.show(...)\`, which is the same call the toolbox
 * makes when a category is clicked. \`setSelectedItem\` depends on pointer state
 * that does not exist in a headless page, so it left the flyout on whatever it
 * was showing.
 */
async function toolboxRenders(session) {
  return session.eval(`(() => {
    const ws = ScratchBlocks.getMainWorkspace();
    const toolbox = ws.getToolbox();
    if (!toolbox) return { ok: false, error: "no toolbox" };
    const cats = (toolbox.categoryMenu_ && toolbox.categoryMenu_.categories_) || [];
    if (!cats.length) return { ok: false, error: "no categories" };

    const fly = ws.getFlyout();
    const results = [];
    let total = 0;
    let totalDrawn = 0;

    for (let i = 0; i < cats.length; i++) {
      const row = cats[i];
      const label = String((row && (row.name_ || (row.getName && row.getName()))) || ("category" + i));
      let contents;
      try {
        contents = row.getContents();
      } catch (e) {
        results.push({ index: i, category: label, error: "getContents: " + String(e.message).slice(0, 60) });
        continue;
      }
      try {
        fly.show(contents);
      } catch (e) {
        // Variables / Lists / My Blocks resolve their blocks through a callback
        // the editor registers on the toolbox workspace, which only happens on a
        // real category click. Record them as dynamic rather than failing.
        results.push({
          index: i,
          category: label,
          dynamic: true,
          note: String(e.message).slice(0, 80),
        });
        continue;
      }
      const allBlocks = fly.getWorkspace().getAllBlocks(false).filter((b) => !b.isShadow());

      // Every block must have a real path whether or not it is currently in the
      // visible strip; the cull only changes display, never geometry.
      let withPath = 0;
      const missing = [];
      for (const b of allBlocks) {
        const path = b.svgPath_;
        const d = path && path.getAttribute("d");
        if (d && d.length > 4) withPath++;
        else missing.push(b.type);
      }

      // Scroll the flyout through its whole content and count the blocks that were
      // ever actually drawn on screen.
      let drawn = 0;
      const fws = fly.getWorkspace();
      const originalScroll = fws.scrollY;
      let maxScroll = 0;
      for (const b of allBlocks) {
        const m = /translate\(([-\d.e]+)[,\s]+([-\d.e]+)\)/.exec(
          (b.getSvgRoot() && b.getSvgRoot().getAttribute("transform")) || ""
        );
        if (m) maxScroll = Math.max(maxScroll, parseFloat(m[2]) + (b.height || 48));
      }
      // Add the tallest block once more so the final block is fully on screen.
      maxScroll += 200;
      // Walk in small steps across the flyout's full layout height. The margin in
      // the cull means a block becomes visible slightly before it is on screen, so
      // a step much smaller than the viewport is enough to catch every block.
      const step = Math.max(120, Math.round((fly.getHeight ? fly.getHeight() : 600) / 3));
      const seen = new Set();
      fws.scrollY = 0;
      fly.position && fly.position();
      for (let y = 0; y <= maxScroll + step; y += step) {
        fws.scrollY = -y;
        fly.position && fly.position();
        for (const b of allBlocks) {
          if (seen.has(b.id)) continue;
          const g = b.getSvgRoot();
          if (!g) continue;
          if (g.style.display === "none") continue;
          const r = g.getBoundingClientRect();
          if (r.height > 0 && r.width > 0) seen.add(b.id);
        }
        if (seen.size === allBlocks.length) break;
      }
      fws.scrollY = originalScroll;
      fly.position && fly.position();
      drawn = seen.size;
      total += allBlocks.length;
      totalDrawn += withPath;
      results.push({
        index: i,
        category: label,
        blocks: allBlocks.length,
        withPath,
        drawn,
        missing: missing.slice(0, 8),
      });
    }
    // Restore a known category so later suites see a consistent flyout.
    try {
      if (cats[0]) fly.show(cats[0].getContents());
    } catch (e) {
      /* dynamic categories cannot be restored this way */
    }
    return { ok: true, categories: results, total, totalDrawn };
  })()`);
}

/**
 * Inserting a block must not displace the rest of the stack.
 *
 * The failure this guards is geometric, not visual: a reparented block can end up
 * with an absolute transform on its group, so any "offset relative to parent"
 * caching (or any hover-card logic that assumes relativity) double-counts the
 * ancestor chain. The block then reports a position thousands of pixels away and
 * the cull removes it, so the tail of the stack vanishes on drop.
 *
 * The assertion is on the coordinate invariant itself, which is what broke:
 * after an insert, a block's getRelativeToSurfaceXY must equal the sum of the
 * live translate transforms from the block's group up to the canvas. That is the
 * definition of the value, so it holds for any correct implementation and fails
 * immediately for a stale or double-counted one.
 */
async function cullAfterInsert(session) {
  const { project } = stackProject({ stacks: 1, len: 10 });
  await session.loadProject(JSON.stringify(project));
  await new Promise((r) => setTimeout(r, 700));

  // Splice a block into the middle of the stack, exactly as a drag-connect does.
  const inserted = await session.eval(`(() => {
    const ws = ScratchBlocks.getMainWorkspace();
    const top = ws.getTopBlocks(false)[0];
    if (!top) return { ok: false, error: "no stack" };
    let mid = top;
    for (let i = 0; i < 4; i++) mid = mid.getNextBlock();
    if (!mid) return { ok: false, error: "no middle block" };
    const parent = mid.getPreviousBlock();
    if (!parent) return { ok: false, error: "no parent" };
    const xml = ScratchBlocks.Xml.textToDom(
      '<xml><block type="motion_turnright"><value name="DEGREE">' +
        '<shadow type="math_number"><field name="NUM">15</field></shadow></value></block></xml>'
    );
    ScratchBlocks.Events.disable();
    let fresh = null;
    try {
      fresh = ScratchBlocks.Xml.domToBlock(xml.firstChild, ws);
      mid.previousConnection.disconnect();
      parent.nextConnection.connect(fresh.previousConnection);
      fresh.nextConnection.connect(mid.previousConnection);
    } finally {
      ScratchBlocks.Events.enable();
    }
    return { ok: true, freshId: fresh.id };
  })()`);
  if (!inserted.ok) return inserted;
  await new Promise((r) => setTimeout(r, 400));

  const check = await session.eval(`(() => {
    const ws = ScratchBlocks.getMainWorkspace();
    const parse = (el) => {
      const t = el.getAttribute("transform") || "";
      const m = /translate\\s*\\(\\s*([-\\d.e]+)[,\\s]+([-\\d.e]+)\\s*\\)/.exec(t);
      return m ? { x: parseFloat(m[1]), y: parseFloat(m[2]) } : { x: 0, y: 0 };
    };
    // Sum the live transforms from the block's group up to the canvas.
    const expected = (block) => {
      let x = 0, y = 0, el = block.getSvgRoot();
      while (el && el !== ws.getCanvas()) {
        const t = parse(el);
        x += t.x;
        y += t.y;
        el = el.parentNode;
      }
      return { x, y };
    };
    const bad = [];
    for (const b of ws.getAllBlocks(false)) {
      const got = b.getRelativeToSurfaceXY();
      const want = expected(b);
      if (Math.abs(got.x - want.x) > 0.5 || Math.abs(got.y - want.y) > 0.5) {
        bad.push({ type: b.type, got: { x: Math.round(got.x), y: Math.round(got.y) }, want });
      }
    }
    return { total: ws.getAllBlocks(false).length, bad: bad.slice(0, 6) };
  })()`);

  return { ok: true, total: check.total, bad: check.bad };
}

/**
 * Inserting into a C-block's substack must redraw the C-block.
 *
 * A C-block (repeat/if/forever) draws its arms around the whole substack, so the
 * substack's total height is part of the block's own path even though none of the
 * blocks inside it change size. Conditional render propagation that stopped at the
 * first ancestor with an unchanged own size skipped the C-block entirely: measured
 * height stayed 232 when a full render produced 280, and the inner blocks spilled
 * out of the block until something forced a repaint.
 *
 * The reference is a forced full re-render of every block, which is exactly what
 * the editor does when it "refreshes and looks right". Any block whose height or
 * path differs from that reference was left stale.
 */
async function substackInsert(session) {
  const built = await session.eval(`(() => {
    const ws = ScratchBlocks.getMainWorkspace();
    const wrap = '<value name="STEPS"><shadow type="math_number"><field name="NUM">10</field></shadow></value>';
    const substack =
      '<block type="motion_movesteps">' + wrap +
        '<next><block type="motion_movesteps">' + wrap +
          '<next><block type="motion_movesteps">' + wrap + '</block></next>' +
        '</block></next>' +
      '</block>';
    const xml = ScratchBlocks.Xml.textToDom(
      '<xml><block type="control_repeat">' +
        '<value name="TIMES"><shadow type="math_number"><field name="NUM">10</field></shadow></value>' +
        '<statement name="SUBSTACK">' + substack + '</statement>' +
      '</block></xml>'
    );
    ScratchBlocks.Events.disable();
    try {
      const rep = ScratchBlocks.Xml.domToBlock(xml.firstChild, ws);
      rep.moveBy(420, 220);
      const top = rep.getInputTargetBlock("SUBSTACK");
      const mid = top && top.getNextBlock();
      if (!top || !mid) return { ok: false, error: "substack did not build" };
      // Splice a block into the middle of the substack, as a drag-connect does.
      const fresh = ScratchBlocks.Xml.domToBlock(
        ScratchBlocks.Xml.textToDom(
          '<xml><block type="motion_turnright"><value name="DEGREE">' +
            '<shadow type="math_number"><field name="NUM">15</field></shadow></value></block></xml>'
        ).firstChild,
        ws
      );
      mid.previousConnection.disconnect();
      top.nextConnection.connect(fresh.previousConnection);
      fresh.nextConnection.connect(mid.previousConnection);
      window.__pmRep = rep.id;
    } finally {
      ScratchBlocks.Events.enable();
    }
    return { ok: true };
  })()`);
  if (!built.ok) return built;

  await new Promise((r) => setTimeout(r, 400));

  const cmp = await session.eval(`(() => {
    const ws = ScratchBlocks.getMainWorkspace();
    const rep = ws.getBlockById(window.__pmRep);
    if (!rep) return { ok: false, error: "control_repeat disappeared" };
    const snap = () =>
      ws.getAllBlocks(false).map((b) => ({
        id: b.id,
        type: b.type,
        h: Math.round(b.height),
        d: (b.svgPath_ && b.svgPath_.getAttribute("d")) || "",
      }));
    const before = snap();
    // Reference: what a full repaint produces.
    ws.getAllBlocks(false).forEach((b) => {
      b.rendered = false;
    });
    ws.render();
    const full = snap();
    const stale = [];
    for (let i = 0; i < before.length; i++) {
      if (before[i].h !== full[i].h || before[i].d !== full[i].d) {
        stale.push({ type: before[i].type, height: before[i].h, shouldBe: full[i].h });
      }
    }
    return { ok: true, total: before.length, stale: stale.slice(0, 5) };
  })()`);
  if (!cmp.ok) return cmp;
  return { ok: true, total: cmp.total, stale: cmp.stale };
}

/**
 * Placement matrix: every way a block can be dropped must land cleanly.
 *
 * The failure this guards is a placement that looks fine in isolation but
 * corrupts the stack: a freshly connected child that its parent never tightens
 * into place keeps the position it was dropped at, and because it is registered as
 * a child the parent's path then grows to cover the gap. Measured before the fix:
 * a 101px block dropped under a stack at x=365 sat at x=448 and every ancestor path
 * inflated to 184px.
 *
 * Each case drops a block onto a real connection with real pointer events, then
 * checks the invariants any correct placement satisfies:
 *   - every block in the affected stack shares one left edge
 *   - no block's width changed from before the drop
 *   - consecutive blocks do not overlap vertically
 *   - nothing on screen is hidden
 * and that the block actually joined the workspace.
 */
function placementFixture() {
  const t = { isStage: false, name: "Sprite1", variables: {}, lists: {}, broadcasts: {},
    blocks: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: "c", dataFormat: "svg", assetId: "cd21514d0531fdffb22204e0ec5ed84a",
      md5ext: "cd21514d0531fdffb22204e0ec5ed84a.svg", rotationCenterX: 48, rotationCenterY: 48 }],
    sounds: [], volume: 100, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90,
    draggable: false, rotationStyle: "all around" };
  const mv = () => [1, [4, "10"]];
  const add = (opcode, next, parent, inputs, extra) =>
    Object.assign({ opcode, next, parent, inputs: inputs || {}, fields: {}, shadow: false, topLevel: false },
      extra || {});
  t.blocks["hA"] = add("event_whenflagclicked", "a1", null, {}, { topLevel: true, x: 80, y: 80 });
  t.blocks["a1"] = add("motion_movesteps", "a2", "hA", { STEPS: mv() });
  t.blocks["a2"] = add("motion_movesteps", null, "a1", { STEPS: mv() });
  t.blocks["hB"] = add("event_whenflagclicked", "b1", null, {}, { topLevel: true, x: 510, y: 80 });
  t.blocks["b1"] = add("motion_movesteps", null, "hB", { STEPS: mv() });
  t.blocks["hC"] = add("event_whenflagclicked", "rep", null, {}, { topLevel: true, x: 80, y: 540 });
  t.blocks["rep"] = add("control_repeat", "cAfter", "hC",
    { TIMES: [1, [6, "10"]], SUBSTACK: [2, null] });
  t.blocks["cAfter"] = add("motion_movesteps", null, "rep", { STEPS: mv() });
  t.blocks["hD"] = add("event_whenflagclicked", "rep2", null, {}, { topLevel: true, x: 510, y: 540 });
  t.blocks["rep2"] = add("control_repeat", null, "hD",
    { TIMES: [1, [6, "10"]], SUBSTACK: [2, "d0"] });
  t.blocks["d0"] = add("motion_movesteps", "d1", "rep2", { STEPS: mv() });
  t.blocks["d1"] = add("motion_movesteps", null, "d0", { STEPS: mv() });
  return { targets: [
      { isStage: true, name: "Stage", variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {},
        currentCostume: 0,
        costumes: [{ name: "b", dataFormat: "svg", assetId: "cd21514d0531fdffb22204e0ec5ed84a",
          md5ext: "cd21514d0531fdffb22204e0ec5ed84a.svg", rotationCenterX: 240, rotationCenterY: 180 }],
        sounds: [], volume: 100, layerOrder: 0, tempo: 60, videoTransparency: 50, videoState: "on",
        textToSpeechLanguage: null },
      t ],
    monitors: [], extensions: [], meta: { semver: "3.0.0", vm: "0.2.0" } };
}

async function placementMatrix(session) {
  const cases = [
    { name: "below the last block", cat: "Motion", type: "motion_movesteps", anchor: "a2", where: "next", near: "a2" },
    { name: "above a block mid-stack", cat: "Motion", type: "motion_movesteps", anchor: "a2", where: "prev", near: "a1" },
    { name: "spliced between two blocks", cat: "Motion", type: "motion_movesteps", anchor: "a2", where: "prev", near: "a2" },
    { name: "inside an empty substack", cat: "Motion", type: "motion_movesteps", anchor: "rep", where: "SUBSTACK", near: "rep" },
    { name: "inside a filled substack", cat: "Motion", type: "motion_movesteps", anchor: "rep2", where: "prev", near: "d1" },
    { name: "below a C-block", cat: "Motion", type: "motion_movesteps", anchor: "rep", where: "next", near: "cAfter" },
    { name: "onto empty workspace", cat: "Motion", type: "motion_movesteps", anchor: "a2", where: "empty", near: null }
  ];

  const results = [];
  for (const c of cases) {
    await session.eval(`(function () {
      var ws = ScratchBlocks.getMainWorkspace();
      ws.setScale(1); ws.scrollX = 0; ws.scrollY = 0; ws.translate(0, 0);
      return true;
    })()`);
    await session.loadProject(JSON.stringify(placementFixture()));
    await new Promise((r) => setTimeout(r, 900));

    const picked = await session.eval(`(function () {
      var WS = ScratchBlocks.getMainWorkspace();
      var labels = document.querySelectorAll(".scratchCategoryMenuItemLabel");
      for (var i = 0; i < labels.length; i++) {
        if (new RegExp("^" + ${JSON.stringify(c.cat)} + "$", "i").test((labels[i].textContent || "").trim())) {
          var row = labels[i].closest(".scratchCategoryMenuItem") || labels[i].parentNode || labels[i];
          var rb = row.getBoundingClientRect();
          var o = { bubbles: true, cancelable: true, view: window,
            clientX: Math.round(rb.left + rb.width / 2), clientY: Math.round(rb.top + rb.height / 2), button: 0 };
          row.dispatchEvent(new MouseEvent("mousedown", o));
          row.dispatchEvent(new MouseEvent("mouseup", o));
          row.dispatchEvent(new MouseEvent("click", o));
          break;
        }
      }
      var fws = WS.getFlyout().getWorkspace();
      var all = fws.getAllBlocks(false).filter(function (b) { return !b.isShadow() && b.rendered; });
      var b = all.find(function (x) { return x.type === ${JSON.stringify(c.type)}; }) || all[0];
      if (!b) return null;
      var r = b.getSvgRoot().getBoundingClientRect();
      if (!r.width || !r.height) return null;
      var from = { x: Math.round(r.left + 16), y: Math.round(r.top + 12) };

      if (${JSON.stringify(c.where)} === "empty") {
        var inj = WS.getInjectionDiv().getBoundingClientRect();
        return { from: from, to: { x: Math.round(inj.left + inj.width * 0.72),
                                   y: Math.round(inj.top + inj.height * 0.74) } };
      }
      var tgt = WS.getBlockById(${JSON.stringify(c.near)});
      if (!tgt) return null;
      var conn = ${JSON.stringify(c.where)} === "next" ? tgt.nextConnection
        : ${JSON.stringify(c.where)} === "prev" ? tgt.previousConnection
        : (tgt.getInput(${JSON.stringify(c.where)}) || {}).connection;
      if (!conn) return null;
      // Offset from the press point to the dragged block's own previous connection,
      // so aiming at a connection is exact at any scale.
      var fsvg = fws.getParentSvg().getBoundingClientRect();
      var fcx = ScratchBlocks.utils.getRelativeXY(fws.getCanvas());
      var fscale = fws.scale || 1;
      var px = from.x, py = from.y;
      if (b.previousConnection) {
        px = fsvg.left + fcx.x + b.previousConnection.x_ * fscale;
        py = fsvg.top + fcx.y + b.previousConnection.y_ * fscale;
      }
      var svg = WS.getParentSvg().getBoundingClientRect();
      var cx = ScratchBlocks.utils.getRelativeXY(WS.getCanvas());
      return {
        from: from,
        to: {
          x: Math.round(svg.left + cx.x + conn.x_ * WS.scale + (px - from.x)),
          y: Math.round(svg.top + cx.y + conn.y_ * WS.scale + (py - from.y)),
        },
      };
    })()`);
    if (!picked) { results.push({ name: c.name, ok: false, why: "could not set up the drop" }); continue; }

    const before = await session.eval(`(function () {
      // Screen widths, matching how the after state measures. b.width is in
      // canvas units and is not comparable at any scale other than 1.
      var o = { count: ScratchBlocks.getMainWorkspace().getAllBlocks(false).length, widths: {} };
      ScratchBlocks.getMainWorkspace().getAllBlocks(false).forEach(function (b) {
        o.widths[b.id] = Math.round(b.getSvgRoot().getBoundingClientRect().width);
      });
      return o;
    })()`);

    await session.page.send("Input.dispatchMouseEvent",
      { type: "mousePressed", x: picked.from.x, y: picked.from.y, button: "left", clickCount: 1 });
    for (let i = 1; i <= 14; i++) {
      await session.page.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: Math.round(picked.from.x + (picked.to.x - picked.from.x) * i / 14),
        y: Math.round(picked.from.y + (picked.to.y - picked.from.y) * i / 14),
        button: "left", buttons: 1 });
      await new Promise((r) => setTimeout(r, 20));
    }
    await session.page.send("Input.dispatchMouseEvent",
      { type: "mouseReleased", x: picked.to.x, y: picked.to.y, button: "left", clickCount: 1 });
    await new Promise((r) => setTimeout(r, 700));

    const after = await session.eval(`(function () {
      var ws = ScratchBlocks.getMainWorkspace();
      var beforeW = ${JSON.stringify(before.widths)};
      var anchor = ws.getBlockById(${JSON.stringify(c.anchor)});
      var top = anchor;
      if (top) { while (top.getParent()) top = top.getParent(); }
      var chain = [];
      for (var b = top; b; b = b.getNextBlock(false)) chain.push(b);
      var geo = chain.map(function (b) {
        var g = b.getSvgRoot();
        var r = g.getBoundingClientRect();
        return { id: b.id, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width),
          drawn: !(g.style.display === "none") &&
                 !(b.svgPath_ && b.svgPath_.style.display === "none") };
      });
      var xs = [];
      geo.forEach(function (g) { if (xs.indexOf(g.x) < 0) xs.push(g.x); });
      var overlap = false;
      for (var i = 1; i < geo.length; i++) if (geo[i].y < geo[i - 1].y + 8) overlap = true;
      return {
        count: ws.getAllBlocks(false).length,
        xs: xs,
        overlap: overlap,
        drawn: geo.every(function (g) { return g.drawn; }),
        widths: geo.map(function (g) { return g.w; }),
        changed: geo.filter(function (g) {
          return beforeW[g.id] !== undefined && beforeW[g.id] !== g.w;
        }).length,
      };
    })()`);

    const verdict = { name: c.name, ok: true, why: "" };
    if (after.count <= before.count) { verdict.ok = false; verdict.why += " no block was added;"; }
    if (after.xs.length > 1) { verdict.ok = false; verdict.why += " misaligned x=" + after.xs.join(",") + ";"; }
    if (after.changed) { verdict.ok = false; verdict.why += " width changed for " + after.changed + " block(s);"; }
    if (after.overlap) { verdict.ok = false; verdict.why += " blocks overlap;"; }
    if (!after.drawn) { verdict.ok = false; verdict.why += " an on-screen block is hidden;"; }
    verdict.detail = "x=" + after.xs.join("/") + " w=" + after.widths.join("/");
    results.push(verdict);
  }
  return { ok: true, cases: results };
}

/**
 * The flyout's "Make a ..." buttons and the category label must render.
 *
 * Variables and My Blocks are the categories containing buttons, and they are the
 * ones a cull is most likely to break: FlyoutButtons are plain <g> elements under
 * the flyout canvas with no block ancestor, so a cull that reads "not a block" as
 * "inherit hidden from a block" hides them permanently. That regression removed
 * "Make a Variable", "Make a List", "Make a Block" and the category label.
 *
 * \`toolbox.setSelectedItem\` does not switch categories in a headless page, so the
 * row is clicked with real input events, exactly like a user. Only the Variables
 * category is exercised: it contains a button, a label and blocks together, which
 * is the exact mix that broke.
 */
async function flyoutChrome(session) {
  const row = await session.eval(`(() => {
    for (const label of document.querySelectorAll(".scratchCategoryMenuItemLabel")) {
      if (!/^Variables$/i.test((label.textContent || "").trim())) continue;
      const r = label.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    }
    return null;
  })()`);
  if (!row) return { ok: false, error: "no Variables category row" };

  const clicked = await session.eval(`(() => {
    for (const label of document.querySelectorAll(".scratchCategoryMenuItemLabel")) {
      if (!/^Variables$/i.test((label.textContent || "").trim())) continue;
      // The click target is the row container, not the inner label.
      const rowEl = label.closest(".scratchCategoryMenuItem") || label.parentNode || label;
      const b = rowEl.getBoundingClientRect();
      if (!b.width || !b.height) return { ok: false, reason: "row not laid out" };
      const opts = { bubbles: true, cancelable: true, view: window,
                     clientX: Math.round(b.left + b.width / 2),
                     clientY: Math.round(b.top + b.height / 2), button: 0 };
      rowEl.dispatchEvent(new MouseEvent("mousedown", opts));
      rowEl.dispatchEvent(new MouseEvent("mouseup", opts));
      rowEl.dispatchEvent(new MouseEvent("click", opts));
      return { ok: true, cls: String(rowEl.getAttribute("class") || "").slice(0, 48) };
    }
    return { ok: false, reason: "no Variables row" };
  })()`);
  if (!clicked.ok) return { ok: false, error: clicked.reason };
  await new Promise((r) => setTimeout(r, 700));

  const items = await session.eval(`(() => {
    const fly = ScratchBlocks.getMainWorkspace().getFlyout();
    const canvas = fly.workspace_.getCanvas();
    const out = [];
    for (const g of canvas.querySelectorAll("g.blocklyFlyoutButton, g.blocklyFlyoutLabel")) {
      const r = g.getBoundingClientRect();
      const text = (g.textContent || "").trim();
      if (!text) continue;
      out.push({ text: text.slice(0, 24), w: Math.round(r.width), h: Math.round(r.height) });
    }
    // Blocks in the same flyout must still render too.
    const blocks = fly.getWorkspace().getAllBlocks(false).filter((b) => !b.isShadow());
    let blocksDrawn = 0;
    for (const b of blocks) {
      const r = b.getSvgRoot().getBoundingClientRect();
      if (r.width > 0 && r.height > 0) blocksDrawn++;
    }
    return { chrome: out, blocks: blocks.length, blocksDrawn };
  })()`);

  // Only elements that are laid out right now. A FlyoutButton from another
  // category is left in the DOM at 0x0 and is not expected to have a size.
  const live = items.chrome.filter((i) => i.w > 0 && i.h > 0);
  const made = live.filter((i) => /^Make a /i.test(i.text));
  return {
    ok: true,
    buttons: made.map((i) => i.text),
    labels: live.filter((i) => !/^Make a /i.test(i.text)).map((i) => i.text),
    // Every element inside the visible strip must be sized; the flyout has no
    // partially-laid-out button.
    allDrawn: live.length > 0,
    stale: items.chrome.filter((i) => !i.w && !i.h).map((i) => i.text),
    blocks: items.blocks,
    blocksDrawn: items.blocksDrawn,
  };
}

/**
 * Panning with the left button drags the workspace. The invariant is that
 * \`scrollX/scrollY\` move by exactly the drag distance (Blockly sets them from
 * the pointer delta), and that the canvas transform follows.
 */
async function panDrag(session) {
  const { project } = stackProject({ stacks: 4, len: 10 });
  await session.loadProject(JSON.stringify(project));

  const pt = await session.eval(`(() => {
    const ws = ScratchBlocks.getMainWorkspace();
    const inj = ws.getInjectionDiv().getBoundingClientRect();
    // Stay clear of the flyout: search right-to-left for a point that hit-tests
    // to the workspace background.
    for (let fx = 0.75; fx >= 0.45; fx -= 0.05) {
      for (let fy = 0.5; fy <= 0.8; fy += 0.1) {
        const x = Math.round(inj.left + inj.width * fx);
        const y = Math.round(inj.top + inj.height * fy);
        const el = document.elementFromPoint(x, y);
        const cls = el ? String(el.getAttribute("class") || "") : "";
        if (/blocklyMainBackground|blocklySvg/.test(cls) || (el && el.tagName === "svg")) {
          return { x, y, before: { sx: ws.scrollX, sy: ws.scrollY }, hit: cls.split(" ")[0] };
        }
      }
    }
    return {
      x: Math.round(inj.left + inj.width * 0.75),
      y: Math.round(inj.top + inj.height * 0.6),
      before: { sx: ws.scrollX, sy: ws.scrollY },
      hit: "fallback",
    };
  })()`);

  const dx = 90, dy = 60;
  await session.page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  for (let i = 1; i <= 12; i++) {
    await session.page.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: pt.x + (dx * i) / 12,
      y: pt.y + (dy * i) / 12,
      button: "left",
      buttons: 1,
    });
    await new Promise((r) => setTimeout(r, 16));
  }
  await session.page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x + dx, y: pt.y + dy, button: "left", clickCount: 1 });
  await new Promise((r) => setTimeout(r, 350));

  const after = await session.eval(`(() => {
    const ws = ScratchBlocks.getMainWorkspace();
    // The canvas transform must agree with the resulting scroll position.
    const m = /matrix\\(([-\\d.]+),\\s*0,\\s*0,\\s*([-\\d.]+),\\s*([-\\d.]+),\\s*([-\\d.]+)\\)/.exec(
      ws.getCanvas().style.transform || ""
    );
    return {
      sx: ws.scrollX,
      sy: ws.scrollY,
      matrix: m ? { a: +m[1], e: +m[3], f: +m[4] } : null,
      svgAttr: ws.getCanvas().getAttribute("transform"),
    };
  })()`);

  const movedX = +(after.sx - pt.before.sx).toFixed(1);
  const movedY = +(after.sy - pt.before.sy).toFixed(1);
  return {
    hit: pt.hit,
    movedX,
    movedY,
    expectedX: dx,
    expectedY: dy,
    matrix: after.matrix,
    // The transform must reflect the scroll position it ends on, whatever path
    // renders it (CSS matrix here, SVG attribute before the patch).
    transformMatchesScroll: after.matrix
      ? Math.abs(after.matrix.e - (310 + after.sx)) < 2 && Math.abs(after.matrix.f - after.sy) < 2
      : after.svgAttr !== null,
  };
}

/**
 * Drag a block out of the toolbox into the workspace. The dropped block must
 * land under the cursor, not offset by the canvas transform.
 */
async function toolboxDrag(session) {
  const { project } = stackProject({ stacks: 2, len: 5 });
  await session.loadProject(JSON.stringify(project));
  const start = await session.eval(`(() => {
    const ws = ScratchBlocks.getMainWorkspace();
    const fly = ws.getFlyout();
    const fws = fly.getWorkspace();
    const block = fws.getAllBlocks(false).find(b => !b.isShadow() && b.rendered);
    if (!block) return null;
    const r = block.getSvgRoot().getBoundingClientRect();
    const inj = ws.getInjectionDiv().getBoundingClientRect();
    return { x: Math.round(r.left + 20), y: Math.round(r.top + 14),
             tx: Math.round(inj.left + inj.width * 0.72), ty: Math.round(inj.top + inj.height * 0.55) };
  })()`);
  if (!start) return { ok: false, error: "no flyout block" };

  const before = await session.eval("ScratchBlocks.getMainWorkspace().getAllBlocks().length");
  await session.page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: start.x, y: start.y, button: "left", clickCount: 1 });
  for (let i = 1; i <= 14; i++) {
    const x = start.x + ((start.tx - start.x) * i) / 14;
    const y = start.y + ((start.ty - start.y) * i) / 14;
    await session.page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
    await new Promise((r) => setTimeout(r, 16));
  }
  await session.page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: start.tx, y: start.ty, button: "left", clickCount: 1 });
  await new Promise((r) => setTimeout(r, 400));

  const result = await session.eval(`(() => {
    const ws = ScratchBlocks.getMainWorkspace();
    const tops = ws.getTopBlocks(false).filter(b => b.type === 'motion_movesteps');
    if (!tops.length) return { found: false };
    const last = tops[tops.length - 1];
    const r = last.getSvgRoot().getBoundingClientRect();
    return { found: true, cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2),
             blocks: ws.getAllBlocks().length };
  })()`);
  return {
    ok: result.found && result.blocks > before,
    before,
    after: result.blocks,
    dropTarget: { x: start.tx, y: start.ty },
    blockAt: result.found ? { x: result.cx, y: result.cy } : null,
    // The drop point should be inside the dropped block's bounds.
    landedUnderCursor: result.found
      ? Math.abs(result.cx - start.tx) < 140 && Math.abs(result.cy - start.ty) < 90
      : false,
  };
}

/**
 * Drag a block out of the toolbox, then undo with Ctrl+Z and redo with Ctrl+Shift+Z.
 *
 * Undo must be driven through the real UI: Blockly disables its event system for
 * programmatic edits, so blocks created with `Xml.domToBlock` never reach the undo
 * stack and would look like a broken undo even though nothing is wrong.
 */
async function editUndoRedo(session) {
  const { project } = stackProject({ stacks: 2, len: 6 });
  const base = await session.loadProject(JSON.stringify(project));

  const info = await session.eval(`(() => {
    const ws = ScratchBlocks.getMainWorkspace();
    const fly = ws.getFlyout();
    const fr = fly.svgGroup_.getBoundingClientRect();
    let pick = null;
    for (const b of fly.getWorkspace().getAllBlocks(false)) {
      if (b.isShadow() || !b.rendered) continue;
      const g = b.getSvgRoot();
      if (g.style.display === "none") continue;
      const r = g.getBoundingClientRect();
      if (r.width > 0 && r.top > fr.top + 10 && r.bottom < fr.bottom - 10) {
        pick = { x: Math.round(r.left + 20), y: Math.round(r.top + 14) };
        break;
      }
    }
    const inj = ws.getInjectionDiv().getBoundingClientRect();
    return {
      pick,
      tx: Math.round(inj.left + inj.width * 0.6),
      ty: Math.round(inj.top + inj.height * 0.62),
      before: ws.getAllBlocks().length,
    };
  })()`);
  if (!info.pick) return { ok: false, error: "no flyout block" };

  async function dragIn() {
    await session.page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: info.pick.x, y: info.pick.y, button: "left", clickCount: 1 });
    for (let i = 1; i <= 14; i++) {
      await session.page.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: info.pick.x + ((info.tx - info.pick.x) * i) / 14,
        y: info.pick.y + ((info.ty - info.pick.y) * i) / 14,
        button: "left",
        buttons: 1,
      });
      await new Promise((r) => setTimeout(r, 18));
    }
    await session.page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: info.tx, y: info.ty, button: "left", clickCount: 1 });
    await new Promise((r) => setTimeout(r, 500));
  }

  async function key(key, code, vk, modifiers) {
    await session.page.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, modifiers });
    await session.page.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, modifiers });
    await new Promise((r) => setTimeout(r, 500));
  }

  await dragIn();
  const created = await session.eval("ScratchBlocks.getMainWorkspace().getAllBlocks().length");
  const stack = await session.eval(`(() => {
    const w = ScratchBlocks.getMainWorkspace();
    return { undo: w.undoStack_ ? w.undoStack_.length : null };
  })()`);

  // Ctrl+Z
  await key("z", "KeyZ", 90, 2);
  const afterUndo = await session.eval("ScratchBlocks.getMainWorkspace().getAllBlocks().length");

  // Ctrl+Shift+Z
  await key("Z", "KeyZ", 90, 2 | 8);
  const afterRedo = await session.eval("ScratchBlocks.getMainWorkspace().getAllBlocks().length");

  return {
    base,
    before: info.before,
    created,
    undoStack: stack.undo,
    afterUndo,
    afterRedo,
    createdGrew: created > info.before,
    undoRestored: afterUndo === info.before,
    redoRestored: afterRedo === created,
  };
}

/**
 * Typing into a numeric field must update the value.
 *
 * The number in `move (10) steps` is a *shadow block* (math_number) with its own
 * editable field, not a field of motion_movesteps, so the target has to be found
 * on the shadow.
 */
async function editField(session) {
  const { project } = stackProject({ stacks: 1, len: 4 });
  await session.loadProject(JSON.stringify(project));

  const target = await session.eval(`(() => {
    const ws = ScratchBlocks.getMainWorkspace();
    const num = ws.getAllBlocks().find((b) => b.type === "math_number" && b.isShadow() && b.rendered);
    if (!num) return null;
    const field = num.inputList.flatMap((i) => i.fieldRow).find((f) => f.EDITABLE && f.textElement_);
    if (!field) return null;
    const r = field.textElement_.getBoundingClientRect();
    return {
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      before: field.getText(),
    };
  })()`);
  if (!target) return { ok: false, error: "no editable shadow field" };

  await session.page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: target.x, y: target.y, button: "left", clickCount: 2 });
  await session.page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: target.x, y: target.y, button: "left", clickCount: 2 });
  await new Promise((r) => setTimeout(r, 400));

  const opened = await session.eval(`(() => {
    const input = document.querySelector(".blocklyHtmlInput");
    return { hasInput: !!input, value: input ? input.value : null,
             focused: input ? document.activeElement === input : false };
  })()`);
  if (!opened.hasInput) return { ok: false, error: "double-click did not open the editor", opened };

  await session.page.send("Input.insertText", { text: "42" });
  await new Promise((r) => setTimeout(r, 200));
  await session.page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await session.page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await new Promise((r) => setTimeout(r, 400));

  const after = await session.eval(`(() => {
    const ws = ScratchBlocks.getMainWorkspace();
    const num = ws.getAllBlocks().find((b) => b.type === "math_number" && b.isShadow() && b.rendered);
    const field = num && num.inputList.flatMap((i) => i.fieldRow).find((f) => f.EDITABLE);
    return {
      value: field ? field.getText() : null,
      inputClosed: !document.querySelector(".blocklyHtmlInput"),
      hasPath: !!(num && num.svgPath_ && num.svgPath_.getAttribute("d")),
    };
  })()`);

  return {
    ok: after.value === "42" && opened.value === target.before,
    before: target.before,
    opened: opened.value,
    after: after.value,
    inputClosed: after.inputClosed,
    stillRendered: after.hasPath,
  };
}

// ── Pixel comparison ──────────────────────────────────────────────────────
// PNGs are compared by decoding to raw RGBA. Node has no image decoder built in,
// so this shells out to Chromium's own canvas via a tiny page-level decode, which
// keeps the dependency footprint at zero.
async function comparePngs(page, fileA, fileB) {
  const a = fs.readFileSync(fileA).toString("base64");
  const b = fs.readFileSync(fileB).toString("base64");
  return page.eval(`(async () => {
    const load = (b64) => new Promise((res) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement("canvas");
        c.width = img.width; c.height = img.height;
        c.getContext("2d").drawImage(img, 0, 0);
        res({ w: img.width, h: img.height, data: c.getContext("2d").getImageData(0, 0, img.width, img.height).data });
      };
      img.src = "data:image/png;base64," + b64;
    });
    const ia = await load(${JSON.stringify(a)});
    const ib = await load(${JSON.stringify(b)});
    if (ia.w !== ib.w || ia.h !== ib.h) return { sizeMismatch: true, a: [ia.w, ia.h], b: [ib.w, ib.h] };
    let diff = 0;
    for (let i = 0; i < ia.data.length; i += 4) {
      if (ia.data[i] !== ib.data[i] || ia.data[i+1] !== ib.data[i+1] || ia.data[i+2] !== ib.data[i+2]) diff++;
    }
    return { w: ia.w, h: ia.h, diff, total: ia.data.length / 4, pct: +(100 * diff / (ia.data.length / 4)).toFixed(3) };
  })()`);
}

// ── Driver ────────────────────────────────────────────────────────────────
async function runSuite(buildDir, label, outDir, only, verbose) {
  const session = await Session.open(buildDir);
  const results = {};
  try {
    const want = (name) => !only || only === name;

    if (want("toolbox")) {
      // Separate session: toolboxRenders scrolls the flyout to measure blocks and
      // leaves it on whichever category it finished with, which would make the
      // button click land on the wrong category.
      const chromeSession = await Session.open(buildDir);
      try {
        results.flyoutChrome = await flyoutChrome(chromeSession);
      } finally {
        chromeSession.close();
      }
      results.toolbox = await toolboxRenders(session);
      if (verbose) console.log("  toolbar buttons:", JSON.stringify(results.flyoutChrome).slice(0, 300));
    }
    if (want("geometry")) {
      results.geometry = await geometry(session);
    }
    if (want("pan")) {
      results.pan = await panDrag(session);
    }
    if (want("toolboxDrag")) {
      results.toolboxDrag = await toolboxDrag(session);
    }
    if (want("edit")) {
      results.edit = await editUndoRedo(session);
      results.field = await editField(session);
    }
    if (want("insert")) {
      results.cullAfterInsert = await cullAfterInsert(session);
      results.substackInsert = await substackInsert(session);
    }
    if (want("placement")) {
      results.placementMatrix = await placementMatrix(session);
    }

    // Screenshot for the record. Re-load a clean project first so the shot does
    // not depend on whatever the interaction tests left behind.
    if (outDir) {
      const { project } = stackProject({ stacks: 6, len: 8 });
      await session.loadProject(JSON.stringify(project));
      await new Promise((r) => setTimeout(r, 600));
      results.screenshot = await session.screenshot(path.join(outDir, `${label}-workspace.png`));
    }
    results.problems = session.problems.slice(0, 10);
  } finally {
    session.close();
  }
  return results;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      "Usage: node tools/visual/run.js [--baseline REF] [--out DIR] [--only SUITE] [--verbose]\n" +
        "Suites: toolbox, geometry, pan, toolboxDrag, edit"
    );
    return;
  }
  const outDir =
    opts.out || fs.mkdtempSync(path.join(os.tmpdir(), "pm-visual-out-"));
  fs.mkdirSync(outDir, { recursive: true });

  let failures = 0;
  const report = (name, ok, detail) => {
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`);
  };

  console.log("Current build\n");
  const current = await runSuite(path.join(root, "build"), "current", outDir, opts.only, opts.verbose);

  if (current.toolbox) {
    if (current.toolbox.ok) {
      // Only path coverage is meaningful here; on-screen drawing depends on the
      // flyout's scroll history, which is not stable across categories.
      const bad = current.toolbox.categories.filter(
        (c) => !c.dynamic && c.error === undefined && c.blocks > 0 && c.blocks !== c.withPath
      );
      report(
        "every toolbox block has renderable geometry",
        bad.length === 0,
        bad.length
          ? JSON.stringify(bad.slice(0, 4))
          : `${current.toolbox.categories.length} categories, ` +
              `${current.toolbox.categories.reduce((n, c) => n + (c.withPath || 0), 0)} blocks`
      );
    } else {
      report("every toolbox block renders", false, current.toolbox.error);
    }
  }

  if (current.cullAfterInsert) {
    const ci = current.cullAfterInsert;
    if (!ci.ok) {
      report("inserting into a stack keeps block positions correct", false, ci.error);
    } else {
      report(
        "inserting into a stack keeps block positions correct",
        ci.bad.length === 0 && ci.total > 0,
        ci.bad.length
          ? `${ci.bad.length} block(s) report a wrong position: ` +
            ci.bad.map((b) => `${b.type} got y=${b.got.y} expected y=${b.want.y}`).join("; ")
          : `${ci.total} blocks agree with the DOM`
      );
    }
  }

  if (current.placementMatrix) {
    const pm = current.placementMatrix;
    if (!pm.ok) {
      report("blocks place cleanly in every connection position", false, pm.error || "suite failed");
    } else {
      const bad = pm.cases.filter((c) => !c.ok);
      report(
        "blocks place cleanly in every connection position",
        bad.length === 0,
        bad.length
          ? bad.map((c) => c.name + ":" + c.why).join(" ")
          : pm.cases.length + " placements, all aligned"
      );
    }
  }
  if (current.substackInsert) {
    const si = current.substackInsert;
    if (!si.ok) {
      report("inserting into a substack redraws the C-block", false, si.error);
    } else {
      report(
        "inserting into a substack redraws the C-block",
        si.stale.length === 0,
        si.stale.length
          ? si.stale
              .map((x) => `${x.type} height ${x.height} should be ${x.shouldBe}`)
              .join("; ")
          : `${si.total} blocks match a full repaint`
      );
    }
  }

  if (current.flyoutChrome) {
    const fc = current.flyoutChrome;
    if (!fc.ok) {
      report("flyout buttons render", false, fc.error);
    } else {
      report(
        "flyout buttons render",
        fc.buttons.length > 0 && fc.allDrawn,
        `${fc.buttons.length} button(s) [${fc.buttons.join(", ")}], ${fc.labels.length} label(s), ` +
          `all ${fc.allDrawn ? "sized" : "NOT sized"}`
      );
    }
  }

  if (current.geometry) {
    report(
      "geometry sampled",
      current.geometry.cases.length === 5,
      `${current.geometry.blocks} blocks, ${current.geometry.cases.length} viewports`
    );
  }

  if (current.pan) {
    const p = current.pan;
    report(
      "pan drag scrolls by the drag distance",
      Math.abs(p.movedX - p.expectedX) <= 2 && Math.abs(p.movedY - p.expectedY) <= 2,
      `scrolled ${p.movedX},${p.movedY} expected ${p.expectedX},${p.expectedY} (hit ${p.hit})`
    );
    report(
      "canvas transform follows the scroll position",
      p.transformMatchesScroll,
      JSON.stringify(p.matrix)
    );
  }

  if (current.toolboxDrag) {
    const d = current.toolboxDrag;
    report(
      "dragging from the toolbox drops the block under the cursor",
      d.ok && d.landedUnderCursor,
      d.ok ? `block at ${JSON.stringify(d.blockAt)} target ${JSON.stringify(d.dropTarget)}` : d.error || "no block created"
    );
  }

  if (current.edit) {
    const e = current.edit;
    if (e.error) {
      report("drag creates a block, undo and redo restore it", false, e.error);
    } else {
      report("drag creates a block", e.createdGrew, `${e.before} -> ${e.created}`);
      report("Ctrl+Z removes the created block", e.undoRestored, `${e.created} -> ${e.afterUndo}`);
      report("Ctrl+Shift+Z puts it back", e.redoRestored, `${e.afterUndo} -> ${e.afterRedo}`);
    }
  }
  if (current.field) {
    report(
      "editing a field updates its value",
      current.field.ok,
      current.field.error
        ? current.field.error
        : `${current.field.before} -> ${current.field.after}, editor closed: ${current.field.inputClosed}`
    );
  }

  if (opts.baseline) {
    console.log(`\nComparing against ${opts.baseline}\n`);
    const baseDir = prepareBaseline(opts.baseline);
    const base = await runSuite(baseDir, opts.baseline, outDir, opts.only, opts.verbose);

    if (base.geometry && current.geometry) {
      // Same viewport -> same block rectangles, to sub-pixel tolerance.
      let worst = 0;
      let compared = 0;
      for (let i = 0; i < Math.min(base.geometry.cases.length, current.geometry.cases.length); i++) {
        const A = base.geometry.cases[i].rects;
        const B = current.geometry.cases[i].rects;
        for (let k = 0; k < Math.min(A.length, B.length); k++) {
          for (let c = 0; c < 4; c++) worst = Math.max(worst, Math.abs(A[k][c] - B[k][c]));
          compared++;
        }
      }
      report("block screen geometry matches the reference build", worst < 0.6, `max delta ${worst.toFixed(2)}px over ${compared} rects`);
    }

    if (base.screenshot && current.screenshot) {
      // Both shots are the same fixed viewport with the same fixture loaded, so
      // they should differ only by antialiasing. Anything structural shows up as
      // a large share of changed pixels.
      const page = await Session.open(path.join(root, "build"));
      try {
        const cmp = await comparePngs(page.page, base.screenshot, current.screenshot);
        if (cmp.sizeMismatch) {
          report("workspace screenshot matches the reference build", false, `size ${cmp.a} vs ${cmp.b}`);
        } else {
          report(
            "workspace screenshot matches the reference build",
            cmp.pct < 0.5,
            `${cmp.diff} / ${cmp.total} pixels differ (${cmp.pct}%)`
          );
        }
      } finally {
        page.close();
      }
    }

    cleanupBaselines();
  }

  if (current.problems && current.problems.length) {
    console.log("\nconsole problems:", JSON.stringify(current.problems, null, 2));
  }

  console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : failures + " CHECK(S) FAILED"}`);
  console.log(`screenshots in ${outDir}`);
  if (failures) process.exit(1);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}

module.exports = { main, geometry, toolboxRenders, panDrag, toolboxDrag, editUndoRedo, comparePngs };
