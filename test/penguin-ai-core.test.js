"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../build/ai/penguin-ai-core.js");

function block(id, opcode, options = {}) {
  return {
    id,
    opcode,
    next: options.next || null,
    parent: options.parent || null,
    shadow: Boolean(options.shadow),
    topLevel: options.topLevel === undefined ? !options.parent : Boolean(options.topLevel),
    inputs: options.inputs || {},
    fields: options.fields || {},
    mutation: options.mutation,
  };
}

function target(options = {}) {
  const blocks = options.blocks || {};
  const scripts =
    options.scripts ||
    Object.keys(blocks).filter((id) => blocks[id] && !blocks[id].shadow && !blocks[id].parent);
  return {
    id: options.id || options.name || "target",
    isOriginal: true,
    isStage: Boolean(options.isStage),
    sprite: { name: options.name || "Sprite" },
    blocks: { _blocks: blocks, _scripts: scripts },
    variables: options.variables || {},
    lists: options.lists || {},
    getCostumes: () => (options.costumes || []).map((name) => ({ name })),
    getSounds: () => (options.sounds || []).map((name) => ({ name })),
  };
}

function vm(targets) {
  return {
    runtime: {
      targets,
      getTargetForStage: () => targets.find((item) => item.isStage),
      getTargetById: (id) => targets.find((item) => item.id === id),
    },
  };
}

function find(result, code) {
  return result.issues.find((issue) => issue.code === code);
}

function literal(blocks, id, opcode, name, value) {
  blocks[id] = block(id, opcode, {
    parent: undefined,
    shadow: true,
    fields: { [name]: { value } },
  });
}

function chain(blocks, ids) {
  for (let index = 0; index < ids.length - 1; index += 1) {
    blocks[ids[index]].next = ids[index + 1];
    blocks[ids[index + 1]].parent = ids[index];
  }
}

function inputShadow(blocks, parentId, inputName, id, opcode, fieldName, value) {
  literal(blocks, id, opcode, fieldName, value);
  blocks[id].parent = parentId;
  blocks[parentId].inputs[inputName] = { shadow: id };
}

