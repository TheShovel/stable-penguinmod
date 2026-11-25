"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const { execFileSync } = require("child_process");
const Core = require("../build/ai/penguin-ai-core.js");

const projectPath = process.env.PAI_REAL_PROJECT || "";
const available = projectPath && fs.existsSync(projectPath);

function readProjectJson(pmpPath) {
  return JSON.parse(
    execFileSync("unzip", ["-p", pmpPath, "project.json"], {
      maxBuffer: 64 * 1024 * 1024,
    }).toString("utf8")
  );
}

function convertTarget(raw) {
  const blocks = {};
  const scripts = [];

  for (const [id, source] of Object.entries(raw.blocks || {})) {
    const targetBlock = {
      id,
      opcode: source.opcode,
      next: source.next || null,
      parent: source.parent || null,
      shadow: Boolean(source.shadow),
      inputs: {},
      fields: {},
      mutation: source.mutation,
      topLevel: Boolean(source.topLevel),
    };
    blocks[id] = targetBlock;
    if (source.topLevel) scripts.push(id);
    for (const [name, value] of Object.entries(source.fields || {})) {
      const pair = Array.isArray(value) ? value : [value, null];
      targetBlock.fields[name] = {
        name: pair[0],
        id: pair[1] || "",
        value: pair[0],
      };
    }
  }

  for (const [id, source] of Object.entries(raw.blocks || {})) {
    for (const [name, input] of Object.entries(source.inputs || {})) {
      if (!Array.isArray(input)) continue;
      const kind = input[0];
      const value = input[1];
      if (kind === 1 && typeof value === "string" && blocks[value]) {
        blocks[id].inputs[name] = { shadow: value };
      } else if (kind === 2 && typeof value === "string" && blocks[value]) {
        blocks[id].inputs[name] = { block: value };
      } else if (kind === 3 && typeof value === "string" && blocks[value]) {
        blocks[id].inputs[name] = { block: value };
        if (typeof input[2] === "string" && blocks[input[2]]) {
          blocks[id].inputs[name].shadow = input[2];
        }
      } else {
        const primitive = kind === 3 && Array.isArray(input[2]) ? input[2] : value;
        const shadowId = `shadow:${id}:${name}`;
        const numeric = Array.isArray(primitive) && primitive[0] === 4;
        blocks[shadowId] = {
          id: shadowId,
          opcode: numeric ? "math_number" : "text",
          parent: id,
          shadow: true,
          inputs: {},
          fields: numeric
            ? { NUM: { value: primitive[1] } }
            : {
                TEXT: {
                  value: Array.isArray(primitive)
                    ? String(primitive[1] ?? "")
                    : String(primitive ?? ""),
                },
              },
        };
        blocks[id].inputs[name] = { shadow: shadowId };
      }
    }
  }

  const variables = {};
  const lists = {};
  for (const [id, variable] of Object.entries(raw.variables || {})) {
    variables[id] = { id, name: variable[0], value: variable[1] };
  }
  for (const [id, list] of Object.entries(raw.lists || {})) {
    lists[id] = { id, name: list[0], value: list[1] };
  }

  return {
    id: raw.name,
    isStage: Boolean(raw.isStage),
    isOriginal: true,
    sprite: { name: raw.name },
    getName: () => raw.name,
    blocks: { _blocks: blocks, _scripts: scripts },
    variables,
    lists,
    getCostumes: () => (raw.costumes || []).map((item) => ({ name: item.name })),
    getSounds: () => (raw.sounds || []).map((item) => ({ name: item.name })),
  };
}

test(
  "the copied real project analyzes and predicts without false hat reports",
  { skip: available ? false : "set PAI_REAL_PROJECT to a copied .pmp path" },
  () => {
    const raw = readProjectJson(projectPath);
    const targets = raw.targets.map(convertTarget);
    const vm = {
      runtime: {
        targets,
        getTargetForStage: () => targets.find((item) => item.isStage),
        getTargetById: (id) => targets.find((item) => item.id === id),
      },
    };

    const start = process.hrtime.bigint();
    const result = Core.analyzeProject(vm);
    const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
    assert.ok(!result.error, result.error);
    assert.ok(result.count > 0);
    assert.ok(elapsed < 1000, `analysis took ${elapsed.toFixed(1)}ms`);
    assert.ok(
      result.issues.every((issue) =>
        ["error", "warning", "info"].includes(issue.severity)
      )
    );

    const noHatIds = result.issues
      .filter((issue) => issue.code === "no-hat")
      .map((issue) => issue.blockId);
    for (const extensionHat of ["ow", "q:", "q?"]) {
      assert.ok(
        !noHatIds.includes(extensionHat),
        `extension hat ${extensionHat} was reported as no-hat`
      );
    }

    assert.equal(
      result.issues.filter((issue) => issue.code === "missing-procedure").length,
      0
    );

    const game = targets.find(
      (item) => !item.isStage && (item.sprite.name || "").toLowerCase() === "game"
    );
    assert.ok(game);
    const modelStart = process.hrtime.bigint();
    const model = Core.buildPredictionModel(game);
    const modelMs = Number(process.hrtime.bigint() - modelStart) / 1e6;
    assert.ok(modelMs < 500, `prediction model took ${modelMs.toFixed(1)}ms`);

    const flag = Object.values(game.blocks._blocks).find(
      (block) => !block.shadow && block.opcode === "event_whenflagclicked"
    );
    assert.ok(flag);
    const prediction = Core.predictNext(
      {
        mode: "next",
        block: flag,
        blocks: game.blocks._blocks,
      },
      model
    );
    assert.ok(prediction);
    assert.ok(Core.buildPredictionXml(prediction).includes("<block"));
  }
);
