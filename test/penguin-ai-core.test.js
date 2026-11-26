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

test("a 10,000-block project builds its prediction model quickly", () => {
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
  // Wall-clock assertions are only a smoke test for accidental quadratic
  // behavior, so measure the best of a few runs. A single cold sample fails
  // spuriously when the machine is busy.
  let elapsed = Infinity;
  let model = null;
  for (let run = 0; run < 3; run += 1) {
    const start = process.hrtime.bigint();
    model = Core.buildPredictionModel(t);
    elapsed = Math.min(elapsed, Number(process.hrtime.bigint() - start) / 1e6);
  }
  assert.ok(elapsed < 250, `prediction model took ${elapsed.toFixed(1)}ms`);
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

// `inputs` entries are not guaranteed to be objects: a corrupt or partially
// saved project can hold null/undefined in the inputs map. Reading `.block`
// unconditionally used to throw and abort the whole prediction model build.
function garbageTarget(extraBlocks) {
  const blocks = {
    h: block("h", "event_whenflagclicked", { next: "a" }),
    a: block("a", "motion_movesteps", { parent: "h" }),
    ...extraBlocks,
  };
  return target({ blocks, scripts: ["h"] });
}

test("null and undefined input entries do not break the prediction model", () => {
  const garbage = garbageTarget({
    n1: null,
    n4: block("n4", "control_if", { inputs: { SUBSTACK: null, CONDITION: undefined } }),
  });
  const model = Core.buildPredictionModel(garbage);
  assert.ok(model);
  // A condition container whose CONDITION input is missing must not throw.
  const ifBlock = block("if-1", "control_if", { inputs: {} });
  const prediction = Core.predictNext(
    { mode: "next", block: ifBlock, blocks: { "if-1": ifBlock } },
    model
  );
  // Either a spec or null, but never an exception.
  assert.ok(prediction === null || typeof prediction === "object");
});

test("a deeply nested substack does not overflow or throw", () => {
  const blocks = {};
  blocks.h = block("h", "event_whenflagclicked", { next: "if0" });
  const depth = 2000;
  for (let i = 0; i < depth; i += 1) {
    blocks[`if${i}`] = block(`if${i}`, "control_if", {
      parent: i === 0 ? "h" : `if${i - 1}`,
      inputs: {
        CONDITION: { shadow: `c${i}` },
        SUBSTACK: i === depth - 1 ? null : { block: `if${i + 1}` },
      },
    });
    blocks[`c${i}`] = block(`c${i}`, "operator_gt", {
      parent: `if${i}`,
      inputs: { OPERAND1: { shadow: `n1_${i}` }, OPERAND2: { shadow: `n2_${i}` } },
    });
    blocks[`n1_${i}`] = block(`n1_${i}`, "math_number", { shadow: true, parent: `c${i}`, fields: { NUM: { value: 1 } } });
    blocks[`n2_${i}`] = block(`n2_${i}`, "math_number", { shadow: true, parent: `c${i}`, fields: { NUM: { value: 2 } } });
  }
  const t = target({ blocks, scripts: ["h"] });
  const model = Core.buildPredictionModel(t);
  assert.ok(model);
});

test("a cyclic next-chain terminates", () => {
  const blocks = {
    h: block("h", "event_whenflagclicked", { next: "a" }),
    a: block("a", "motion_movesteps", { parent: "h", next: "b", inputs: { STEPS: { shadow: "s" } } }),
    b: block("b", "motion_movesteps", { parent: "a", next: "a", inputs: { STEPS: { shadow: "s" } } }),
    s: block("s", "math_number", { shadow: true, parent: "a", fields: { NUM: { value: 1 } } }),
  };
  const t = target({ blocks, scripts: ["h"] });
  assert.ok(Core.buildPredictionModel(t));
});