test("numeric and common no-op checks are reported", () => {
  const blocks = {};
  const ids = [];
  const add = (id, opcode, options) => {
    blocks[id] = block(id, opcode, options);
    ids.push(id);
  };
  add("hat", "event_whenflagclicked");
  add("div", "operator_divide", { inputs: {} });
  add("mod", "operator_mod", { inputs: {} });
  add("sqrt", "operator_mathop", { fields: { OPERATOR: { value: "sqrt" } }, inputs: {} });
  add("letter", "operator_letterof", { inputs: {} });
  add("random", "operator_random", { inputs: {} });
  add("waitNeg", "control_wait", { inputs: {} });
  add("waitZero", "control_wait", { inputs: {} });
  add("repeatZero", "control_repeat", { inputs: { SUBSTACK: { shadow: "repeatBody" } } });
  add("repeatOne", "control_repeat", { inputs: { SUBSTACK: { shadow: "repeatBody2" } } });
  add("move", "motion_movesteps", { inputs: {} });
  add("turn", "motion_turnright", { inputs: {} });
  add("glide", "motion_glidesecstoxy", { inputs: {} });
  add("size", "looks_setsizeto", { inputs: {} });
  add("volume", "sound_setvolumeto", { inputs: {} });
  add("say", "looks_say", { inputs: {} });
  chain(blocks, ids);

  inputShadow(blocks, "div", "NUM1", "divA", "math_number", "NUM", 1);
  inputShadow(blocks, "div", "NUM2", "divB", "math_number", "NUM", 0);
  inputShadow(blocks, "mod", "NUM1", "modA", "math_number", "NUM", 1);
  inputShadow(blocks, "mod", "NUM2", "modB", "math_number", "NUM", 0);
  inputShadow(blocks, "sqrt", "NUM", "sqrtN", "math_number", "NUM", -1);
  inputShadow(blocks, "letter", "LETTER", "letterN", "math_number", "NUM", 0);
  inputShadow(blocks, "letter", "STRING", "letterS", "text", "TEXT", "abc");
  inputShadow(blocks, "random", "FROM", "randomFrom", "math_number", "NUM", 5);
  inputShadow(blocks, "random", "TO", "randomTo", "math_number", "NUM", 1);
  inputShadow(blocks, "waitNeg", "DURATION", "waitNegN", "math_number", "NUM", -1);
  inputShadow(blocks, "waitZero", "DURATION", "waitZeroN", "math_number", "NUM", 0);
  inputShadow(blocks, "repeatZero", "TIMES", "repeatZeroN", "math_number", "NUM", 0);
  inputShadow(blocks, "repeatOne", "TIMES", "repeatOneN", "math_number", "NUM", 1);
  inputShadow(blocks, "move", "STEPS", "moveN", "math_number", "NUM", 0);
  inputShadow(blocks, "turn", "DEGREES", "turnN", "math_number", "NUM", 0);
  inputShadow(blocks, "glide", "SECS", "glideN", "math_number", "NUM", -1);
  inputShadow(blocks, "glide", "X", "glideX", "math_number", "NUM", 0);
  inputShadow(blocks, "glide", "Y", "glideY", "math_number", "NUM", 0);
  inputShadow(blocks, "size", "SIZE", "sizeN", "math_number", "NUM", 0);
  inputShadow(blocks, "volume", "VOLUME", "volumeN", "math_number", "NUM", 150);
  inputShadow(blocks, "say", "MESSAGE", "sayText", "text", "TEXT", "");

  const result = Core.analyzeProject(vm([target({ blocks, scripts: ["hat"] })]));
  [
    "divide-by-zero",
    "mod-by-zero",
    "sqrt-negative",
    "bad-letter-index",
    "reversed-random-bounds",
    "negative-wait",
    "zero-wait",
    "zero-repeat",
    "repeat-one",
    "move-zero",
    "turn-zero",
    "negative-glide",
    "nonpositive-size",
    "volume-out-of-range",
    "empty-message",
  ].forEach((code) => assert.ok(find(result, code), code));
});

test("missing variables, lists, costumes, backdrops, sounds and sprites are surfaced", () => {
  const blocks = {};
  const ids = [];
  const add = (id, opcode, options) => {
    blocks[id] = block(id, opcode, options);
    ids.push(id);
  };
  add("hat", "event_whenflagclicked");
  add("setBad", "data_setvariableto", {
    fields: { VARIABLE: { name: "missing", id: "missingVar", value: "missing" } },
    inputs: {},
  });
  add("setGood", "data_setvariableto", {
    fields: { VARIABLE: { name: "x", id: "v1", value: "x" } },
    inputs: {},
  });
  add("listBad", "data_addtolist", {
    fields: { LIST: { name: "missingList", id: "missingListId", value: "missingList" } },
    inputs: {},
  });
  add("costume", "looks_switchcostumeto", { inputs: {} });
  add("backdrop", "looks_switchbackdropto", { inputs: {} });
  add("sound", "sound_play", { inputs: {} });
  add("goto", "motion_goto", { inputs: {} });
  add("touch", "sensing_touchingobject", { inputs: {} });
  chain(blocks, ids);
  inputShadow(blocks, "setGood", "VALUE", "setValue", "math_number", "NUM", 1);
  inputShadow(blocks, "costume", "COSTUME", "costumeId", "looks_costume", "COSTUME", "missingCostume");
  inputShadow(blocks, "backdrop", "BACKDROP", "backdropId", "looks_backdrops", "BACKDROP", "missingBackdrop");
  inputShadow(blocks, "sound", "SOUND_MENU", "soundId", "sound_sounds_menu", "SOUND_MENU", "missingSound");
  inputShadow(blocks, "goto", "TO", "gotoId", "motion_goto_menu", "TO", "MissingSprite");
  inputShadow(blocks, "touch", "TOUCHINGOBJECTMENU", "touchId", "sensing_touchingobjectmenu", "TOUCHINGOBJECTMENU", "MissingSprite");

  const stage = target({ name: "Stage", isStage: true, costumes: ["backdrop1"] });
  const sprite = target({
    name: "Sprite",
    blocks,
    scripts: ["hat"],
    costumes: ["costume1"],
    sounds: ["pop"],
    variables: { v1: { id: "v1", name: "x" } },
  });
  const result = Core.analyzeProject(vm([stage, sprite]));
  ["missing-variable", "missing-list", "missing-costume", "missing-backdrop", "missing-sound", "missing-sprite"].forEach((code) =>
    assert.ok(find(result, code), code)
  );
});

