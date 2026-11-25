"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../build/ai/penguin-ai-core.js");
const Meta = require("../build/ai/penguin-ai-meta.js");

// A fake scratch-blocks surface that mirrors the parts the metadata builder
// reads. It deliberately includes an extension-style block with a lowercase
// colour input, because that shape previously produced empty shells.
function fakeScratchBlocks() {
  class FieldTextInput {}
  class FieldNumber extends FieldTextInput {
    getMin() {
      return null;
    }
  }
  class FieldAngle extends FieldNumber {}
  class FieldColourSlider extends FieldTextInput {
    getColour() {
      return "#000000";
    }
  }
  class FieldDropdown extends FieldTextInput {
    constructor(options) {
      super();
      this.options_ = options;
    }
    getOptions() {
      return this.options_;
    }
  }
  class FieldVariable extends FieldDropdown {
    constructor(options, variableTypes) {
      super(options);
      this.variableTypes = variableTypes;
    }
    referencesVariables() {
      return true;
    }
  }

  const makeField = (name, kind, options) => {
    let field;
    if (kind === "colour") field = Object.create(FieldColourSlider.prototype);
    else if (kind === "number") field = Object.create(FieldNumber.prototype);
    else if (kind === "dropdown") field = new FieldDropdown(options || [["a", "A"], ["b", "B"]]);
    else if (kind === "variable") {
      const types = options && options.types ? options.types : [];
      field = new FieldVariable([["score", "id"]], types);
    }
    else field = Object.create(FieldTextInput.prototype);
    field.name = name;
    return field;
  };

  const makeBlock = (type, spec) => {
    const inputList = [];
    (spec.fields || []).forEach(([name, kind, options]) => {
      inputList.push({ name: null, fieldRow: [makeField(name, kind, options)] });
    });
    (spec.inputs || []).forEach(([name, shadow]) => {
      const fields =
        shadow && shadow.fields
          ? shadow.fields.map((entry) => makeField(entry[0], entry[1], entry[2]))
          : [];
      const shadowBlock = shadow
        ? {
            type: shadow.type,
            isShadow: () => true,
            inputList: [{ name: null, fieldRow: fields }],
          }
        : null;
      inputList.push({
        name,
        connection: {
          type: 1,
          check_: shadow && shadow.check,
          targetBlock: () => shadowBlock,
          getShadowDom: () => null,
        },
      });
    });
    (spec.substacks || []).forEach((name) => {
      inputList.push({ name, connection: { type: 3, check_: ["normal"] } });
    });
    return {
      type,
      startHat_: Boolean(spec.hat),
      outputConnection: spec.output
        ? { check_: spec.output, getCheck: () => null }
        : null,
      inputList: inputList.concat([{ name: null, fieldRow: [] }]),
    };
  };

  const definitions = {
    sensing_touchingcolor: {
      output: ["Boolean"],
      inputs: [["COLOR", { type: "colour_picker", check: ["Colour"], fields: [["COLOUR", "colour"]] }]],
    },
    looks_setTintColor: {
      inputs: [["color", { type: "colour_picker", check: ["Colour"], fields: [["COLOUR", "colour"]] }]],
    },
    control_if: {
      inputs: [["CONDITION", null]],
      substacks: ["SUBSTACK"],
    },
    event_broadcast: {
      inputs: [
        [
          "BROADCAST_INPUT",
          {
            type: "event_broadcast_menu",
            fields: [["BROADCAST_OPTION", "variable", { types: ["broadcast_msg"] }]],
          },
        ],
      ],
    },
    looks_changeeffectby: {
      fields: [["EFFECT", "dropdown"]],
      inputs: [["CHANGE", { type: "math_number", fields: [["NUM", "number"]] }]],
    },
    math_number: { output: ["Number"], fields: [["NUM", "number"]] },
    text: { output: ["String"], fields: [["TEXT", "text"]] },
    colour_picker: { output: ["Colour"], fields: [["COLOUR", "colour"]] },
  };

  const Blocks = { defaultToolbox: "" };
  Object.keys(definitions).forEach((type) => {
    Blocks[type] = {
      init() {
        /* definitions are provided to the probe below */
      },
    };
  });

  class Workspace {
    newBlock(type) {
      const spec = definitions[type];
      if (!spec) throw new Error("unknown block " + type);
      return makeBlock(type, spec);
    }
    dispose() {}
  }

  return {
    Blocks,
    Workspace,
    FieldTextInput,
    FieldNumber,
    FieldAngle,
    FieldColourSlider,
    FieldDropdown,
    FieldVariable,
  };
}

function installFakeCatalog() {
  const blocks = fakeScratchBlocks();
  const workspace = {
    getFlyout: () => null,
  };
  Core.setCatalog(Meta.buildCatalog(blocks, workspace));
  return blocks;
}

