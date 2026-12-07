"use strict";

/**
 * Benchmarks the block workspace and project load in the real editor.
 *
 * The editor is a compiled bundle with no source, so the only honest way to
 * measure a change is to drive the shipped app. This launches headless Chromium
 * over the DevTools protocol, loads build/editor.html, injects a generated
 * project of a chosen size and reports the costs that decide whether the
 * workspace holds 60 fps.
 *
 * Usage:
 *   node tools/bench-workspace-perf.js                # default 8k-block project
 *   node tools/bench-workspace-perf.js --blocks 20000
 *   node tools/bench-workspace-perf.js --json         # machine-readable
 *   node tools/bench-workspace-perf.js --baseline-ref HEAD
 *
 * `--baseline-ref` checks the given git revision's build/ out into a temp dir
 * and runs the same measurement against it, so before/after is like-for-like
 * on the same machine.
 *
 * Requires a Chromium/Chrome binary. Set CHROME_BIN to override discovery.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn, execFileSync } = require("child_process");

const root = path.resolve(__dirname, "..");

// ── Minimal CDP client ────────────────────────────────────────────────────
// Node 22+ has a global WebSocket, so no dependencies are needed.

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    "chromium",
    "chromium-browser",
    "google-chrome",
    "google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore" });
      return candidate;
    } catch (error) {
      /* try next */
    }
  }
  return null;
}

function httpJson(port, requestPath, method) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: requestPath, method: method || "GET" },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(new Error(`bad JSON from ${requestPath}: ${body.slice(0, 120)}`));
          }
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

async function launchChrome(bin, port) {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-bench-"));
  const proc = spawn(
    bin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--allow-file-access-from-files",
      "--autoplay-policy=no-user-gesture-required",
      "--window-size=1600,1000",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );

  await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(
      () => reject(new Error(`chrome did not start in 20s\n${stderr.slice(0, 500)}`)),
      20000
    );
    proc.stderr.on("data", (chunk) => {
      stderr += String(chunk);
      if (/DevTools listening on ws:\/\//.test(stderr)) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`chrome exited early (${code})\n${stderr.slice(0, 500)}`));
    });
  });

  return { proc, userDir };
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      }
    };
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error("websocket failed"));
    });
    return new Cdp(ws);
  }

  send(method, params) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }

  async eval(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception;
      throw new Error((detail && detail.description) || result.exceptionDetails.text);
    }
    return result.result.value;
  }
}

// ── Project generation ────────────────────────────────────────────────────
// A project of `blocks` total blocks spread over `sprites`, each sprite holding
// stacks of `stackLen`. Every stack is a hat followed by motion_movesteps, which
// is the cheapest realistic block to render.
function makeProject({ sprites, blocks, stackLen }) {
  const targets = [];
  targets.push({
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
  });

  const perSprite = Math.ceil(blocks / sprites);
  for (let s = 0; s < sprites; s++) {
    const sprite = {
      isStage: false,
      name: `Sprite${s + 1}`,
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
      layerOrder: s + 1,
      visible: true,
      x: 0,
      y: 0,
      size: 100,
      direction: 90,
      draggable: false,
      rotationStyle: "all around",
    };

    let made = 0;
    let script = 0;
    while (made < perSprite) {
      const hatId = `h${s}_${script}`;
      sprite.blocks[hatId] = {
        opcode: "event_whenflagclicked",
        next: null,
        parent: null,
        inputs: {},
        fields: {},
        shadow: false,
        topLevel: true,
        x: 40 + (script % 10) * 340,
        y: 40 + Math.floor(script / 10) * 300,
      };
      made++;
      let previous = hatId;
      for (let b = 1; b < stackLen && made < perSprite; b++) {
        const id = `b${s}_${script}_${b}`;
        sprite.blocks[id] = {
          opcode: "motion_movesteps",
          next: null,
          parent: previous,
          inputs: { STEPS: [1, [4, String((b % 10) + 1)]] },
          fields: {},
          shadow: false,
          topLevel: false,
        };
        sprite.blocks[previous].next = id;
        previous = id;
        made++;
      }
      script++;
    }
    targets.push(sprite);
  }

  return {
    targets,
    monitors: [],
    extensions: [],
    meta: { semver: "3.0.0", vm: "0.2.0" },
  };
}