test("unreachable code, empty sockets, loops, and clone leaks are detected", () => {
  const blocks = {};
  const ids = [];
  const add = (id, opcode, options) => {
    blocks[id] = block(id, opcode, options);
    ids.push(id);
  };
  add("hat", "event_whenflagclicked");
  add("forever", "control_forever", { inputs: {} });
  add("afterForever", "motion_movesteps", { inputs: {} });
  add("if", "control_if", { inputs: {} });
  add("ifElse", "control_if_else", { inputs: {} });
  add("stop", "control_stop", { fields: { STOP_OPTION: { value: "all" } } });
  add("afterStop", "looks_show");
  chain(blocks, ids);
  inputShadow(blocks, "afterForever", "STEPS", "afterSteps", "math_number", "NUM", 1);

  const cloneBlocks = {};
  const cloneIds = [];
  const addClone = (id, opcode, options) => {
    cloneBlocks[id] = block(id, opcode, options);
    cloneIds.push(id);
  };
  addClone("cloneHat", "control_start_as_clone");
  addClone("cloneLoop", "control_forever", { inputs: { SUBSTACK: { block: "create" } } });
  addClone("create", "control_create_clone_of", { parent: "cloneLoop", inputs: {} });
  cloneBlocks.cloneHat.parent = null;
  cloneBlocks.cloneLoop.parent = "cloneHat";
  cloneBlocks.cloneHat.next = "cloneLoop";
  inputShadow(cloneBlocks, "create", "CLONE_OPTION", "cloneMenu", "control_create_clone_of_menu", "CLONE_OPTION", "_myself_");

  const result = Core.analyzeProject(
    vm([target({ blocks, scripts: ["hat"] }), target({ name: "Cloner", blocks: cloneBlocks, scripts: ["cloneHat"] })])
  );
  ["unreachable-after-forever", "unreachable-after-stop", "empty-condition", "empty-if", "empty-else", "empty-loop", "clone-leak"].forEach(
    (code) => assert.ok(find(result, code), code)
  );
});

test("broadcast warnings and informational checks work", () => {
  const blocks = {};
  const ids = [];
  const add = (id, opcode, options) => {
    blocks[id] = block(id, opcode, options);
    ids.push(id);
  };
  add("hat", "event_whenflagclicked");
  add("sendNone", "event_broadcast", { inputs: {} });
  add("sendSelf", "event_broadcastandwait", { inputs: {} });
  add("sendEmpty", "event_broadcast", { inputs: {} });
  chain(blocks, ids);
  inputShadow(blocks, "sendNone", "BROADCAST_INPUT", "noneMenu", "event_broadcast_menu", "BROADCAST_OPTION", "nobody");
  inputShadow(blocks, "sendSelf", "BROADCAST_INPUT", "selfMenu", "event_broadcast_menu", "BROADCAST_OPTION", "self");

  blocks.selfReceive = block("selfReceive", "event_whenbroadcastreceived", {
    fields: { BROADCAST_OPTION: { value: "self" } },
  });
  const receiverBlocks = {
    unsent: block("unsent", "event_whenbroadcastreceived", {
      fields: { BROADCAST_OPTION: { value: "neverSent" } },
    }),
  };
  const result = Core.analyzeProject(
    vm([
      target({ name: "Sender", blocks, scripts: ["hat", "selfReceive"] }),
      target({ name: "Receiver", blocks: receiverBlocks, scripts: ["unsent"] }),
    ])
  );
  ["unheard-broadcast", "empty-broadcast", "self-broadcast-wait", "unsent-broadcast"].forEach((code) =>
    assert.ok(find(result, code), code)
  );
});