const CONTEXT = {
  costumes: ["costume1"],
  backdrops: ["backdrop1"],
  sounds: ["Pop"],
  sprites: ["Sprite1"],
  variables: ["score"],
  lists: ["items"],
  broadcasts: ["message1"],
};

test("dynamic metadata marks colour inputs as colour shadows", () => {
  const blocks = fakeScratchBlocks();
  const catalog = Meta.buildCatalog(blocks, { getFlyout: () => null });
  const touching = catalog.get("sensing_touchingcolor");
  assert.equal(touching.inputs.COLOR.type, "colour");
  assert.equal(touching.inputs.COLOR.shadow, "colour_picker");
  assert.equal(touching.inputs.COLOR.field, "COLOUR");

  // Extension blocks use lowercase input names; that must not matter.
  const tint = catalog.get("looks_setTintColor");
  assert.equal(tint.inputs.color.type, "colour");
  assert.equal(tint.inputs.color.shadow, "colour_picker");
  assert.equal(tint.inputs.color.field, "COLOUR");
});

test("dynamic metadata detects booleans from the internal check list", () => {
  const blocks = fakeScratchBlocks();
  // Add a boolean socket whose checks only exist on `check_`.
  const catalog = Meta.buildCatalog(blocks, { getFlyout: () => null });
  const ifBlock = catalog.get("control_if");
  assert.equal(ifBlock.inputs.CONDITION.type, "boolean");
  assert.deepEqual(ifBlock.substacks, ["SUBSTACK"]);
});

test("dynamic metadata carries variable types for menu inputs", () => {
  const blocks = fakeScratchBlocks();
  const catalog = Meta.buildCatalog(blocks, { getFlyout: () => null });
  const broadcast = catalog.get("event_broadcast");
  assert.equal(broadcast.inputs.BROADCAST_INPUT.type, "menu");
  assert.equal(broadcast.inputs.BROADCAST_INPUT.variableType, "broadcast_msg");
});

test("colour and literal blocks serialize with real values, never empty shells", () => {
  installFakeCatalog();
  const cases = {
    sensing_touchingcolor: { op: "sensing_touchingcolor", inputs: { COLOR: "#ff0000" } },
    looks_setTintColor: { op: "looks_setTintColor", inputs: { color: "#00ff00" } },
    math_number: { op: "math_number" },
    text: { op: "text" },
    colour_picker: { op: "colour_picker" },
  };
  for (const [name, spec] of Object.entries(cases)) {
    const built = Core.buildSpec(spec.op, spec, CONTEXT, 0);
    assert.ok(built, name + " should build");
    assert.equal(Core.isSpecComplete(built), true, name + " should be complete");
    const xml = Core.buildPredictionXml(built);
    assert.doesNotMatch(xml, /<field[^>]*><\/field>/, name + " emitted an empty field");
    assert.doesNotMatch(xml, /<field[^>]*\/>/, name + " emitted an empty field");
  }
});

test("unknown opcodes are rejected once the live catalog is authoritative", () => {
  installFakeCatalog();
  assert.equal(Core.buildSpec("not_a_real_block", { inputs: {} }, CONTEXT, 0), null);
});

test("incomplete blocks are refused instead of inserted empty", () => {
  const blocks = fakeScratchBlocks();
  // A block whose input has no discoverable shadow and no default.
  blocks.Blocks.mystery_block = { init() {} };
  originalNewBlock(blocks, "mystery_block", {
    inputs: [["THING", null]],
  });
  const catalog = Meta.buildCatalog(blocks, { getFlyout: () => null });
  Core.setCatalog(catalog);
  const built = Core.buildSpec("mystery_block", null, CONTEXT, 0);
  // Either it resolves a usable default, or it is rejected. What must never
  // happen is returning a block with an empty required input.
  if (built) {
    assert.equal(Core.isSpecComplete(built), true);
  } else {
    assert.equal(built, null);
  }
});

function originalNewBlock(blocks, type, spec) {
  const original = blocks.Workspace.prototype.newBlock;
  blocks.Workspace.prototype.newBlock = function (requested) {
    if (requested === type) {
      // Reuse the fake builder by proxying through a stub definition.
      const inputList = [
        {
          name: "THING",
          connection: { type: 1, check_: null, targetBlock: () => null, getShadowDom: () => null },
        },
        { name: null, fieldRow: [] },
      ];
      return { type, startHat_: false, outputConnection: null, inputList };
    }
    return original.call(this, requested);
  };
}

test("the offline catalog still works before the live one is installed", () => {
  Core.setCatalog(null);
  const built = Core.buildSpec("motion_movesteps", null, CONTEXT, 0);
  assert.ok(built);
  assert.equal(built.inputs.STEPS, 10);
  const xml = Core.buildPredictionXml(built);
  assert.match(xml, /<shadow type="math_number">/);
});