// ── The in-page measurement ───────────────────────────────────────────────
// Runs inside the editor. Everything is warmed up first so the numbers reflect
// steady state rather than JIT compilation.
const MEASURE = `(async () => {
  const sb = window.ScratchBlocks;
  if (!sb || !sb.getMainWorkspace) throw new Error("ScratchBlocks is not ready");
  const ws = sb.getMainWorkspace();
  const out = { notes: [] };

  const target = vm.runtime.getEditingTarget();
  out.editingTarget = target ? target.sprite.name : null;

  // Build the XML the GUI receives on a sprite switch, and load it into the
  // workspace. The GUI's own workspaceUpdate listener is detached while the
  // benchmark runs: it re-renders through React asynchronously, which would
  // clear the workspace underneath the measurements.
  const captureXml = () => {
    let xml = null;
    const capture = (event) => { xml = event.xml; };
    vm.addListener("workspaceUpdate", capture);
    vm.emitWorkspaceUpdate();
    vm.removeListener("workspaceUpdate", capture);
    return xml;
  };
  const populate = (xml) => {
    sb.Xml.clearWorkspaceAndLoadFromXml(sb.Xml.textToDom(xml), ws);
  };

  const guiListeners = (vm._events && vm._events.workspaceUpdate) || [];
  const guiListener = guiListeners.find((fn) => fn !== captureXml);
  if (guiListener) vm.removeListener("workspaceUpdate", guiListener);

  // Warm the blockly render paths up.
  vm.refreshWorkspace();
  await new Promise((r) => setTimeout(r, 50));

  // The refill callback runs before every iteration but is not part of the
  // measured time. It exists for destructive benchmarks like clear(), which
  // leave the workspace empty.
  const time = (repeats, fn, refill) => {
    for (let i = 0; i < Math.min(repeats, 2); i++) {
      if (refill) refill();
      fn();
    }
    let total = 0;
    for (let i = 0; i < repeats; i++) {
      if (refill) refill();
      const start = performance.now();
      fn();
      total += performance.now() - start;
    }
    return +(total / repeats).toFixed(2);
  };

  out.workspaceBlocks = ws.getAllBlocks().length;
  out.topStacks = ws.getTopBlocks(false).length;

  // ── Project load ──────────────────────────────────────────────────────
  // Measured twice: once with the GUI attached (what the user waits for) and
  // once with its workspaceUpdate listener detached (the VM half alone). The
  // difference is the cost of building the block workspace for the project.
  // EventEmitter stores a lone listener as the function itself.
  const eventListeners = (emitter, name) => {
    const entry = emitter._events && emitter._events[name];
    if (!entry) return [];
    return Array.isArray(entry) ? entry.slice() : [entry];
  };
  const savedGui = eventListeners(vm, "workspaceUpdate");
  const t0 = performance.now();
  await vm.loadProject(__benchProject);
  out.loadProjectMs = Math.round(performance.now() - t0);
  savedGui.forEach((fn) => vm.removeListener("workspaceUpdate", fn));
  const t1 = performance.now();
  await vm.loadProject(__benchProject);
  out.loadProjectVmOnlyMs = Math.round(performance.now() - t1);
  savedGui.forEach((fn) => vm.addListener("workspaceUpdate", fn));
  out.loadWorkspaceBuildMs = out.loadProjectMs - out.loadProjectVmOnlyMs;

  // ── A full sprite switch: the costliest routine interaction ───────────
  // emitWorkspaceUpdate builds the XML string, then the GUI parses it and
  // replaces the workspace contents. Both halves are timed.
  out.emitWorkspaceUpdateMs = time(3, () => vm.emitWorkspaceUpdate());
  const xml = captureXml();
  out.workspaceXmlMB = +(xml.length / 1e6).toFixed(2);
  out.editingTarget = vm.runtime.getEditingTarget().sprite.name;

  // The GUI's workspace load. Loading consumes the DOM (Blockly moves the nodes
  // into the workspace), so every iteration parses a fresh copy; parsing is
  // measured separately.
  const freshDom = () => sb.Xml.textToDom(xml);
  out.textToDomMs = time(3, () => sb.Xml.textToDom(xml));
  out.clearAndLoadFromXmlMs = time(3, () => sb.Xml.clearWorkspaceAndLoadFromXml(freshDom(), ws));

  // clear() is measured on a populated workspace each iteration; refilling is
  // excluded from the timed section.
  out.clearMs = time(3, () => ws.clear(), () => populate(xml));
  populate(xml);
  out.workspaceBlocksAfterLoad = ws.getAllBlocks().length;
  out.workspaceRenderedBlocks = ws.getAllBlocks().filter((block) => block.rendered).length;
  out.workspaceSvgElements = ws.getCanvas().querySelectorAll("*").length;
  if (out.workspaceBlocksAfterLoad === 0) {
    throw new Error("workspace is empty before the frame measurements; benchmark is invalid");
  }

  // ── Per-frame interactions, the 60fps question ───────────────────────
  // Measured with the GUI's workspaceUpdate listener detached, so these describe
  // what Blockly itself costs per frame. React's reaction to a pan or zoom is
  // measured separately as guiPanMs/guiZoomMs.
  const liveTops = () => ws.getTopBlocks(false);
  out.panFrameMs = time(40, (i) => {
    ws.scrollX += 8;
    ws.scrollY += 4;
    ws.translate(ws.scrollX, ws.scrollY);
    if (ws.scrollbar) ws.scrollbar.set(ws.scrollX, ws.scrollY);
  });
  out.getMetricsMs = time(40, () => ws.getMetrics());
  out.boundingBoxMs = time(40, () => ws.getBlocksBoundingBox());
  out.cullMs = time(40, () => {
    if (ws.intersectionObserver) ws.intersectionObserver.checkForIntersections();
  });
  // Zoom clamps at min/max scale, and a zoom that does not change the scale is a
  // no-op, so alternate the direction: every sample then performs real work.
  let zoomDir = 1;
  out.zoomStepMs = time(10, () => {
    ws.zoom(400, 300, zoomDir);
    zoomDir = -zoomDir;
  });

  // The same zoom with the GUI's listener attached, so the React cost of moving
  // the workspace is visible next to the Blockly cost above. The editor's own
  // listener dispatches a redux update, which is what a user feels.
  if (guiListener) vm.addListener("workspaceUpdate", guiListener);
  let guiZoomDir = 1;
  out.guiZoomMs = time(5, () => {
    ws.zoom(400, 300, guiZoomDir);
    guiZoomDir = -guiZoomDir;
  });
  if (guiListener) vm.removeListener("workspaceUpdate", guiListener);
  // Hold one block for the drag/render loops: getTopBlocks allocates a fresh
  // array each call, and the workspace is large enough that per-iteration
  // lookups would be measured alongside the thing under test.
  const tops = liveTops();
  const dragged = tops[0] || null;
  if (dragged) {
    out.dragTopStackMs = time(20, () => dragged.moveBy(1, 0));
    out.renderTopStackMs = time(20, () => dragged.render());
  }
  // Render the deepest block of the longest stack. renderTopStackMs renders the
  // top block, which has no parent, so it never exercises the ancestor chain that
  // BlockSvg.render walks to the top of a thread.
  const deepestOf = (top) => {
    let block = top;
    let last = top;
    while (block) {
      last = block;
      block = block.getNextBlock(false);
    }
    return last;
  };
  let deepest = null;
  let deepestDepth = 0;
  for (const top of tops) {
    const end = deepestOf(top);
    let depth = 0;
    for (let b = end; b; b = b.getParent()) depth++;
    if (depth > deepestDepth) {
      deepestDepth = depth;
      deepest = end;
    }
  }
  out.deepestDepth = deepestDepth;
  if (deepest) {
    out.renderDeepestBlockMs = time(20, () => deepest.render());
    // Insert into the middle of the deepest stack: the operation that froze when
    // dropping a block into a long thread. The tail block is reparented, which is
    // what makes setParent and the render propagation expensive. Events are off so
    // this measures layout, not the undo stack.
    const mid = deepest;
    const insert = () => {
      const parent = mid.getPreviousBlock();
      if (!parent || !parent.nextConnection || !mid.previousConnection) return null;
      const xml = sb.Xml.textToDom(
        '<xml><block type="motion_movesteps"><value name="STEPS"><shadow type="math_number"><field name="NUM">10</field></shadow></value></block></xml>'
      );
      const fresh = sb.Xml.domToBlock(xml.firstChild, ws);
      // Detach the tail, splice the new block in, then put it all back.
      mid.previousConnection.disconnect();
      parent.nextConnection.connect(fresh.previousConnection);
      fresh.nextConnection.connect(mid.previousConnection);
      fresh.previousConnection.disconnect();
      mid.previousConnection.disconnect();
      parent.nextConnection.connect(mid.previousConnection);
      fresh.dispose();
      return true;
    };
    out.insertIntoStackMs = time(10, () => {
      sb.Events.disable();
      try {
        insert();
      } finally {
        sb.Events.enable();
      }
    });
  }
  out.topStacks = tops.length;
  out.workspaceRenderMs = time(3, () => ws.render());

  // Creating a block from the flyout is a per-interaction cost.
  const blockXml = sb.Xml.textToDom(
    '<xml><block type="motion_movesteps"><value name="STEPS"><shadow type="math_number"><field name="NUM">10</field></shadow></value></block></xml>'
  );
  out.createBlockMs = time(10, () => {
    const block = sb.Xml.domToBlock(blockXml.firstChild, ws);
    block.dispose();
  });

  out.workspaceToDomMs = time(3, () => sb.Xml.workspaceToDom(ws));

  // ── Real frame cadence (the number a user feels) ────────────────────
  // Driven one step per animation frame, with the GUI's listeners attached.
  // This is what distinguishes "each call is fast" from "scrolling is smooth".
  if (guiListener) vm.addListener("workspaceUpdate", guiListener);
  const measureScrollCadence = async (frames) => {
    const intervals = [];
    await new Promise((resolve) => {
      let last = performance.now();
      let n = 0;
      const tick = () => {
        const now = performance.now();
        intervals.push(now - last);
        last = now;
        ws.scrollY -= 6;
        ws.translate(ws.scrollX, ws.scrollY);
        if (ws.scrollbar) ws.scrollbar.set(ws.scrollX, ws.scrollY);
        if (++n < frames) requestAnimationFrame(tick);
        else resolve();
      };
      requestAnimationFrame(tick);
    });
    intervals.shift();
    const sorted = [...intervals].sort((a, b) => a - b);
    return {
      avg: +(intervals.reduce((a, b) => a + b, 0) / intervals.length).toFixed(1),
      p50: +sorted[Math.floor(sorted.length * 0.5)].toFixed(1),
      p95: +sorted[Math.floor(sorted.length * 0.95)].toFixed(1),
      max: +sorted[sorted.length - 1].toFixed(1),
    };
  };
  // Frame cadence must be read on the workspace the editor actually left
  // behind, after it settles: a synchronous repopulate races the GUI's own
  // render and measures nothing. Reload through the VM if the workspace is
  // empty, then wait for it to settle.
  if (ws.getAllBlocks().length === 0) {
    await vm.loadProject(__benchProject);
    await new Promise((r) => setTimeout(r, 1500));
  }
  out.scrollCadenceBlocks = ws.getAllBlocks().length;
  out.scrollCadence = await measureScrollCadence(90);
  out.scrollCadenceBlocksAfter = ws.getAllBlocks().length;
  out.scrollCadenceValid = out.scrollCadenceBlocks > 0 && out.scrollCadenceBlocksAfter > 0;
  out.scrollCadenceAvg = out.scrollCadence.avg;
  out.scrollCadenceP95 = out.scrollCadence.p95;
  if (guiListener) vm.removeListener("workspaceUpdate", guiListener);

  // Zoomed-out cadence: at low zoom every glyph is unreadable, which is where the
  // level-of-detail pass drops text entirely. Measured at the same frame count as
  // the 1x pass so the two are comparable.
  if (guiListener) vm.addListener("workspaceUpdate", guiListener);
  ws.setScale(0.4);
  await new Promise((r) => setTimeout(r, 300));
  out.scrollCadenceZoomed = await measureScrollCadence(90);
  out.zoomScale = ws.scale;
  out.lodActive = ws.getCanvas().classList.contains("pm-lod");
  out.scrollCadenceZoomedAvg = out.scrollCadenceZoomed.avg;
  out.scrollCadenceZoomedP95 = out.scrollCadenceZoomed.p95;
  ws.setScale(1);
  if (guiListener) vm.removeListener("workspaceUpdate", guiListener);

  // 60 fps leaves 16.7 ms per frame for everything, not just one call.
  out.frameBudgetMs = 16.7;
  out.verdict = {
    panFitsBudget: out.panFrameMs < out.frameBudgetMs,
    zoomFitsBudget: out.zoomStepMs < out.frameBudgetMs,
    dragFitsBudget: out.dragTopStackMs === undefined || out.dragTopStackMs < out.frameBudgetMs,
  };
  return out;
})()`;

