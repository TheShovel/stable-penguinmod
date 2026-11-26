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
    lastEditedId: null,
    prediction: null,
    predictionModel: null,
    predictionTimer: null,
    predictionHideTimer: null,
    // Cache of block shapes used by prediction's connection check. The
    // analyzer's hat probing (hatOpcodes / hatShapeCache / hatDefinitionCount)
    // went with the check system.
    connectionCache: new Map(),
    probeWorkspace: null,
    toastTimer: null,
    observer: null,
  };

  let root;
  let trackingHandle = null;
  let predictionEl;
  let predLabel;
  let predText;
  let toast;
  let toastText;
  let toastAction;

  // This module hooks methods and events that belong to scratch-blocks and the
  // VM (workspace change listeners, viewport methods, VM events, timers). Any
  // exception thrown from those call sites propagates into Scratch's own code
  // and can break panning, script execution or the React tree. Run every such
  // callback through this so a bug in the assistant can never take the editor
  // down with it.
  function guarded(fn) {
    return function () {
      try {
        return fn.apply(this, arguments);
      } catch (error) {
        // Deliberately swallowed: the assistant is an accessory, the editor is
        // not. Failing loudly here would be worse than the original bug.
        return undefined;
      }
    };
  }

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

    predictionEl = document.getElementById("penguin-ai-prediction");
    predLabel = predictionEl.querySelector(".pai-pred-label");
    predText = predictionEl.querySelector(".pai-pred-text");
    toast = document.getElementById("penguin-ai-toast");
    toastText = toast.querySelector(".pai-toast-text");
    toastAction = toast.querySelector(".pai-toast-action");

    predictionEl.addEventListener("click", acceptPrediction);
    predictionEl.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        acceptPrediction();
      }
    });

    document.addEventListener("keydown", guarded(onKeyDown), true);
    document.addEventListener("pointerdown", guarded(onPointerDown), true);
    document.addEventListener("pointerup", guarded(onPointerUp), true);
    window.addEventListener("resize", guarded(layout));
    // Panning the workspace fires `wheel` dozens of times per gesture and each
    // scroll tick can fire too. Repositioning used to run synchronously on
    // every one of those events, and each pass calls getBoundingClientRect per
    // marker - a forced layout per event. Coalesce into one pass per frame.
    window.addEventListener("scroll", onViewportMoved, true);
    document.addEventListener("wheel", onViewportMoved, true);
  }

  function onKeyDown(event) {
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
  }

  function onPointerUp(event) {
    if (root && root.contains(event.target)) return;
    if (
      event.target.closest &&
      (event.target.closest(".blocklyWorkspace") ||
        event.target.closest(".blocklyFlyout") ||
        event.target.closest(".blocklyToolboxDiv"))
    ) {
      setTimeout(guarded(() => schedulePrediction(250)), 0);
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
    state.changeHandler = guarded(onWorkspaceChange);
    workspace.addChangeListener(state.changeHandler);
    // This build does not emit a viewport-change event when the user pans or
    // zooms, so wrap the workspace methods that implement it. The GUI itself
    // uses the same approach for its saved metrics. Overlays are fixed-position
    // elements, so without this the markers stay behind while the canvas moves.
    hookWorkspaceMotion(workspace);
    try {
      if (state.observer) state.observer.disconnect();
      if (window.ResizeObserver) {
        state.observer = new ResizeObserver(guarded(() => layout()));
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
        // Never let overlay bookkeeping break the pan itself.
        try {
          onViewportMoved();
        } catch (error) {
          // ignore
        }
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
      // Zoom controls and some code paths call setScale directly rather than
      // zoom(), which is what would otherwise leave the counter-scaled markers
      // at a stale size after a zoom.
      wrap("setScale");
      const scrollbar = workspace.scrollbar;
      if (scrollbar && typeof scrollbar.set === "function" && !scrollbar.set.__penguinAiWrapped) {
        const originalSet = scrollbar.set.bind(scrollbar);
        const wrappedSet = function (...args) {
          const result = originalSet(...args);
          try {
            onViewportMoved();
          } catch (error) {
            // ignore
          }
          return result;
        };
        wrappedSet.__penguinAiWrapped = true;
        scrollbar.set = wrappedSet;
      }
    } catch (error) {
      // Panning still works; only overlay tracking would be affected.
    }
  }

  // Called for every pan/zoom step. The only overlay left is the prediction
  // chip, which is fixed-positioned HTML and so has to be repositioned; the
  // work is coalesced to one pass per animation frame.
  function onViewportMoved() {
    if (!state.prediction) return;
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
    // `move` fires continuously while a block is dragged. Treat it like a
    // viewport change: nothing structural happened, so the model stays valid
    // and only the overlay position needs refreshing.
    const passive =
      event.type === "ui" ||
      event.type === "viewport_change" ||
      event.type === "move" ||
      event.element === "selected";
    if (!passive) state.predictionModel = null;
    schedulePrediction(passive ? 120 : 280);
    syncWorkspace();
    onViewportMoved();
  }

  // The Blocks component disposes and recreates its workspace when the
  // Code/Costumes/Sounds tab changes, which also drops the pan hooks. This is
  // cheap enough to run on every event; measuring is not, so it is separated.
  function syncWorkspace() {
    const workspace = state.workspace;
    const live = getWorkspace();
    if (live && live !== workspace) {
      state.workspace = live;
      attachWorkspace(live);
      return live;
    }
    return workspace || live;
  }

  function layout() {
    if (!root) return;
    const workspace = syncWorkspace();
    if (!workspace) {
      hidePrediction();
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
      return;
    }
    if (toast) {
      toast.style.left = `${Math.round(rect.left + rect.width / 2)}px`;
      toast.style.top = `${Math.round(rect.bottom - 52)}px`;
    }
    if (state.prediction) {
      positionPrediction();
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
    state.predictionTimer = setTimeout(guarded(updatePrediction), delay || 450);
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

  // Repositions the prediction chip at most once per animation frame. Panning
  // fires far more often than the browser paints, and each pass measures the
  // block and the workspace.
  function ensureTracking() {
    if (trackingHandle !== null) return;
    trackingHandle = requestAnimationFrame(guarded(() => {
      trackingHandle = null;
      if (state.prediction) positionPrediction();
    }));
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
    showToast(
      `Added ${Core.labelPrediction(current.spec)}`,
      "Undo",
      guarded(() => {
        disposeBlocks(workspace, [inserted.id]);
        showToast("Removed the predicted block");
        state.predictionModel = null;
      })
    );
    schedulePrediction(500);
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

  function attachVM(vm) {
    if (!vm || typeof vm.on !== "function") return;
    vm.on("workspaceUpdate", guarded(() => {
      state.lastEditedId = null;
      state.predictionModel = null;
      hidePrediction();
      // Extension menus and the flyout are rebuilt per target, so refresh the
      // discovered metadata before the next prediction.
      refreshCatalog();
      schedulePrediction(450);
      layout();
    }));
    vm.on("targetsUpdate", guarded(() => {
      state.predictionModel = null;
      refreshCatalog();
      layout();
    }));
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
    schedulePrediction(900);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
