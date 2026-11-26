"use strict";

/**
 * Discovers block metadata from the running scratch-blocks instance instead of
 * relying on a hand-written table. Three complementary sources are merged:
 *
 *  1. The rendered flyout. Any block that has been shown carries its real
 *     shadow blocks, so costume/key/sprite menus and colour pickers come with
 *     the exact shadow type and the live dropdown options for this target.
 *  2. The block's default toolbox XML. It names the shadow type for inputs of
 *     blocks that are not currently rendered.
 *  3. A headless block probe. It yields every input name, every field name,
 *     dropdown options, variable types, numeric/colour field classes and the
 *     real connection checks (this build only populates `check_`).
 *
 * Nothing here is editor-version specific: if a block or extension exists, it
 * is discovered; if it does not, it simply never enters the catalog.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.PenguinAIMeta = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function safe(fn, fallback) {
    try {
      const value = fn();
      return value === undefined ? fallback : value;
    } catch (error) {
      return fallback;
    }
  }

  function isInstance(field, ctor) {
    if (!ctor) return false;
    try {
      return field instanceof ctor;
    } catch (error) {
      return false;
    }
  }

  function connectionCheck(connection) {
    if (!connection) return null;
    // `getCheck()` is not populated in every build, but `check_` is the actual
    // internal list, so prefer it and fall back to the accessor.
    const raw = connection.check_;
    if (Array.isArray(raw) && raw.length) return raw;
    const viaFn = safe(() => connection.getCheck && connection.getCheck(), null);
    return Array.isArray(viaFn) && viaFn.length ? viaFn : null;
  }

  function fieldKind(field, Blocks) {
    const isVariable = safe(
      () =>
        typeof field.referencesVariables === "function"
          ? field.referencesVariables()
          : Boolean(field.variableTypes && field.variableTypes.length),
      false
    );
    if (isVariable) {
      const types = field.variableTypes || [];
      const type = types.length ? String(types[0]) : "";
      return { type: "variable", variableType: type === "broadcast_msg" ? "broadcast_msg" : type };
    }

    const isColour =
      isInstance(field, Blocks.FieldColourSlider) || isInstance(field, Blocks.FieldColour);
    if (isColour) return { type: "colour" };

    const isNumber =
      isInstance(field, Blocks.FieldNumber) ||
      isInstance(field, Blocks.FieldAngle) ||
      (typeof field.getMin === "function" && !isInstance(field, Blocks.FieldTextInput));
    if (isNumber) return { type: "number" };

    if (isInstance(field, Blocks.FieldCheckbox)) return { type: "checkbox" };

    const options = safe(() => {
      if (typeof field.getOptions !== "function") return null;
      const raw = field.getOptions(false);
      if (!Array.isArray(raw)) return null;
      const values = raw
        .filter((item) => Array.isArray(item) && typeof item[1] === "string")
        .map((item) => item[1]);
      return values.length ? values : null;
    }, null);
    if (options) return { type: "dropdown", values: options };

    return { type: "text" };
  }

  function fieldsOf(block) {
    const fields = [];
    (block.inputList || []).forEach((input) => {
      (input.fieldRow || []).forEach((field) => {
        if (field && field.name) fields.push(field);
      });
    });
    return fields;
  }

  function shadowTypeFromConnection(connection) {
    // The rendered shadow block always has the most accurate type.
    const attached = safe(
      () => (connection.targetBlock ? connection.targetBlock() : null),
      null
    );
    if (attached && safe(() => attached.isShadow(), false) && attached.type) {
      return attached.type;
    }
    const dom = safe(
      () => (connection.getShadowDom ? connection.getShadowDom() : null),
      null
    );
    if (dom && dom.getAttribute) {
      const type = dom.getAttribute("type");
      if (type) return type;
    }
    return null;
  }

  // Pulls `<value name="X"><shadow type="Y"><field name="Z">` entries out of
  // the block's default toolbox XML, which is the only place an unrendered
  // block's shadow type is recorded.
  function parseToolboxShadows(blocks) {
    const map = new Map();
    const xml = safe(() => (blocks.Blocks && blocks.Blocks.defaultToolbox) || "", "");
    if (typeof xml !== "string" || !xml) return map;
    const blockPattern = /<block type="([^"]+)"[^>]*>([\s\S]*?)<\/block>/g;
    let match;
    while ((match = blockPattern.exec(xml))) {
      const opcode = match[1];
      const inner = match[2];
      const inputs = {};
      const valuePattern = /<value name="([^"]+)">\s*(?:<shadow[^>]*type="([^"]+)"[^>]*>)?/g;
      let valueMatch;
      while ((valueMatch = valuePattern.exec(inner))) {
        const inputName = valueMatch[1];
        let shadow = valueMatch[2] || null;
        if (!shadow) {
          // A shadow may be nested after a block; look ahead a little.
          const tail = inner.slice(valueMatch.index, valueMatch.index + 400);
          const nested = tail.match(/<shadow[^>]*type="([^"]+)"/);
          if (nested) shadow = nested[1];
        }
        if (shadow) inputs[inputName] = shadow;
      }
      if (Object.keys(inputs).length && !map.has(opcode)) {
        map.set(opcode, inputs);
      }
    }
    return map;
  }

  function inferShadowType(connection, fieldKindValue) {
    if (fieldKindValue && fieldKindValue.type === "colour") return "colour_picker";
    if (fieldKindValue && fieldKindValue.type === "number") return "math_number";
    const check = connectionCheck(connection);
    if (check && check.includes("Colour")) return "colour_picker";
    if (check && check.includes("Number")) return "math_number";
    return "text";
  }

  function describeBlock(block, blocks, toolboxShadows) {
    const opcode = block.type;
    const meta = { inputs: {}, fields: {}, kind: "statement" };

    const hat = safe(() => block.startHat_ === true || block.hat === true, false);
    if (hat) meta.kind = "hat";

    const outputCheck = connectionCheck(block.outputConnection);
    if (block.outputConnection) {
      meta.kind = outputCheck && outputCheck.includes("Boolean") ? "boolean" : "reporter";
    }
    if (hat) meta.kind = "hat";

    const shadows = toolboxShadows.get(opcode) || {};

    const fieldKinds = {};
    fieldsOf(block).forEach((field) => {
      fieldKinds[field.name] = fieldKind(field, blocks);
    });

    (block.inputList || []).forEach((input) => {
      if (!input.name || !input.connection) return;
      const connection = input.connection;
      const type = connection.type;

      if (type === 3) {
        if (input.name === "SUBSTACK" || input.name === "SUBSTACK2") {
          (meta.substacks || (meta.substacks = [])).push(input.name);
        }
        return;
      }
      if (type !== 1) return;

      const inputCheck = connectionCheck(connection);
      const attachedIsShadow = safe(
        () =>
          Boolean(
            connection.targetBlock &&
              connection.targetBlock() &&
              connection.targetBlock().isShadow()
          ),
        false
      );

      let shadow = shadowTypeFromConnection(connection) || shadows[input.name] || null;
      if (!shadow && !attachedIsShadow) {
        const fieldNameGuess =
          input.name === "CONDITION" ||
          (inputCheck && inputCheck.includes("Boolean")) ||
          /^OPERAND|^CONDITION$|^boolean$/.test(input.name);
        if (fieldNameGuess && (!inputCheck || inputCheck.includes("Boolean"))) {
          meta.inputs[input.name] = { type: "boolean" };
          return;
        }
      }
      if (!shadow && inputCheck && inputCheck.includes("Boolean")) {
        meta.inputs[input.name] = { type: "boolean" };
        return;
      }
      if (!shadow) {
        meta.inputs[input.name] = {
          type: inputCheck && inputCheck.includes("Number") ? "number" : "text",
        };
        return;
      }

      // A shadow's own fields tell us the field name and, for dropdowns, the
      // live value list.
      let fieldName = null;
      let variableType = null;
      let values = null;
      let kind = "text";

      const attached = safe(
        () => (connection.targetBlock ? connection.targetBlock() : null),
        null
      );
      const shadowBlock =
        attached && safe(() => attached.isShadow(), false) ? attached : null;
      const shadowFields = shadowBlock ? fieldsOf(shadowBlock) : [];
      if (shadowFields.length) {
        const field = shadowFields[0];
        fieldName = field.name;
        const info = fieldKind(field, blocks);
        if (info.type === "variable") {
          variableType = info.variableType;
          kind = "menu";
        } else if (info.type === "dropdown") {
          values = info.values;
          kind = "menu";
        } else if (info.type === "colour") {
          kind = "colour";
        } else if (info.type === "number") {
          kind = "number";
        }
      }

      if (!fieldName) {
        const dom = safe(
          () => (connection.getShadowDom ? connection.getShadowDom() : null),
          null
        );
        const domField = dom && dom.querySelector ? dom.querySelector("field") : null;
        if (domField) fieldName = domField.getAttribute("name");
      }

      if (!kind || kind === "text") {
        if (shadow === "colour_picker") kind = "colour";
        else if (/^math_/.test(shadow)) kind = "number";
        else if (
          shadow === "text" ||
          shadow === "math_number" ||
          shadow === "math_whole_number" ||
          shadow === "math_positive_number" ||
          shadow === "math_integer" ||
          shadow === "math_angle"
        ) {
          kind = "number";
        } else {
          kind = "menu";
        }
      }

      if (kind === "colour" && !fieldName) fieldName = "COLOUR";
      if (kind === "number" && !fieldName) fieldName = "NUM";
      if (kind === "text" && !fieldName) fieldName = "TEXT";

      meta.inputs[input.name] = {
        type: kind,
        shadow,
        field: fieldName,
      };
      if (values) meta.inputs[input.name].values = values;
      if (variableType !== null) meta.inputs[input.name].variableType = variableType;
    });

    Object.keys(fieldKinds).forEach((name) => {
      // Input-level fields are already handled above for shadows; these are
      // the block's own fields (dropdowns, variables, number inputs).
      meta.fields[name] = fieldKinds[name];
    });

    // The probe may report fields that belong to a shadow rather than the block
    // itself. Drop those so the XML builder does not emit stray fields.
    Object.keys(meta.fields).forEach((name) => {
      if (meta.inputs[name]) delete meta.fields[name];
    });

    if (!meta.substacks) delete meta.substacks;
    if (!Object.keys(meta.inputs).length) delete meta.inputs;
    if (!Object.keys(meta.fields).length) delete meta.fields;
    return meta;
  }

  function score(meta) {
    if (!meta) return -1;
    let total = 0;
    total += Object.keys(meta.inputs || {}).length * 4;
    total += Object.keys(meta.fields || {}).length * 2;
    total += (meta.substacks || []).length;
    Object.keys(meta.inputs || {}).forEach((name) => {
      if (meta.inputs[name].shadow) total += 3;
      if (meta.inputs[name].values) total += 2;
      if (meta.inputs[name].variableType) total += 2;
    });
    return total;
  }

  // The headless probe depends only on the block *definitions*, which never
  // change while the editor is open. It used to run on every workspace and
  // target update: 342 newBlock calls costing 30-70ms each time. Cache it and
  // invalidate only when the set of block definitions actually changes (i.e.
  // an extension is loaded).
  let probeCache = null;
  let probeSignature = "";

  function blockSignature(blocks) {
    // Cheap identity for "which definitions exist". Sorted so extension load
    // order does not invalidate unnecessarily.
    const keys = Object.keys(blocks.Blocks);
    keys.sort();
    return keys.length + ":" + keys.join(",");
  }

  function buildProbe(blocks, toolboxShadows) {
    const probe = new blocks.Workspace();
    const found = new Map();
    try {
      Object.keys(blocks.Blocks).forEach((opcode) => {
        const definition = blocks.Blocks[opcode];
        if (!definition || typeof definition.init !== "function") return;
        let block = null;
        safe(() => {
          block = probe.newBlock(opcode);
          const meta = describeBlock(block, blocks, toolboxShadows);
          if (meta) found.set(opcode, meta);
        }, null);
        if (block) safe(() => block.dispose(false), null);
      });
    } finally {
      safe(() => probe.dispose(), null);
    }
    return found;
  }

  /**
   * @param {object} blocks the ScratchBlocks namespace
   * @param {object} workspace the main workspace (for its rendered flyout)
   * @returns {Map<string, object>} opcode -> metadata
   */
  function buildCatalog(blocks, workspace) {
    const catalog = new Map();
    if (!blocks || !blocks.Blocks) return catalog;
    const toolboxShadows = parseToolboxShadows(blocks);

    // 1) Rendered flyout blocks: carries the live menus for this target, so it
    //    is re-read every call. It is cheap (a few hundred already-built
    //    blocks, no newBlock/render).
    safe(() => {
      const flyout =
        workspace && workspace.getFlyout && workspace.getFlyout()
          ? workspace.getFlyout().getWorkspace()
          : null;
      if (!flyout || !flyout.getTopBlocks) return;
      flyout.getTopBlocks(false).forEach((block) => {
        if (!block || !block.type) return;
        safe(() => {
          const meta = describeBlock(block, blocks, toolboxShadows);
          const existing = catalog.get(block.type);
          if (meta && (!existing || score(meta) > score(existing))) {
            catalog.set(block.type, meta);
          }
        }, null);
      });
    }, null);

    // 2) Cached headless probe for everything the flyout does not cover.
    const signature = blockSignature(blocks);
    if (!probeCache || probeSignature !== signature) {
      probeCache = buildProbe(blocks, toolboxShadows);
      probeSignature = signature;
    }
    probeCache.forEach((meta, opcode) => {
      const existing = catalog.get(opcode);
      if (!existing || score(meta) > score(existing)) catalog.set(opcode, meta);
    });

    return catalog;
  }

  return { buildCatalog, describeBlock, parseToolboxShadows };
});