// ── Driver ────────────────────────────────────────────────────────────────
async function measureEditor(buildDir, options) {
  const chrome = findChrome();
  if (!chrome) throw new Error("no Chromium/Chrome found; set CHROME_BIN");

  const port = 20000 + Math.floor(Math.random() * 4000);
  const { proc, userDir } = await launchChrome(chrome, port);
  try {
    const target = await httpJson(port, "/json/new?about:blank", "PUT");
    const page = await Cdp.connect(target.webSocketDebuggerUrl);
    await page.send("Page.enable");
    await page.send("Runtime.enable");

    await page.send("Page.navigate", {
      url: "file://" + path.join(buildDir, "editor.html"),
    });

    // The Blocks component assigns window.ScratchBlocks on mount and the
    // workspace exists only once the Code tab has rendered.
    let ready = false;
    for (let attempt = 0; attempt < 80; attempt++) {
      ready = await page
        .eval(
          "!!(window.ScratchBlocks && window.ScratchBlocks.BlockSvg && " +
            "window.ScratchBlocks.getMainWorkspace && ScratchBlocks.getMainWorkspace())"
        )
        .catch(() => false);
      if (ready) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!ready) throw new Error("editor workspace did not become ready");

    const project = makeProject(options);
    await page.eval("window.__benchProject = " + JSON.stringify(project) + ";");
    const result = await page.eval(MEASURE);
    result.window = options;
    return result;
  } finally {
    proc.kill();
    try {
      fs.rmSync(userDir, { recursive: true, force: true });
    } catch (error) {
      /* best effort */
    }
  }
}