test("procedure calls, argument mismatches, duplicates, and warp loops are checked", () => {
  const blocks = {};
  const proto = block("proto", "procedures_prototype", {
    parent: "def",
    shadow: true,
    mutation: { proccode: "doThing", argumentids: "[]", warp: "true" },
  });
  const call = block("call", "procedures_call", {
    parent: "hat",
    next: "missing",
    mutation: { proccode: "doThing", argumentids: "[\"arg\"]" },
  });
  const missing = block("missing", "procedures_call", {
    parent: "call",
    mutation: { proccode: "nope", argumentids: "[]" },
  });
  blocks.hat = block("hat", "event_whenflagclicked", { next: "call" });
  blocks.call = call;
  blocks.missing = missing;
  blocks.def = block("def", "procedures_definition", {
    next: "forever",
    inputs: { custom_block: { shadow: "proto" } },
  });
  blocks.proto = proto;
  blocks.forever = block("forever", "control_forever", { parent: "def", inputs: {} });
  blocks.def2 = block("def2", "procedures_definition", {
    inputs: { custom_block: { shadow: "proto2" } },
  });
  blocks.proto2 = block("proto2", "procedures_prototype", {
    parent: "def2",
    shadow: true,
    mutation: { proccode: "doThing", argumentids: "[]" },
  });
  blocks.def3 = block("def3", "procedures_definition", {
    inputs: { custom_block: { shadow: "proto3" } },
  });
  blocks.proto3 = block("proto3", "procedures_prototype", {
    parent: "def3",
    shadow: true,
    mutation: { proccode: "unused", argumentids: "[]" },
  });

  const result = Core.analyzeProject(
    vm([target({ blocks, scripts: ["hat", "def", "def2", "def3"] })])
  );
  ["procedure-argument-mismatch", "missing-procedure", "duplicate-procedure", "empty-procedure", "unused-procedure", "warp-loop"].forEach(
    (code) => assert.ok(find(result, code), code)
  );
  assert.equal(result.issues.filter((issue) => issue.code === "missing-procedure").length, 1);
});

test("extension hats are recognized instead of being reported as no-hat", () => {
  const blocks = {
    mystery: block("mystery", "vendor_custom_hat", { next: "show" }),
    show: block("show", "looks_show", { parent: "mystery" }),
  };
  const project = vm([target({ blocks, scripts: ["mystery"] })]);
  assert.ok(find(Core.analyzeProject(project), "no-hat"));
  const result = Core.analyzeProject(project, { hatOpcodes: new Set(["vendor_custom_hat"]) });
  assert.equal(find(result, "no-hat"), undefined);
});

test("duplicate hats, costumes, sounds, and unused variables and lists are informational", () => {
  const blocks = {
    hat1: block("hat1", "event_whenflagclicked"),
    hat2: block("hat2", "event_whenflagclicked"),
  };
  const result = Core.analyzeProject(
    vm([
      target({
        name: "Sprite",
        blocks,
        scripts: ["hat1", "hat2"],
        costumes: ["same", "same"],
        sounds: ["pop", "pop"],
        variables: { v1: { id: "v1", name: "unusedVar" } },
        lists: { l1: { id: "l1", name: "unusedList" } },
      }),
    ])
  );
  ["duplicate-hat", "duplicate-costume", "duplicate-sound", "unused-variable", "unused-list"].forEach((code) =>
    assert.ok(find(result, code), code)
  );
});

