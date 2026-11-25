(function () {
  "use strict";

  const Core = window.PenguinAICore;
  if (!Core) {
    console.warn("[Penguin AI] core failed to load");
    return;
  }
  if (window.__penguinAIStarted) return;
  window.__penguinAIStarted = true;

  const state = {
    workspace: null,
    workspaceAttached: false,
    changeHandler: null,
    vm: null,
    predictions: true,
    issues: [],
    runtimeIssues: [],
    lastEditedId: null,
    prediction: null,
    predictionModel: null,
    predictionTimer: null,
    predictionHideTimer: null,
    hatOpcodes: new Set(),
    hatShapeCache: new Map(),
    connectionCache: new Map(),
    probeWorkspace: null,
    hatDefinitionCount: -1,
    analysisTimer: null,
    toastTimer: null,
    perf: null,
    lastRuntimeToast: 0,
    observer: null,
  };

  let root;
  let issueLayer;
  let note;
  let noteHead;
  let noteBody;
  let noteBlockId;
  let noteHideTimer;
  let notePinned = false;
  let trackingHandle = null;
  let predictionEl;
  let predLabel;
  let predText;
  let toast;
  let toastText;
  let toastAction;
  let issueBadges = new Map();

  function getWorkspace() {
    try {
      const blocks = window.ScratchBlocks;
      if (!blocks || typeof blocks.getMainWorkspace !== "function") return null;
      const workspace = blocks.getMainWorkspace();
      if (!workspace || typeof workspace.getParentSvg !== "function") return null;
      const svg = workspace.getParentSvg();
      if (!svg || !svg.isConnected) return null;
      return workspace;
    } catch (error) {
      return null;
    }
  }

  function buildUI() {
    root = document.createElement("div");
    root.id = "penguin-ai-root";
    root.innerHTML = `
      <div id="penguin-ai-issues" aria-live="polite"></div>
      <div id="penguin-ai-note" role="status" hidden>
        <div class="pai-note-head"><span class="pai-note-dot"></span><span class="pai-note-meta"></span></div>
        <div class="pai-note-body"></div>
      </div>
      <div id="penguin-ai-prediction" role="button" tabindex="0" hidden title="Accept with Tab">
        <span class="pai-pred-label">Next</span>
        <span class="pai-pred-text"></span>
        <span class="pai-pred-key">Tab</span>
      </div>
      <div id="penguin-ai-toast" aria-live="polite" hidden>
        <span class="pai-toast-text"></span>
        <button class="pai-toast-action" type="button" hidden></button>
      </div>
    `;
    document.body.appendChild(root);

    issueLayer = document.getElementById("penguin-ai-issues");
    note = document.getElementById("penguin-ai-note");
    noteHead = note.querySelector(".pai-note-meta");
    noteBody = note.querySelector(".pai-note-body");
    predictionEl = document.getElementById("penguin-ai-prediction");
    predLabel = predictionEl.querySelector(".pai-pred-label");
    predText = predictionEl.querySelector(".pai-pred-text");
    toast = document.getElementById("penguin-ai-toast");
    toastText = toast.querySelector(".pai-toast-text");
    toastAction = toast.querySelector(".pai-toast-action");

    note.addEventListener("pointerenter", cancelHideNote);
    note.addEventListener("pointerleave", scheduleHideNote);
    predictionEl.addEventListener("click", acceptPrediction);
    predictionEl.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        acceptPrediction();
      }
    });

    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("resize", layout);
    const reposition = () => {
      positionPrediction();
      positionIssueBadges();
      positionNote();
    };
    window.addEventListener("scroll", reposition, true);
    document.addEventListener("wheel", reposition, true);

    renderIssues();
  }

  function onKeyDown(event) {
    if (event.key === "Escape" && note && !note.hidden) {
      event.preventDefault();
      hideNote();
      return;
    }
    if (event.key === "Tab" && state.prediction && !isTypingTarget(event.target)) {
      event.preventDefault();
      event.stopPropagation();
      acceptPrediction();
    }
  }

  function onPointerDown(event) {
    if (root && root.contains(event.target)) return;
    if (event.target.closest && event.target.closest(".blocklyWorkspace")) {
      hidePrediction();
    }
    hideNote();
  }

  function onPointerUp(event) {
    if (root && root.contains(event.target)) return;
    if (
      event.target.closest &&
      (event.target.closest(".blocklyWorkspace") ||
        event.target.closest(".blocklyFlyout") ||
        event.target.closest(".blocklyToolboxDiv"))
    ) {
      setTimeout(() => schedulePrediction(250), 0);
    }
  }

  function isTypingTarget(target) {
    if (!target) return false;
    const tag = String(target.tagName || "").toLowerCase();
    return (
      tag === "input" ||
      tag === "textarea" ||
      tag === "select" ||
      target.isContentEditable === true
    );
  }

  function attachWorkspace(workspace) {
    if (state.workspaceAttached && state.changeHandler) {
      try {
        workspace.removeChangeListener(state.changeHandler);
      } catch (error) {
        // ignore
      }
    }
    state.workspaceAttached = true;
    state.changeHandler = onWorkspaceChange;
    workspace.addChangeListener(state.changeHandler);
    // This build does not emit a viewport-change event when the user pans or
    // zooms, so wrap the workspace methods that implement it. The GUI itself
    // uses the same approach for its saved metrics. Overlays are fixed-position
    // elements, so without this the markers stay behind while the canvas moves.
    hookWorkspaceMotion(workspace);
    try {
      if (state.observer) state.observer.disconnect();
      if (window.ResizeObserver) {
        state.observer = new ResizeObserver(() => layout());
        state.observer.observe(workspace.getParentSvg());
      }
    } catch (error) {
      // ResizeObserver is optional.
    }
  }

  function hookWorkspaceMotion(workspace) {
    if (!workspace) return;
    const wrap = (property) => {
      const original = workspace[property];
      if (typeof original !== "function") return;
      if (original.__penguinAiWrapped) return;
      const wrapped = function (...args) {
        const result = original.apply(this, args);
        onViewportMoved();
        return result;
      };
      wrapped.__penguinAiWrapped = true;
      wrapped.__penguinAiOriginal = original;
      workspace[property] = wrapped;
    };
    try {
      wrap("translate");
      wrap("zoom");
      wrap("scroll");
      const scrollbar = workspace.scrollbar;
      if (scrollbar && typeof scrollbar.set === "function" && !scrollbar.set.__penguinAiWrapped) {
        const originalSet = scrollbar.set.bind(scrollbar);
        const wrappedSet = function (...args) {
          const result = originalSet(...args);
          onViewportMoved();
          return result;
        };
        wrappedSet.__penguinAiWrapped = true;
        scrollbar.set = wrappedSet;
      }
    } catch (error) {
      // Panning still works; only overlay tracking would be affected.
    }
  }

  // Called for every pan/zoom step. Positions are recomputed at most once per
  // animation frame, so dragging stays smooth even with many markers.
  function onViewportMoved() {
    if (!issueBadges.size && !(note && !note.hidden) && !state.prediction) return;
    ensureTracking();
  }

  function onWorkspaceChange(event) {
    if (!event) return;
    if (
      event.type === "create" ||
      event.type === "change" ||
      event.type === "move"
    ) {
      if (event.blockId) state.lastEditedId = event.blockId;
    }
    if (event.type === "delete" && event.blockId === state.lastEditedId) {
      state.lastEditedId = null;
    }
    const passive =
      event.type === "ui" ||
      event.type === "viewport_change" ||
      event.element === "selected";
    if (!passive) {
      state.predictionModel = null;
      if (
        event.type === "create" ||
        event.type === "change" ||
        event.type === "delete"
      ) {
        scheduleAnalysis();
      }
    }
    schedulePrediction(passive ? 120 : 280);
    layout();
    if (event.type !== "ui") {
      positionPrediction();
      positionIssueBadges();
    }
  }

  function layout() {
    if (!root) return;
    let workspace = state.workspace;
    // The Blocks component disposes and recreates its workspace when the
    // Code/Costumes/Sounds tab changes, which also drops the pan hooks. Prefer
    // the live workspace and re-attach when it has been replaced.
    const live = getWorkspace();
    if (live && live !== workspace) {
      workspace = live;
      state.workspace = workspace;
      attachWorkspace(workspace);
    }
    workspace = workspace || getWorkspace();
    if (!workspace) {
      hidePrediction();
      hideNote();
      return;
    }
    let rect;
    try {
      rect = workspace.getParentSvg().getBoundingClientRect();
    } catch (error) {
      rect = null;
    }
    if (!rect || rect.width < 100 || rect.height < 100) {
      hidePrediction();
      hideNote();
      return;
    }
    if (toast) {
      toast.style.left = `${Math.round(rect.left + rect.width / 2)}px`;
      toast.style.top = `${Math.round(rect.bottom - 52)}px`;
    }
    if (state.prediction) positionPrediction();
    positionIssueBadges();
    if (note && !note.hidden) positionNote();
    if (issueBadges.size || (note && !note.hidden) || state.prediction) {
      ensureTracking();
    }
  }

  function isDragging() {
    try {
      const workspace = state.workspace;
      if (workspace && typeof workspace.isDragging === "function" && workspace.isDragging()) {
        return true;
      }
      const gesture = workspace && workspace.currentGesture_;
      if (gesture && typeof gesture.isDragging === "function" && gesture.isDragging()) {
        return true;
      }
      const selected = window.ScratchBlocks && window.ScratchBlocks.selected;
      if (selected && selected.isDragging && selected.isDragging()) return true;
    } catch (error) {
      return false;
    }
    return false;
  }

  function isShadowBlock(block) {
    if (!block) return true;
    try {
      return typeof block.isShadow === "function"
        ? block.isShadow()
        : Boolean(block.isShadow);
    } catch (error) {
      return true;
    }
  }

  function inputType(block, input) {
    // The discovered catalog describes this build's blocks exactly, including
    // colour pickers, menus and extension sockets.
    const catalogType =
      Core && Core.inputKind ? Core.inputKind(block.type, input.name) : null;
    if (catalogType === "boolean") return "Boolean";
    if (catalogType === "number") return "Number";
    if (catalogType === "text") return "String";
    if (catalogType === "menu" || catalogType === "colour") return catalogType;

    // Fall back to the connection's real type. This build only populates
    // `check_`, so use that rather than guessing from the input name.
    const check = connectionCheck(input.connection);
    if (Array.isArray(check) && check.length) {
      if (check.includes("Boolean")) return "Boolean";
      if (check.includes("Number")) return "Number";
      if (check.includes("Colour")) return "colour";
      return "String";
    }
    const name = String(input.name || "");
    if (name === "CONDITION" || name.indexOf("OPERAND") === 0) return "Boolean";
    if (
      name === "NUM" ||
      name === "NUM1" ||
      name === "NUM2" ||
      name === "STEPS" ||
      name === "DEGREES" ||
      name === "X" ||
      name === "Y" ||
      name === "DX" ||
      name === "DY" ||
      name === "DIRECTION" ||
      name === "DURATION" ||
      name === "SECS" ||
      name === "TIMES" ||
      name === "SIZE" ||
      name === "CHANGE" ||
      name === "VALUE" ||
      name === "LETTER"
    ) {
      return "Number";
    }
    return "String";
  }

  function emptyValueInput(block) {
    const inputs = block && block.inputList ? block.inputList : [];
    const valueType =
      window.ScratchBlocks && window.ScratchBlocks.INPUT_VALUE !== undefined
        ? window.ScratchBlocks.INPUT_VALUE
        : 1;
    for (const input of inputs) {
      const connection = input.connection;
      if (!connection || connection.targetConnection) continue;
      if (connection.type !== valueType) continue;
      if (!input.name || !input.name.trim()) continue;
      return { name: input.name, type: inputType(block, input) };
    }
    return null;
  }

  function emptyStatementInput(block) {
    const inputs = block && block.inputList ? block.inputList : [];
    const statementType =
      window.ScratchBlocks && window.ScratchBlocks.NEXT_STATEMENT !== undefined
        ? window.ScratchBlocks.NEXT_STATEMENT
        : 3;
    for (const input of inputs) {
      const connection = input.connection;
      if (!connection || connection.targetConnection) continue;
      if (connection.type !== statementType) continue;
      if (!input.name || !input.name.trim()) continue;
      // Only offer to fill a C-block's own branch, not the implicit next
      // socket that every statement block also exposes.
      if (input.name !== "SUBSTACK" && input.name !== "SUBSTACK2") continue;
      return input.name;
    }
    return null;
  }

  function getPredictionTarget() {
    const workspace = state.workspace;
    if (!workspace) return null;
    let block = null;
    try {
      const selected = window.ScratchBlocks && window.ScratchBlocks.selected;
      if (selected && selected.workspace === workspace) block = selected;
    } catch (error) {
      // ignore
    }
    if (!block && state.lastEditedId) {
      block = workspace.getBlockById(state.lastEditedId);
    }
    if (!block) return null;
    if (
      block.workspace !== workspace ||
      isShadowBlock(block) ||
      block.isInsertionMarker_
    ) {
      return null;
    }

    const input = emptyValueInput(block);
    if (input) {
      return {
        mode: "input",
        block,
        anchorId: block.id,
        inputName: input.name,
        inputType: input.type,
      };
    }

    const substack = emptyStatementInput(block);
    if (substack) {
      // An empty loop/if body has no connection to hang a reporter on, but it
      // is the most useful place to suggest the first statement.
      return {
        mode: "substack",
        block,
        anchorId: block.id,
        inputName: substack,
      };
    }

    let tail = block;
    let guard = 0;
    while (tail.getNextBlock && tail.getNextBlock() && guard++ < 200000) {
      tail = tail.getNextBlock();
    }
    if (!tail || !tail.nextConnection || tail.nextConnection.isConnected()) {
      return null;
    }
    return { mode: "next", block: tail, anchorId: tail.id };
  }

  function connectionCheck(connection) {
    if (!connection) return null;
    try {
      if (connection.getCheck) return connection.getCheck();
    } catch (error) {
      // ignore
    }
    return connection.check_ || null;
  }

  function checkAccepts(connection, otherCheck) {
    const targetCheck = connectionCheck(connection);
    if (!targetCheck || !targetCheck.length) return true;
    if (!otherCheck || !otherCheck.length) return true;
    return targetCheck.some((type) => otherCheck.includes(type));
  }

  function probeConnections(opcode) {
    if (!opcode) return null;
    if (state.connectionCache.has(opcode)) {
      return state.connectionCache.get(opcode);
    }
    let shape = null;
    let block = null;
    try {
      if (!state.probeWorkspace && window.ScratchBlocks) {
        state.probeWorkspace = new window.ScratchBlocks.Workspace();
      }
      if (state.probeWorkspace) {
        block = state.probeWorkspace.newBlock(opcode);
        shape = {
          hasOutput: Boolean(block.outputConnection),
          hasPrevious: Boolean(block.previousConnection),
          outputCheck: connectionCheck(block.outputConnection),
          previousCheck: connectionCheck(block.previousConnection),
        };
      }
    } catch (error) {
      shape = null;
    } finally {
      if (block) {
        try {
          block.dispose(false);
        } catch (error) {
          // ignore
        }
      }
    }
    state.connectionCache.set(opcode, shape);
    return shape;
  }

  function predictionFits(tail, spec) {
    const shape = probeConnections(spec && spec.op);
    if (!shape) return false;
    if (tail.mode === "input") {
      if (!shape.hasOutput) return false;
      const input = tail.block.getInput && tail.block.getInput(tail.inputName);
      const connection = input && input.connection;
      if (!connection || connection.targetConnection) return false;
      return checkAccepts(connection, shape.outputCheck);
    }
    if (!shape.hasPrevious) return false;
    const connection =
      tail.mode === "substack"
        ? tail.block.getInput && tail.block.getInput(tail.inputName)
          ? tail.block.getInput(tail.inputName).connection
          : null
        : tail.block.nextConnection;
    if (!connection || connection.targetConnection) return false;
    return checkAccepts(connection, shape.previousCheck);
  }

  function getPredictionModel(target) {
    if (!target) return null;
    if (
      !state.predictionModel ||
      state.predictionModel.targetId !== target.id
    ) {
      state.predictionModel = {
        targetId: target.id,
        data: Core.buildPredictionModel(target, state.vm),
      };
    }
    return state.predictionModel.data;
  }

  function schedulePrediction(delay) {
    clearTimeout(state.predictionTimer);
    state.predictionTimer = setTimeout(updatePrediction, delay || 450);
  }

  function updatePrediction() {
    if (!state.predictions || !state.workspace || !state.vm) {
      hidePrediction();
      return;
    }
    if (isDragging()) {
      hidePrediction();
      return;
    }
    const target = state.vm.editingTarget;
    if (!target) {
      hidePrediction();
      return;
    }
    const workspace = getWorkspace();
    if (!workspace) {
      hidePrediction();
      return;
    }
    if (workspace !== state.workspace) {
      state.workspace = workspace;
      attachWorkspace(workspace);
      layout();
    }
    const tail = getPredictionTarget();
    if (!tail) {
      hidePrediction();
      return;
    }
    if (tail.mode === "input" && tail.inputType === "menu") {
      hidePrediction();
      return;
    }
    const model = getPredictionModel(target);
    const vmBlocks = (target.blocks && target.blocks._blocks) || {};
    const modelBlock = vmBlocks[tail.block.id] || tail.block;
    const spec = Core.predictNext(
      {
        mode: tail.mode,
        block: modelBlock,
        blocks: vmBlocks,
        inputName: tail.inputName,
        inputType: tail.inputType,
      },
      model
    );
    if (
      !spec ||
      (Core.isSpecComplete && !Core.isSpecComplete(spec)) ||
      !predictionFits(tail, spec)
    ) {
      hidePrediction();
      return;
    }
    state.prediction = {
      spec,
      anchorId: tail.anchorId,
      mode: tail.mode,
      inputName: tail.inputName,
    };
    if (predLabel) {
      predLabel.textContent =
        tail.mode === "input"
          ? "Input"
          : tail.mode === "substack"
          ? "Inside"
          : "Next";
    }
    predText.textContent = Core.labelPrediction(spec);
    predictionEl.hidden = false;
    positionPrediction();
    ensureTracking();
    clearTimeout(state.predictionHideTimer);
    state.predictionHideTimer = setTimeout(hidePrediction, 7000);
  }

  function hidePrediction() {
    if (predictionEl) predictionEl.hidden = true;
    state.prediction = null;
    clearTimeout(state.predictionHideTimer);
  }

  function positionPrediction() {
    if (!state.prediction || !state.workspace) return;
    const block = state.workspace.getBlockById(state.prediction.anchorId);
    if (!block || !block.getSvgRoot) {
      hidePrediction();
      return;
    }
    let blockRect;
    let workspaceRect;
    try {
      blockRect = block.getSvgRoot().getBoundingClientRect();
      workspaceRect = state.workspace.getParentSvg().getBoundingClientRect();
    } catch (error) {
      hidePrediction();
      return;
    }
    if (
      !blockRect ||
      blockRect.width < 2 ||
      blockRect.bottom < workspaceRect.top ||
      blockRect.top > workspaceRect.bottom
    ) {
      predictionEl.hidden = true;
      return;
    }
    predictionEl.hidden = false;
    const width = predictionEl.offsetWidth || 160;
    let left = blockRect.right + 10;
    if (left + width > workspaceRect.right - 8) {
      left = blockRect.left - width - 10;
    }
    if (left < workspaceRect.left + 8) {
      left = Math.max(workspaceRect.left + 8, workspaceRect.right - width - 8);
    }
    let top = blockRect.bottom - 26;
    top = Math.max(
      workspaceRect.top + 8,
      Math.min(workspaceRect.bottom - 32, top)
    );
    predictionEl.style.left = `${Math.round(left)}px`;
    predictionEl.style.top = `${Math.round(top)}px`;
  }

  function disposeBlocks(workspace, ids) {
    const blocks = [];
    ids.forEach((id) => {
      const rootBlock = workspace.getBlockById(id);
      if (rootBlock && rootBlock.getDescendants) {
        blocks.push(...rootBlock.getDescendants(false));
      } else if (rootBlock) {
        blocks.push(rootBlock);
      }
    });
    blocks.reverse().forEach((block) => {
      if (block && block.workspace) block.dispose(false);
    });
  }

  function acceptPrediction() {
    const current = state.prediction;
    if (!current) return;
    const workspace = state.workspace;
    const anchor = workspace && workspace.getBlockById(current.anchorId);
    if (!anchor) {
      hidePrediction();
      return;
    }
    let connection = null;
    if (current.mode === "input") {
      const input = anchor.getInput && anchor.getInput(current.inputName);
      connection = input ? input.connection : null;
    } else if (current.mode === "substack") {
      const input = anchor.getInput && anchor.getInput(current.inputName);
      connection = input ? input.connection : null;
    } else {
      connection = anchor.nextConnection;
    }
    if (!connection || connection.isConnected()) {
      hidePrediction();
      return;
    }

    let ids = [];
    let inserted = null;
    const beforeTopBlocks = new Set();
    try {
      workspace.getTopBlocks(false).forEach((item) => beforeTopBlocks.add(item.id));
      const dom = window.ScratchBlocks.Xml.textToDom(
        Core.buildPredictionXml(current.spec)
      );
      window.ScratchBlocks.Events.setGroup(true);
      ids = window.ScratchBlocks.Xml.domToWorkspace(dom, workspace);
      inserted = ids.length && workspace.getBlockById(ids[0]);
    } catch (error) {
      disposeBlocks(
        workspace,
        workspace
          .getTopBlocks(false)
          .filter((item) => !beforeTopBlocks.has(item.id))
          .map((item) => item.id)
      );
      hidePrediction();
      return;
    } finally {
      try {
        window.ScratchBlocks.Events.setGroup(false);
      } catch (error) {
        // ignore
      }
    }

    if (!inserted) {
      hidePrediction();
      return;
    }
    try {
      if (current.mode === "input") {
        if (!inserted.outputConnection) throw new Error("missing output");
        connection.connect(inserted.outputConnection);
      } else {
        if (!inserted.previousConnection) throw new Error("missing previous");
        connection.connect(inserted.previousConnection);
      }
    } catch (error) {
      disposeBlocks(workspace, [inserted.id]);
      hidePrediction();
      return;
    }

    hidePrediction();
    if (inserted.select) inserted.select();
    state.lastEditedId = inserted.id;
    state.predictionModel = null;
    showToast(`Added ${Core.labelPrediction(current.spec)}`, "Undo", () => {
      disposeBlocks(workspace, [inserted.id]);
      showToast("Removed the predicted block");
      state.predictionModel = null;
      scheduleAnalysis(200);
    });
    scheduleAnalysis(250);
    schedulePrediction(500);
  }

  function scheduleAnalysis(delay) {
    clearTimeout(state.analysisTimer);
    state.analysisTimer = setTimeout(runAnalysis, delay || 250);
  }

  function probeHatShape(opcode) {
    const runtime = state.vm && state.vm.runtime;
    if (runtime && typeof runtime.getIsHat === "function") {
      try {
        if (runtime.getIsHat(opcode)) return true;
      } catch (error) {
        // fall through to definition sniffing
      }
    }
    const definitions = window.ScratchBlocks && window.ScratchBlocks.Blocks;
    const definition = definitions && definitions[opcode];
    if (definition && typeof definition.init === "function") {
      return /shape_hat/.test(String(definition.init));
    }
    return false;
  }

  function topOpcodeSet() {
    const opcodes = new Set();
    const targets = (state.vm && state.vm.runtime && state.vm.runtime.targets) || [];
    targets.forEach((target) => {
      const blocks = target && target.blocks;
      if (!blocks) return;
      let scriptIds = [];
      if (blocks.getScripts) {
        scriptIds = blocks.getScripts();
      } else if (blocks._blocks) {
        scriptIds = Object.keys(blocks._blocks).filter(
          (id) => blocks._blocks[id] && blocks._blocks[id].topLevel
        );
      }
      scriptIds.forEach((id) => {
        const block = blocks._blocks && blocks._blocks[id];
        if (block && !block.shadow && block.opcode) opcodes.add(block.opcode);
      });
    });
    return opcodes;
  }

  function hatInfo() {
    const definitions = window.ScratchBlocks && window.ScratchBlocks.Blocks;
    if (definitions) {
      const types = Object.keys(definitions);
      if (types.length !== state.hatDefinitionCount) {
        state.hatDefinitionCount = types.length;
        state.hatShapeCache.clear();
        state.connectionCache.clear();
        state.hatOpcodes.clear();
      }
    }
    topOpcodeSet().forEach((opcode) => {
      if (state.hatOpcodes.has(opcode)) return;
      let hat = state.hatShapeCache.get(opcode);
      if (hat === undefined) {
        hat = probeHatShape(opcode);
        state.hatShapeCache.set(opcode, hat);
      }
      if (hat) state.hatOpcodes.add(opcode);
    });
    return { hatBlockIds: null, hatOpcodes: state.hatOpcodes };
  }

  function runAnalysis() {
    if (!state.vm) return;
    let result;
    try {
      result = Core.analyzeProject(state.vm, hatInfo());
    } catch (error) {
      result = { issues: [] };
    }
    state.issues = (result && result.issues) || [];
    renderIssues();
  }

  function allIssues() {
    return state.runtimeIssues.concat(state.issues).sort((a, b) => {
      const rank = { error: 0, warning: 1, info: 2 };
      return (rank[a.severity] || 3) - (rank[b.severity] || 3);
    });
  }

  function highestSeverity(group) {
    if (group.some((issue) => issue.severity === "error")) return "error";
    if (group.some((issue) => issue.severity === "warning")) return "warning";
    return "info";
  }

  function renderIssues() {
    if (!issueLayer) return;
    const previous = noteBlockId;
    issueLayer.textContent = "";
    issueBadges = new Map();
    const groups = new Map();
    const editingId =
      state.vm && state.vm.editingTarget && state.vm.editingTarget.id;
    allIssues().forEach((issue) => {
      if (!issue.blockId) return;
      if (editingId && issue.targetId && issue.targetId !== editingId) return;
      if (!groups.has(issue.blockId)) groups.set(issue.blockId, []);
      groups.get(issue.blockId).push(issue);
    });
    groups.forEach((group, blockId) => {
      const severity = highestSeverity(group);
      const badge = document.createElement("button");
      badge.type = "button";
      badge.className = "pai-block-issue";
      badge.dataset.severity = severity;
      badge.textContent = severity === "info" ? "i" : "!";
      badge.setAttribute(
        "aria-label",
        group.map((issue) => issue.message).join(" ")
      );
      badge.addEventListener("pointerenter", () => showNote(group, badge));
      badge.addEventListener("pointerleave", scheduleHideNote);
      badge.addEventListener("focus", () => showNote(group, badge));
      badge.addEventListener("blur", scheduleHideNote);
      badge.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        showNote(group, badge);
        revealIssue(group[0]);
      });
      issueLayer.appendChild(badge);
      issueBadges.set(blockId, badge);
    });
    positionIssueBadges();
    if (issueBadges.size) ensureTracking();
    if (note && !note.hidden && previous && groups.has(previous)) {
      if (!notePinned) showNote(groups.get(previous), issueBadges.get(previous));
    } else if (note && !note.hidden) {
      hideNote();
    }
  }

  function positionIssueBadges() {
    if (!issueLayer) return;
    const workspace = state.workspace;
    if (!workspace) {
      issueBadges.forEach((badge) => {
        badge.hidden = true;
      });
      return;
    }
    let workspaceRect;
    try {
      workspaceRect = workspace.getParentSvg().getBoundingClientRect();
    } catch (error) {
      workspaceRect = null;
    }
    if (!workspaceRect || workspaceRect.width < 2) {
      issueBadges.forEach((badge) => {
        badge.hidden = true;
      });
      return;
    }
    issueBadges.forEach((badge, blockId) => {
      const block = workspace.getBlockById(blockId);
      if (!block || !block.getSvgRoot || block.workspace !== workspace) {
        badge.hidden = true;
        return;
      }
      let rect;
      try {
        rect = block.getSvgRoot().getBoundingClientRect();
      } catch (error) {
        rect = null;
      }
      if (
        !rect ||
        rect.width < 2 ||
        rect.bottom < workspaceRect.top ||
        rect.top > workspaceRect.bottom ||
        rect.right < workspaceRect.left ||
        rect.left > workspaceRect.right
      ) {
        badge.hidden = true;
        return;
      }
      badge.hidden = false;
      const left = `${Math.round(
        Math.min(
          workspaceRect.right - 22,
          Math.max(workspaceRect.left + 4, rect.right + 4)
        )
      )}px`;
      const top = `${Math.round(
        Math.max(
          workspaceRect.top + 4,
          Math.min(workspaceRect.bottom - 22, rect.top + rect.height / 2 - 9)
        )
      )}px`;
      if (badge.style.left !== left) badge.style.left = left;
      if (badge.style.top !== top) badge.style.top = top;
    });
  }

  function showNote(group, badge) {
    if (!note || !badge || !group || !group.length) return;
    cancelHideNote();
    const first = group[0];
    notePinned = false;
    noteBlockId = first.blockId;
    note.dataset.severity = highestSeverity(group);
    const meta = [first.targetName || "Project"];
    if (first.label) meta.push(first.label);
    noteHead.textContent = meta.join(" · ");
    noteBody.textContent = "";
    group.slice(0, 5).forEach((issue) => {
      const row = document.createElement("div");
      row.className = "pai-note-msg";
      row.dataset.severity = issue.severity;
      row.textContent = issue.message;
      noteBody.appendChild(row);
    });
    note.hidden = false;
    positionNote();
    ensureTracking();
  }

  // Reposition overlays only when something moved. A perpetual animation frame
  // loop here used to call getBoundingClientRect for every badge on every frame,
  // which is what made large projects feel sluggish.
  function ensureTracking() {
    if (trackingHandle !== null) return;
    trackingHandle = requestAnimationFrame(() => {
      trackingHandle = null;
      positionIssueBadges();
      if (note && !note.hidden) positionNote();
      if (state.prediction) positionPrediction();
    });
  }

  function positionNote() {
    if (!note || note.hidden || !noteBlockId) return;
    const badge = issueBadges.get(noteBlockId);
    if (!badge || badge.hidden) {
      hideNote();
      return;
    }
    let anchor;
    try {
      anchor = badge.getBoundingClientRect();
    } catch (error) {
      hideNote();
      return;
    }
    const width = note.offsetWidth || 280;
    const height = note.offsetHeight || 80;
    let left = anchor.right + 6;
    if (left + width > window.innerWidth - 8) {
      left = anchor.left - width - 6;
    }
    left = Math.max(8, Math.min(window.innerWidth - width - 8, left));
    const top = Math.max(
      8,
      Math.min(window.innerHeight - height - 8, anchor.top - 4)
    );
    note.style.left = `${Math.round(left)}px`;
    note.style.top = `${Math.round(top)}px`;
  }

  function scheduleHideNote() {
    if (notePinned) return;
    clearTimeout(noteHideTimer);
    noteHideTimer = setTimeout(hideNote, 180);
  }

  function cancelHideNote() {
    clearTimeout(noteHideTimer);
  }

  function hideNote() {
    clearTimeout(noteHideTimer);
    if (note) note.hidden = true;
    noteBlockId = null;
    notePinned = false;
  }

  function revealIssue(issue) {
    if (!state.vm) return;
    const target = state.vm.runtime.getTargetById(issue.targetId);
    if (!target) {
      showToast("That sprite is no longer in the project.");
      return;
    }
    const center = () => centerOnBlock(issue.blockId);
    if (!state.vm.editingTarget || state.vm.editingTarget.id !== issue.targetId) {
      let done = false;
      const once = () => {
        if (done) return;
        done = true;
        setTimeout(center, 40);
      };
      try {
        if (state.vm.once) state.vm.once("workspaceUpdate", once);
      } catch (error) {
        // ignore
      }
      try {
        state.vm.setEditingTarget(issue.targetId);
      } catch (error) {
        // ignore
      }
      setTimeout(once, 450);
    } else {
      center();
    }
  }

  function centerOnBlock(blockId) {
    const workspace = state.workspace || getWorkspace();
    if (!workspace || !blockId) return;
    const block = workspace.getBlockById(blockId);
    if (!block) {
      showToast("That block has moved or was deleted.");
      return;
    }
    try {
      workspace.centerOnBlock(blockId);
      if (block.select) block.select();
      if (workspace.glowBlock) {
        workspace.glowBlock(blockId, true);
        setTimeout(() => {
          try {
            workspace.glowBlock(blockId, false);
          } catch (error) {
            // ignore
          }
        }, 1500);
      }
    } catch (error) {
      // ignore
    }
  }

  // ── Runtime performance sampling ──────────────────────────────────────────
  // Static cost checks cannot see which script is actually hogging the frame.
  // While a project runs, Sequencer.stepThread is wrapped with two
  // performance.now() calls. That method is called once per running script per
  // frame, so the overhead is negligible, and unlike frame-pacing heuristics it
  // measures the real cost of each stack, including warp-mode custom blocks
  // that block the whole frame. Costs are kept in a rolling window and only
  // stacks that dominate the measured time are reported.

  const PERF_WINDOW_MS = 6000;
  const PERF_CHECK_MS = 2500;
  const PERF_MIN_STACK_MS = 120;
  const PERF_MIN_SHARE = 0.35;

  function perfReset() {
    state.perf = {
      running: false,
      sampling: false,
      original: null,
      stacks: new Map(),
      windowStart: 0,
      checkTimer: null,
      lastReportAt: 0,
    };
  }

  function startRuntimeWatch(vm) {
    if (!vm || !vm.runtime) return;
    // A run can start again before its stop event arrives; never wrap the
    // already-wrapped function or every step would be counted twice.
    if (state.perf && state.perf.running) return;
    perfReset();
    const sequencer = vm.runtime.sequencer;
    if (!sequencer || typeof sequencer.stepThread !== "function") return;

    const perf = state.perf;
    perf.running = true;
    perf.sampling = true;
    perf.original = sequencer.stepThread;
    perf.windowStart = Date.now();

    const original = perf.original;
    sequencer.stepThread = function timedStepThread(thread) {
      const start = performance.now();
      try {
        return original.call(this, thread);
      } finally {
        if (state.perf.sampling) {
          const elapsed = performance.now() - start;
          const target = originalTarget(thread && thread.target);
          const topBlock = thread && thread.topBlock;
          if (target && topBlock) {
            const key = target.id + ":" + topBlock;
            const entry = perf.stacks.get(key) || {
              targetId: target.id,
              targetName:
                (target.sprite && target.sprite.name) ||
                (typeof target.getName === "function" && target.getName()) ||
                "Target",
              blockId: topBlock,
              ms: 0,
              runs: 0,
            };
            entry.ms += elapsed;
            entry.runs += 1;
            perf.stacks.set(key, entry);
          }
        }
      }
    };

    perf.checkTimer = setInterval(() => analyzePerformance(), PERF_CHECK_MS);
  }

  function originalTarget(target) {
    if (!target) return null;
    if (target.isOriginal) return target;
    const clones = target.sprite && target.sprite.clones;
    if (Array.isArray(clones)) {
      for (const clone of clones) {
        if (clone && clone.isOriginal) return clone;
      }
    }
    return target;
  }

  function stopRuntimeWatch(vm) {
    const perf = state.perf;
    if (!perf) return;
    perf.running = false;
    perf.sampling = false;
    clearInterval(perf.checkTimer);
    perf.checkTimer = null;
    const sequencer = vm && vm.runtime && vm.runtime.sequencer;
    if (sequencer && perf.original) sequencer.stepThread = perf.original;
    perf.original = null;
  }

  function analyzePerformance() {
    const perf = state.perf;
    if (!perf || !perf.sampling || !perf.stacks.size) return;
    const now = Date.now();
    if (now - perf.windowStart < PERF_WINDOW_MS) return;

    let total = 0;
    perf.stacks.forEach((entry) => {
      total += entry.ms;
    });
    if (total < PERF_MIN_STACK_MS) {
      perf.stacks.clear();
      perf.windowStart = now;
      return;
    }

    const ranked = Array.from(perf.stacks.values()).sort((a, b) => b.ms - a.ms);
    const top = ranked[0];
    perf.stacks.clear();
    perf.windowStart = now;
    if (!top || top.ms < PERF_MIN_STACK_MS) return;
    if (top.ms / total < PERF_MIN_SHARE) return;
    if (now - perf.lastReportAt < 10000) return;
    perf.lastReportAt = now;

    const seconds = (PERF_WINDOW_MS / 1000).toFixed(0);
    const message =
      "This stack used about " +
      Math.round(top.ms) +
      " ms of script time in the last " +
      seconds +
      "s (" +
      Math.round((top.ms / total) * 100) +
      "% of measured script time, " +
      top.runs.toLocaleString() +
      " thread steps). Move expensive work out of its loop, cache repeated lookups, or add a small wait.";

    const item = {
      code: "perf-runtime-slow",
      severity: "warning",
      category: "performance",
      message,
      targetId: top.targetId,
      targetName: top.targetName,
      blockId: top.blockId,
      label: "slow stack",
      runtime: true,
    };

    const existingIndex = state.runtimeIssues.findIndex(
      (issue) =>
        issue.code === "perf-runtime-slow" &&
        issue.targetId === item.targetId &&
        issue.blockId === item.blockId
    );
    if (existingIndex !== -1) {
      const existing = state.runtimeIssues[existingIndex];
      if (existing.message === message) return;
      state.runtimeIssues.splice(existingIndex, 1);
    }
    state.runtimeIssues = [item].concat(state.runtimeIssues).slice(0, 6);
    renderIssues();
  }

  function showToast(text, actionLabel, action) {
    if (!toast) return;
    toastText.textContent = String(text || "");
    toastAction.hidden = !actionLabel;
    toastAction.textContent = actionLabel || "";
    if (actionLabel && action) {
      toastAction.onclick = () => {
        hideToast();
        action();
      };
    } else {
      toastAction.onclick = null;
    }
    toast.hidden = false;
    layout();
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(hideToast, 5600);
  }

  function hideToast() {
    if (toast) toast.hidden = true;
    clearTimeout(state.toastTimer);
  }

  function addRuntimeIssue(issue) {
    if (!issue || !issue.message) return;
    const item = {
      code: issue.code || "runtime-error",
      severity: "error",
      message: issue.message,
      targetId:
        issue.targetId ||
        (state.vm && state.vm.editingTarget && state.vm.editingTarget.id),
      targetName: issue.targetName || "Current sprite",
      blockId: issue.blockId,
      label: issue.label || "runtime",
      runtime: true,
    };
    state.runtimeIssues = [item]
      .concat(
        state.runtimeIssues.filter(
          (existing) => existing.message !== item.message
        )
      )
      .slice(0, 6);
    renderIssues();
    const now = Date.now();
    if (now - state.lastRuntimeToast > 4000) {
      state.lastRuntimeToast = now;
      const first = item;
      showToast("Runtime error in this script", "Show", () => revealIssue(first));
    }
  }

  function attachVM(vm) {
    if (!vm || typeof vm.on !== "function") return;
    vm.on("BLOCK_STACK_ERROR", (data) => {
      const target = vm.editingTarget;
      addRuntimeIssue({
        message:
          "Runtime error: " +
          String((data && data.value) || "unknown error")
            .split("\n")[0]
            .slice(0, 220),
        targetId: target && target.id,
        targetName:
          (target &&
            ((target.sprite && target.sprite.name) || target.getName())) ||
          "Current sprite",
        blockId: data && data.id,
        label: "error in this script",
      });
    });
    vm.on("COMPILE_ERROR", (target, error) => {
      addRuntimeIssue({
        message:
          "Compile error: " +
          String((error && error.message) || error || "unknown error").slice(
            0,
            220
          ),
        targetId: target && target.id,
        targetName:
          (target &&
            ((target.sprite && target.sprite.name) || target.getName())) ||
          "Current sprite",
        label: "could not compile",
      });
    });
    vm.on("PROJECT_RUN_START", () => {
      // Runtime errors belong to the previous run; a fresh run starts clean.
      if (state.runtimeIssues.length) {
        state.runtimeIssues = [];
        renderIssues();
      }
      startRuntimeWatch(vm);
    });
    vm.on("PROJECT_RUN_STOP", () => {
      stopRuntimeWatch(vm);
      scheduleAnalysis(120);
    });
    vm.on("workspaceUpdate", () => {
      state.lastEditedId = null;
      state.predictionModel = null;
      hidePrediction();
      // Extension menus and the flyout are rebuilt per target, so refresh the
      // discovered metadata before the next prediction.
      refreshCatalog();
      schedulePrediction(450);
      scheduleAnalysis(160);
      layout();
    });
    vm.on("targetsUpdate", () => {
      state.predictionModel = null;
      refreshCatalog();
      scheduleAnalysis(180);
      layout();
    });
  }

  // Builds block metadata from the live scratch-blocks instance so inputs,
  // shadows and dropdown options match this exact editor build (including
  // extensions) instead of a hand-maintained table. Re-run when the toolbox
  // changes, because extension menus are populated per target.
  function refreshCatalog() {
    if (!window.PenguinAIMeta || !Core || !Core.setCatalog) return;
    const workspace = state.workspace || getWorkspace();
    if (!workspace) return;
    try {
      const catalog = window.PenguinAIMeta.buildCatalog(
        window.ScratchBlocks,
        workspace
      );
      if (catalog && catalog.size) {
        Core.setCatalog(catalog);
        state.catalogSize = catalog.size;
      }
    } catch (error) {
      // Keep whatever catalog is already in place.
    }
  }

  // The Asset Loading extension exists as a real file so packaged projects can
  // include it. In the editor nothing is deferred, but registering it keeps its
  // blocks available and makes projects that use them open cleanly.
  function registerAssetLoadingExtension() {
    if (state.assetLoadingRegistered) return;
    const vm = state.vm;
    if (!vm || !vm.extensionManager) return;
    const manager = vm.extensionManager;
    try {
      if (
        typeof manager.isExtensionLoaded === "function" &&
        manager.isExtensionLoaded("penguinAssetLoading")
      ) {
        state.assetLoadingRegistered = true;
        return;
      }
      if (!window.PenguinAssetLoading) return;
      // Builtin registration avoids a network fetch and a relative-path
      // dependency, and keeps the editor working offline.
      manager.addBuiltinExtension("penguinAssetLoading", function (runtime) {
        return window.PenguinAssetLoading.create(runtime);
      });
      Promise.resolve(manager.loadExtensionURL("penguinAssetLoading")).catch(
        function () {
          // Extension registration is optional.
        }
      );
      state.assetLoadingRegistered = true;
    } catch (error) {
      // Never let an optional extension break the editor.
    }
  }

  function boot() {
    if (!window.vm || !window.ScratchBlocks) {
      setTimeout(boot, 250);
      return;
    }
    const workspace = getWorkspace();
    if (!workspace) {
      setTimeout(boot, 250);
      return;
    }
    state.vm = window.vm;
    state.workspace = workspace;
    if (!root) buildUI();
    attachWorkspace(workspace);
    attachVM(state.vm);
    registerAssetLoadingExtension();
    refreshCatalog();
    layout();
    runAnalysis();
    schedulePrediction(900);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