/**
 * Materialises `build/` at a git revision into a temp dir, so a patched bundle
 * can be compared against the same files before the patch.
 */
function prepareBaseline(ref) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-baseline-"));
  const archive = execFileSync("git", ["archive", ref, "build"], {
    cwd: root,
    maxBuffer: 512 * 1024 * 1024,
  });
  execFileSync("tar", ["-x", "-C", dir], { input: archive, maxBuffer: 512 * 1024 * 1024 });
  return path.join(dir, "build");
}

function parseArgs(argv) {
  const options = { sprites: 4, blocks: 8000, stackLen: 40, json: false, baselineRef: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--sprites") options.sprites = Number(argv[++i]);
    else if (arg === "--blocks") options.blocks = Number(argv[++i]);
    else if (arg === "--stack") options.stackLen = Number(argv[++i]);
    else if (arg === "--baseline-ref") options.baselineRef = argv[++i];
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function printResult(result) {
  const rows = [
    ["Project blocks", result.workspaceBlocksAfterLoad],
    ["Top-level stacks", result.topStacks],
    ["-- load --", ""],
    ["vm.loadProject (total)", `${result.loadProjectMs} ms`],
    ["  vm only", `${result.loadProjectVmOnlyMs} ms`],
    ["  workspace build", `${result.loadWorkspaceBuildMs} ms`],
    ["-- sprite switch --", ""],
    ["vm.emitWorkspaceUpdate", `${result.emitWorkspaceUpdateMs} ms`],
    ["workspace XML", `${result.workspaceXmlMB} MB`],
    ["Xml.textToDom", `${result.textToDomMs} ms`],
    ["clearWorkspaceAndLoadFromXml", `${result.clearAndLoadFromXmlMs} ms`],
    ["workspace.clear", `${result.clearMs} ms`],
    ["-- per frame (budget 16.7 ms) --", ""],
    ["pan", `${result.panFrameMs} ms`],
    ["zoom step", `${result.zoomStepMs} ms`],
    ["zoom step (with GUI)", `${result.guiZoomMs} ms`],
    ["drag top stack", `${result.dragTopStackMs} ms`],
    ["create block", `${result.createBlockMs} ms`],
    ["render one stack", `${result.renderTopStackMs} ms`],
    ["render deepest block", `${result.renderDeepestBlockMs} ms`],
    ["  (stack depth)", String(result.deepestDepth)],
    ["insert into deep stack", `${result.insertIntoStackMs} ms`],
    ["workspace.render (all)", `${result.workspaceRenderMs} ms`],
    ["getMetrics", `${result.getMetricsMs} ms`],
    ["getBlocksBoundingBox", `${result.boundingBoxMs} ms`],
    ["intersection cull", `${result.cullMs} ms`],
    ["-- real frame cadence (60fps = 16.7) --", ""],
    ["scroll avg / p95", `${result.scrollCadence.avg} / ${result.scrollCadence.p95} ms`],
    ["scroll avg / p95 @ " + `${result.zoomScale}x`, `${result.scrollCadenceZoomed.avg} / ${result.scrollCadenceZoomed.p95} ms`],
    ["  (LOD active)", String(result.lodActive)],
    ["  (valid run)", String(result.scrollCadenceValid)],
    ["-- serialisation --", ""],
    ["workspaceToDom", `${result.workspaceToDomMs} ms`],
  ];
  for (const [label, value] of rows) {
    if (!label) continue;
    if (value === "") {
      console.log(`\n${label}`);
      continue;
    }
    console.log(`  ${label.padEnd(30)} ${String(value).padStart(12)}`);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(
      "Usage: node tools/bench-workspace-perf.js [--blocks N] [--sprites N] [--stack N]\n" +
        "                                     [--baseline-ref REF] [--json]"
    );
    return;
  }

  const current = await measureEditor(path.join(root, "build"), options);
  if (options.json && !options.baselineRef) {
    console.log(JSON.stringify(current, null, 2));
    return;
  }

  console.log(`\nWindow: ${options.blocks} blocks over ${options.sprites} sprites, ${options.stackLen}-block stacks\n`);
  console.log("Current build");
  printResult(current);

  if (options.baselineRef) {
    const baselineDir = prepareBaseline(options.baselineRef);
    const baseline = await measureEditor(baselineDir, options);
    console.log(`\nBaseline (${options.baselineRef})`);
    printResult(baseline);

    console.log("\nComparison");
    const keys = [
      ["loadProjectMs", "vm.loadProject (total)"],
      ["loadProjectVmOnlyMs", "  vm only"],
      ["loadWorkspaceBuildMs", "  workspace build"],
      ["emitWorkspaceUpdateMs", "vm.emitWorkspaceUpdate"],
      ["clearAndLoadFromXmlMs", "sprite switch (clear+load)"],
      ["clearMs", "workspace.clear"],
      ["panFrameMs", "pan"],
      ["zoomStepMs", "zoom step (Blockly)"],
      ["guiZoomMs", "zoom step (with GUI)"],
      ["dragTopStackMs", "drag top stack"],
      ["renderDeepestBlockMs", "render deepest block"],
      ["insertIntoStackMs", "insert into deep stack"],
      ["workspaceRenderMs", "workspace.render"],
      ["createBlockMs", "create block"],
      ["workspaceToDomMs", "workspaceToDom"],
    ];
    const cadenceKeys = [
      ["scrollCadenceAvg", "scroll frame avg"],
      ["scrollCadenceP95", "scroll frame p95"],
      ["scrollCadenceZoomedAvg", "scroll avg @0.4x"],
      ["scrollCadenceZoomedP95", "scroll p95 @0.4x"],
    ];
    // Both loops print; the cadence rows were silently skipped because this loop
    // iterated `keys` instead of `cadenceKeys`.
    for (const cadence of [keys, cadenceKeys]) {
      for (const [key, label] of cadence) {
        const before = baseline[key];
        const after = current[key];
        if (before === undefined || after === undefined) continue;
        const delta = before === 0 ? "n/a" : `${(((before - after) / before) * 100).toFixed(0)}%`;
        console.log(
          `  ${label.padEnd(30)} ${String(before + " ms").padStart(10)} -> ${String(after + " ms").padStart(10)}  ${delta}`
        );
      }
    }
    fs.rmSync(path.dirname(baselineDir), { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { makeProject, measureEditor, prepareBaseline, findChrome, parseArgs };