test("stage motion and nested broadcast waits are checked", () => {
  const blocks = {};
  const ids = [];
  const add = (id, opcode, options) => {
    blocks[id] = block(id, opcode, options);
    ids.push(id);
  };
  add("hat", "event_whenflagclicked");
  add("move", "motion_movesteps", { inputs: {} });
  add("forever", "control_forever", { inputs: { SUBSTACK: { block: "waitSend" } } });
  add("waitSend", "event_broadcastandwait", { inputs: {} });
  chain(blocks, ids);
  inputShadow(blocks, "move", "STEPS", "steps", "math_number", "NUM", 1);
  inputShadow(blocks, "waitSend", "BROADCAST_INPUT", "bc", "event_broadcast_menu", "BROADCAST_OPTION", "msg");
  const result = Core.analyzeProject(
    vm([target({ name: "Stage", isStage: true, blocks, scripts: ["hat"] })])
  );
  assert.ok(find(result, "stage-motion"));
  assert.ok(find(result, "broadcast-wait-loop"));
});

test("runtime hat shape metadata overrides opcode heuristics", () => {
  const blocks = {
    mystery: block("mystery", "vendor_custom_hat", { next: "show" }),
    show: block("show", "looks_show", { parent: "mystery" }),
  };
  const project = vm([target({ blocks, scripts: ["mystery"] })]);
  assert.ok(find(Core.analyzeProject(project), "no-hat"));
  const withShape = Core.analyzeProject(project, {
    hatBlockIds: new Set(["mystery"]),
    hatOpcodes: new Set(["vendor_custom_hat"]),
  });
  assert.equal(find(withShape, "no-hat"), undefined);
});

test("prediction learns the next block from exact and branch context", () => {
  const blocks = {
    hat: block("hat", "event_whenflagclicked", { next: "move1" }),
    move1: block("move1", "motion_movesteps", { parent: "hat", next: "turn1" }),
    turn1: block("turn1", "motion_turnright", { parent: "move1", inputs: {} }),
    forever: block("forever", "control_forever", { inputs: { SUBSTACK: { block: "move2" } } }),
    move2: block("move2", "motion_movesteps", { parent: "forever", next: "turn2" }),
    turn2: block("turn2", "motion_turnright", { parent: "move2", inputs: {} }),
  };
  inputShadow(blocks, "turn1", "DEGREES", "d1", "math_number", "NUM", 15);
  inputShadow(blocks, "move1", "STEPS", "s1", "math_number", "NUM", 10);
  inputShadow(blocks, "move2", "STEPS", "s2", "math_number", "NUM", 10);
  inputShadow(blocks, "turn2", "DEGREES", "d2", "math_number", "NUM", 15);
  const t = target({ blocks, scripts: ["hat", "forever"] });
  const model = Core.buildPredictionModel(t);
  assert.equal(Core.predictNext({ mode: "next", block: blocks.move1, blocks }, model).op, "motion_turnright");
  assert.equal(Core.predictNext({ mode: "next", block: blocks.move2, blocks }, model).op, "motion_turnright");
});

test("input prediction handles booleans, text, and values from sibling inputs", () => {
  const blocks = {
    if1: block("if1", "control_if", { inputs: { CONDITION: { block: "equals" } } }),
    equals: block("equals", "operator_equals", {
      parent: "if1",
      inputs: { NUM1: { shadow: "a" }, NUM2: { shadow: "b" } },
    }),
    add: block("add", "operator_add", { inputs: { NUM1: { shadow: "five" }, NUM2: {} } }),
    join: block("join", "operator_join", { inputs: { STRING1: { shadow: "first" }, STRING2: {} } }),
  };
  inputShadow(blocks, "equals", "NUM1", "a", "math_number", "NUM", 1);
  inputShadow(blocks, "equals", "NUM2", "b", "math_number", "NUM", 1);
  inputShadow(blocks, "add", "NUM1", "five", "math_number", "NUM", 5);
  inputShadow(blocks, "join", "STRING1", "first", "text", "TEXT", "Hi ");
  const t = target({ blocks, scripts: ["if1", "add", "join"] });
  const model = Core.buildPredictionModel(t);
  assert.equal(
    Core.predictNext(
      { mode: "input", block: blocks.if1, blocks, inputName: "CONDITION", inputType: "Boolean" },
      model
    ).op,
    "operator_equals"
  );
  const number = Core.predictNext(
    { mode: "input", block: blocks.add, blocks, inputName: "NUM2", inputType: "Number" },
    model
  );
  assert.equal(number.fields.NUM, 5);
  assert.match(Core.buildPredictionXml(number), /<field name="NUM">5<\/field>/);
  const text = Core.predictNext(
    { mode: "input", block: blocks.join, blocks, inputName: "STRING2", inputType: "String" },
    model
  );
  assert.equal(text.fields.TEXT, "Hi ");
});

test("learned extension blocks are predicted and can be serialized", () => {
  const blocks = {
    hat: block("hat", "event_whenflagclicked", { next: "ext" }),
    ext: block("ext", "vendor_do_thing", { parent: "hat" }),
    inputParent: block("inputParent", "looks_say", { inputs: { MESSAGE: { block: "extReporter" } } }),
    extReporter: block("extReporter", "vendor_reporter", { parent: "inputParent" }),
  };
  const t = target({ blocks, scripts: ["hat", "inputParent"] });
  const model = Core.buildPredictionModel(t);
  const next = Core.predictNext({ mode: "next", block: blocks.hat, blocks }, model);
  assert.equal(next.op, "vendor_do_thing");
  assert.equal(next.raw, true);
  assert.match(Core.buildPredictionXml(next), /vendor_do_thing/);
  const input = Core.predictNext(
    { mode: "input", block: blocks.inputParent, blocks, inputName: "MESSAGE", inputType: "String" },
    model
  );
  assert.equal(input.op, "vendor_reporter");
});

test("procedure calls and mutated blocks are never suggested as raw broken blocks", () => {
  const blocks = {
    hat: block("hat", "event_whenflagclicked", { next: "call" }),
    call: block("call", "procedures_call", {
      parent: "hat",
      next: "mutated",
      mutation: { proccode: "doThing", argumentids: "[]" },
    }),
    mutated: block("mutated", "vendor_mutated", {
      parent: "call",
      mutation: { message: "needs data" },
    }),
  };
  const t = target({ blocks, scripts: ["hat"] });
  const model = Core.buildPredictionModel(t);
  assert.equal(model.exact.event_whenflagclicked, undefined);
  assert.equal(model.exact.procedures_call, undefined);
  const prediction = Core.predictNext({ mode: "next", block: blocks.hat, blocks }, model);
  assert.notEqual(prediction.op, "procedures_call");
  assert.notEqual(prediction.op, "vendor_mutated");
  assert.doesNotMatch(Core.buildPredictionXml(prediction), /procedures_call/);
});

test("a 10,000-block project analyzes and predicts quickly", () => {
  const blocks = {};
  let previous = null;
  for (let i = 0; i < 10000; i += 1) {
    const id = `b${i}`;
    blocks[id] = block(id, i % 2 ? "motion_movesteps" : "motion_turnright", {
      parent: previous,
      next: i === 9999 ? null : `b${i + 1}`,
      inputs:
        i % 2
          ? { STEPS: { shadow: `s${i}` } }
          : { DEGREES: { shadow: `s${i}` } },
    });
    blocks[`s${i}`] = block(`s${i}`, "math_number", {
      parent: id,
      shadow: true,
      fields: { NUM: { value: 10 } },
    });
    previous = id;
  }
  blocks.hat = block("hat", "event_whenflagclicked", { next: "b0" });
  blocks.b0.parent = "hat";
  const t = target({ blocks, scripts: ["hat"] });
  const project = vm([t]);
  // Wall-clock assertions are only a smoke test for accidental quadratic
  // behavior, so measure the best of a few runs. A single cold sample fails
  // spuriously when the machine is busy.
  let elapsed = Infinity;
  let result = null;
  let model = null;
  for (let run = 0; run < 3; run += 1) {
    const start = process.hrtime.bigint();
    result = Core.analyzeProject(project);
    model = Core.buildPredictionModel(t);
    elapsed = Math.min(elapsed, Number(process.hrtime.bigint() - start) / 1e6);
  }
  assert.ok(elapsed < 250, `analysis took ${elapsed.toFixed(1)}ms`);
  assert.ok(result.count < 10);
  assert.ok(model.exact.motion_movesteps);
});

test("menu inputs use their real shadows instead of plain text fields", () => {
  const ctx = {
    costumes: ["costume1", "costume2"],
    backdrops: ["backdrop1"],
    sounds: ["Pop"],
    sprites: ["Sprite1", "Player"],
    variables: ["score"],
    lists: ["items"],
    broadcasts: ["message1"],
  };
  const cases = {
    sensing_keypressed: { KEY_OPTION: "space" },
    motion_goto: { TO: "_mouse_" },
    looks_switchcostumeto: { COSTUME: "costume1" },
    sensing_touchingobject: { TOUCHINGOBJECTMENU: "_edge_" },
    sound_play: { SOUND_MENU: "Pop" },
    event_broadcast: { BROADCAST_INPUT: "message1" },
  };
  for (const [op, inputs] of Object.entries(cases)) {
    const spec = Core.buildSpec(op, { inputs }, ctx, 0);
    const xml = Core.buildPredictionXml(spec);
    assert.match(xml, /<shadow type="(sensing_keyoptions|motion_goto_menu|looks_costume|sensing_touchingobjectmenu|sound_sounds_menu|event_broadcast_menu)"/, op);
    assert.doesNotMatch(xml, /<shadow type="text"/, op);
  }
});

test("operator inputs are named correctly and XML parses into a real block", () => {
  const equals = Core.buildSpec("operator_equals", null, {}, 0);
  const xml = Core.buildPredictionXml(equals);
  assert.match(xml, /name="OPERAND1"/);
  assert.match(xml, /name="OPERAND2"/);
  assert.doesNotMatch(xml, /name="NUM1"/);
  const plus = Core.buildSpec("operator_add", null, {}, 0);
  assert.match(Core.buildPredictionXml(plus), /name="NUM1"/);
});

test("condition predictions use the enclosing condition for context", () => {
  const blocks = {};
  blocks.hat = block("hat", "event_whenflagclicked", { next: "forever" });
  blocks.forever = block("forever", "control_forever", {
    parent: "hat",
    inputs: { SUBSTACK: { block: "outer" } },
  });
  blocks.outer = block("outer", "control_if", {
    parent: "forever",
    inputs: { CONDITION: { block: "click" }, SUBSTACK: { block: "inner" } },
  });
  blocks.click = block("click", "sensing_mouseclicked", { parent: "outer" });
  blocks.inner = block("inner", "control_if", { parent: "outer", inputs: {} });

  const t = target({ name: "Sprite1", blocks, scripts: ["hat"] });
  const model = Core.buildPredictionModel(t, vm([t]));
  const spec = Core.predictNext(
    {
      mode: "input",
      block: blocks.inner,
      blocks,
      inputName: "CONDITION",
      inputType: "Boolean",
    },
    model
  );
  assert.equal(spec.op, "sensing_touchingobject");
  assert.equal(spec.inputs.TOUCHINGOBJECTMENU, "_mouse_");
  assert.equal(spec.label, "touching mouse-pointer?");
});

test("empty substacks predict a statement instead of a reporter", () => {
  const blocks = {
    hat: block("hat", "event_whenflagclicked", { next: "forever" }),
    forever: block("forever", "control_forever", { parent: "hat", inputs: {} }),
  };
  const t = target({ blocks, scripts: ["hat"] });
  const model = Core.buildPredictionModel(t, vm([t]));
  const spec = Core.predictNext(
    { mode: "substack", block: blocks.forever, blocks, inputName: "SUBSTACK" },
    model
  );
  assert.ok(spec);
  assert.notEqual(spec.op, "operator_equals");
  assert.match(Core.buildPredictionXml(spec), /<block type=/);
});

test("performance checks flag heavy forever loops and make suggestions actionable", () => {
  const blocks = {};
  blocks.hat = block("hat", "event_whenflagclicked", { next: "forever" });
  blocks.forever = block("forever", "control_forever", {
    parent: "hat",
    inputs: { SUBSTACK: { block: "touch1" } },
  });
  const colors = ["#ff0000", "#00ff00", "#0000ff", "#ffffff"];
  colors.forEach((color, index) => {
    const id = `touch${index + 1}`;
    blocks[id] = block(id, "sensing_touchingcolor", {
      parent: index === 0 ? "forever" : `touch${index}`,
      inputs: { COLOR: { shadow: `color${index + 1}` } },
      next: index === colors.length - 1 ? null : `touch${index + 2}`,
    });
    inputShadow(
      blocks,
      id,
      "COLOR",
      `color${index + 1}`,
      "colour_picker",
      "COLOUR",
      color
    );
  });
  const result = Core.analyzeProject(
    vm([target({ blocks, scripts: ["hat"] })])
  );
  const perf = result.issues.filter((issue) => issue.category === "performance");
  assert.ok(perf.length > 0, JSON.stringify(result.issues.map((i) => i.code)));
  assert.ok(perf.every((issue) => issue.blockId));
  assert.ok(perf.some((issue) => issue.code === "perf-forever-heavy"));
  assert.ok(perf.some((issue) => issue.code === "perf-many-touching"));
});

test("stage and sprite incompatible blocks are reported", () => {
  const stageBlocks = {
    hat: block("hat", "event_whenflagclicked", { next: "move" }),
    move: block("move", "motion_movesteps", { parent: "hat", inputs: {}, next: "costume" }),
    costume: block("costume", "looks_switchcostumeto", { parent: "move", inputs: {} }),
  };
  const stage = target({ name: "Stage", isStage: true, blocks: stageBlocks, scripts: ["hat"] });
  const spriteBlocks = {
    hat2: block("hat2", "event_whenflagclicked", { next: "backdrop" }),
    backdrop: block("backdrop", "looks_nextbackdrop", { parent: "hat2" }),
  };
  const sprite = target({ name: "Sprite", blocks: spriteBlocks, scripts: ["hat2"] });
  const result = Core.analyzeProject(vm([stage, sprite]));
  // Motion on the stage keeps its specific message instead of being duplicated.
  assert.ok(find(result, "stage-motion"));
  assert.equal(
    result.issues.filter((issue) => issue.code === "stage-motion").length,
    1
  );
  // A costume block on the stage is still flagged by the generic rule.
  assert.ok(find(result, "sprite-block-on-stage"));
  assert.ok(find(result, "stage-block-on-sprite"));
  assert.ok(find(result, "stage-hat-on-sprite") === undefined);
});

test("empty forever loops are flagged as wasted frame time", () => {
  const blocks = {
    hat: block("hat", "event_whenflagclicked", { next: "forever" }),
    forever: block("forever", "control_forever", { parent: "hat", inputs: {} }),
  };
  const result = Core.analyzeProject(vm([target({ blocks, scripts: ["hat"] })]));
  const issue = find(result, "empty-forever");
  assert.ok(issue);
  assert.equal(issue.category, "performance");
});

test("deeply nested performance analysis stays fast", () => {
  const blocks = {};
  let previous = "hat";
  blocks.hat = block("hat", "event_whenflagclicked", { next: "loop0" });
  for (let i = 0; i < 400; i += 1) {
    const id = `loop${i}`;
    blocks[id] = block(id, "control_forever", {
      parent: previous,
      inputs: { SUBSTACK: { block: `loop${i + 1}` } },
    });
    previous = id;
  }
  blocks.loop400 = block("loop400", "motion_movesteps", {
    parent: "loop399",
    inputs: { STEPS: { shadow: "steps" } },
  });
  inputShadow(blocks, "loop400", "STEPS", "steps", "math_number", "NUM", 10);

  const project = vm([target({ blocks, scripts: ["hat"] })]);
  let elapsed = Infinity;
  let result = null;
  for (let run = 0; run < 3; run += 1) {
    const start = process.hrtime.bigint();
    result = Core.analyzeProject(project);
    elapsed = Math.min(elapsed, Number(process.hrtime.bigint() - start) / 1e6);
  }
  assert.ok(elapsed < 200, `analysis took ${elapsed.toFixed(1)}ms`);
  assert.ok(result.issues.some((issue) => issue.code === "perf-forever-nested"));
});
