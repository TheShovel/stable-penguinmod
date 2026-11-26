(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.PenguinAICore = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";


  const HAT_TYPES = new Set([
    "event_whenflagclicked",
    "event_whenkeypressed",
    "event_whenkeyhit",
    "event_whenthisspriteclicked",
    "event_whenstageclicked",
    "event_whenbroadcastreceived",
    "event_whenbackdropswitchesto",
    "event_whengreaterthan",
    "event_whenthistouchingobject",
    "control_start_as_clone",
    "procedures_definition",
  ]);

  function isHatOpcode(opcode) {
    const op = String(opcode || "");
    if (HAT_TYPES.has(op)) return true;
    // Extensions add hats such as event_whenkeyhit and
    // lmsclonesplus_whenCloneStartsWithVar. They are still top-level hats.
    return /(^|_)when/i.test(op) || /clone.*start/i.test(op) || /start.*clone/i.test(op);
  }

  // Exact input/field metadata for the blocks the predictor can build.
  //
  // Shadow types matter: a menu input built with a generic `text` shadow turns
  // into an editable text field instead of the costume/key/sprite dropdown that
  // the block expects. Input names matter too: `operator_equals` takes
  // OPERAND1/OPERAND2, not NUM1/NUM2, so a wrong name silently leaves the block
  // empty. Keep this table in sync with scratch-blocks.
  const NUMBER = { type: "number", shadow: "math_number", field: "NUM" };
  const WHOLE = { type: "number", shadow: "math_whole_number", field: "NUM" };
  const POSITIVE = { type: "number", shadow: "math_positive_number", field: "NUM" };
  const INTEGER = { type: "number", shadow: "math_integer", field: "NUM" };
  const ANGLE = { type: "number", shadow: "math_angle", field: "NUM" };
  const TEXT_INPUT = { type: "text", shadow: "text", field: "TEXT" };
  const COLOUR = { type: "colour", shadow: "colour_picker", field: "COLOUR" };
  const BOOLEAN = { type: "boolean" };
  const VARIABLE = { type: "variable", variableType: "" };
  const LIST = { type: "variable", variableType: "list" };
  const BROADCAST = { type: "variable", variableType: "broadcast_msg" };

  const KEY_VALUES = [
    "space", "up arrow", "down arrow", "right arrow", "left arrow", "any",
    "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m",
    "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z",
    "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
  ];
  const LOOKS_EFFECTS = [
    "COLOR", "FISHEYE", "WHIRL", "PIXELATE", "MOSAIC", "BRIGHTNESS",
    "GHOST", "SATURATION", "RED", "GREEN", "BLUE", "OPAQUE",
  ];
  const SOUND_EFFECTS = ["PITCH", "PAN"];

  function menu(shadow, field, values, fallback, variableType) {
    const spec = { type: "menu", shadow, field, values, default: fallback };
    if (variableType) spec.variableType = variableType;
    return spec;
  }

  function dropdown(values, fallback) {
    return { type: "dropdown", values, default: fallback };
  }

  const BLOCK_CATALOG = {
    // ── Events ────────────────────────────────────────────────────────────
    event_whenflagclicked: { kind: "hat" },
    event_whenkeypressed: {
      kind: "hat",
      fields: { KEY_OPTION: dropdown(KEY_VALUES, "space") },
    },
    event_whenthisspriteclicked: { kind: "hat" },
    event_whenstageclicked: { kind: "hat" },
    event_whenbroadcastreceived: {
      kind: "hat",
      fields: { BROADCAST_OPTION: BROADCAST },
    },
    event_whenbackdropswitchesto: {
      kind: "hat",
      fields: { BACKDROP: dropdown("backdrops", "") },
    },
    event_whengreaterthan: {
      kind: "hat",
      fields: { WHENGREATERTHANMENU: dropdown(["LOUDNESS", "TIMER"], "TIMER") },
      inputs: { VALUE: NUMBER },
    },
    event_whenanything: { kind: "hat", inputs: { ANYTHING: { type: "boolean" } } },
    event_broadcast: {
      inputs: {
        BROADCAST_INPUT: menu(
          "event_broadcast_menu",
          "BROADCAST_OPTION",
          "broadcasts",
          "message1",
          "broadcast_msg"
        ),
      },
    },
    event_broadcastandwait: {
      inputs: {
        BROADCAST_INPUT: menu(
          "event_broadcast_menu",
          "BROADCAST_OPTION",
          "broadcasts",
          "message1",
          "broadcast_msg"
        ),
      },
    },
    control_start_as_clone: { kind: "hat" },

    // ── Motion ────────────────────────────────────────────────────────────
    motion_movesteps: { inputs: { STEPS: NUMBER } },
    motion_turnright: { inputs: { DEGREES: NUMBER } },
    motion_turnleft: { inputs: { DEGREES: NUMBER } },
    motion_gotoxy: { inputs: { X: NUMBER, Y: NUMBER } },
    motion_goto: { inputs: { TO: menu("motion_goto_menu", "TO", "spriteTargets", "_random_") } },
    motion_glideto: {
      inputs: {
        SECS: POSITIVE,
        TO: menu("motion_glideto_menu", "TO", "spriteTargets", "_random_"),
      },
    },
    motion_glidesecstoxy: { inputs: { SECS: POSITIVE, X: NUMBER, Y: NUMBER } },
    motion_pointindirection: { inputs: { DIRECTION: ANGLE } },
    motion_pointtowards: {
      inputs: { TOWARDS: menu("motion_pointtowards_menu", "TOWARDS", "spriteTargets", "_mouse_") },
    },
    motion_changexby: { inputs: { DX: NUMBER } },
    motion_setx: { inputs: { X: NUMBER } },
    motion_changeyby: { inputs: { DY: NUMBER } },
    motion_sety: { inputs: { Y: NUMBER } },
    motion_ifonedgebounce: {},
    motion_setrotationstyle: {
      fields: {
        STYLE: dropdown(
          ["left-right", "up-down", "look at", "don't rotate", "all around"],
          "all around"
        ),
      },
    },
    motion_xposition: { kind: "reporter" },
    motion_yposition: { kind: "reporter" },
    motion_direction: { kind: "reporter" },

    // ── Looks ─────────────────────────────────────────────────────────────
    looks_say: { inputs: { MESSAGE: TEXT_INPUT } },
    looks_sayforsecs: { inputs: { MESSAGE: TEXT_INPUT, SECS: POSITIVE } },
    looks_think: { inputs: { MESSAGE: TEXT_INPUT } },
    looks_thinkforsecs: { inputs: { MESSAGE: TEXT_INPUT, SECS: POSITIVE } },
    looks_show: {},
    looks_hide: {},
    looks_switchcostumeto: {
      inputs: { COSTUME: menu("looks_costume", "COSTUME", "costumes", "") },
    },
    looks_nextcostume: {},
    looks_switchbackdropto: {
      inputs: { BACKDROP: menu("looks_backdrops", "BACKDROP", "backdrops", "") },
    },
    looks_switchbackdroptoandwait: {
      inputs: { BACKDROP: menu("looks_backdrops", "BACKDROP", "backdrops", "") },
    },
    looks_nextbackdrop: {},
    looks_changesizeby: { inputs: { CHANGE: NUMBER } },
    looks_setsizeto: { inputs: { SIZE: NUMBER } },
    looks_changeeffectby: {
      fields: { EFFECT: dropdown(LOOKS_EFFECTS, "COLOR") },
      inputs: { CHANGE: NUMBER },
    },
    looks_seteffectto: {
      fields: { EFFECT: dropdown(LOOKS_EFFECTS, "COLOR") },
      inputs: { VALUE: NUMBER },
    },
    looks_cleargraphiceffects: {},
    looks_gotofrontback: { fields: { FRONT_BACK: dropdown(["front", "back"], "front") } },
    looks_goforwardbackwardlayers: {
      fields: { FORWARD_BACKWARD: dropdown(["forward", "backward"], "forward") },
      inputs: { NUM: INTEGER },
    },
    looks_costumenumbername: {
      kind: "reporter",
      fields: { NUMBER_NAME: dropdown(["number", "name"], "number") },
    },
    looks_backdropnumbername: {
      kind: "reporter",
      fields: { NUMBER_NAME: dropdown(["number", "name"], "number") },
    },
    looks_size: { kind: "reporter" },

    // ── Sound ─────────────────────────────────────────────────────────────
    sound_play: { inputs: { SOUND_MENU: menu("sound_sounds_menu", "SOUND_MENU", "sounds", "") } },
    sound_playuntildone: {
      inputs: { SOUND_MENU: menu("sound_sounds_menu", "SOUND_MENU", "sounds", "") },
    },
    sound_stopallsounds: {},
    sound_changeeffectby: {
      fields: { EFFECT: dropdown(SOUND_EFFECTS, "PITCH") },
      inputs: { VALUE: NUMBER },
    },
    sound_seteffectto: {
      fields: { EFFECT: dropdown(SOUND_EFFECTS, "PITCH") },
      inputs: { VALUE: NUMBER },
    },
    sound_cleareffects: {},
    sound_changevolumeby: { inputs: { VOLUME: NUMBER } },
    sound_setvolumeto: { inputs: { VOLUME: NUMBER } },
    sound_volume: { kind: "reporter" },

    // ── Control ───────────────────────────────────────────────────────────
    control_wait: { inputs: { DURATION: POSITIVE } },
    control_repeat: { inputs: { TIMES: WHOLE }, substacks: ["SUBSTACK"] },
    control_forever: { substacks: ["SUBSTACK"] },
    control_if: { inputs: { CONDITION: BOOLEAN }, substacks: ["SUBSTACK"] },
    control_if_else: {
      inputs: { CONDITION: BOOLEAN },
      substacks: ["SUBSTACK", "SUBSTACK2"],
    },
    control_wait_until: { inputs: { CONDITION: BOOLEAN } },
    control_repeat_until: {
      inputs: { CONDITION: BOOLEAN },
      substacks: ["SUBSTACK"],
    },
    control_while: { inputs: { CONDITION: BOOLEAN }, substacks: ["SUBSTACK"] },
    control_for_each: {
      fields: { VARIABLE: VARIABLE },
      inputs: { VALUE: NUMBER },
      substacks: ["SUBSTACK"],
    },
    control_stop: { fields: { STOP_OPTION: dropdown(["all", "this script", "other scripts in sprite"], "all") } },
    control_create_clone_of: {
      inputs: { CLONE_OPTION: menu("control_create_clone_of_menu", "CLONE_OPTION", "cloneTargets", "_myself_") },
    },
    control_delete_this_clone: {},

    // ── Sensing ───────────────────────────────────────────────────────────
    sensing_touchingobject: {
      kind: "boolean",
      inputs: {
        TOUCHINGOBJECTMENU: menu("sensing_touchingobjectmenu", "TOUCHINGOBJECTMENU", "touchTargets", "_mouse_"),
      },
    },
    sensing_touchingcolor: { kind: "boolean", inputs: { COLOR: COLOUR } },
    sensing_coloristouchingcolor: {
      kind: "boolean",
      inputs: { COLOR: COLOUR, COLOR2: COLOUR },
    },
    sensing_distanceto: {
      kind: "reporter",
      inputs: { DISTANCETOMENU: menu("sensing_distancetomenu", "DISTANCETOMENU", "distanceTargets", "_mouse_") },
    },
    sensing_askandwait: { inputs: { QUESTION: TEXT_INPUT } },
    sensing_answer: { kind: "reporter" },
    sensing_keypressed: {
      kind: "boolean",
      inputs: { KEY_OPTION: menu("sensing_keyoptions", "KEY_OPTION", KEY_VALUES, "space") },
    },
    sensing_mousedown: { kind: "boolean" },
    sensing_mouseclicked: { kind: "boolean" },
    sensing_mousex: { kind: "reporter" },
    sensing_mousey: { kind: "reporter" },
    sensing_setdragmode: { fields: { DRAG_MODE: dropdown(["draggable", "not draggable"], "draggable") } },
    sensing_loudness: { kind: "reporter" },
    sensing_timer: { kind: "reporter" },
    sensing_resettimer: {},
    sensing_of: {
      kind: "reporter",
      fields: {
        PROPERTY: dropdown(
          [
            "x position", "y position", "direction", "costume #", "costume name",
            "size", "volume", "backdrop #", "backdrop name",
          ],
          "x position"
        ),
      },
      inputs: { OBJECT: menu("sensing_of_object_menu", "OBJECT", "objectTargets", "_stage_") },
    },
    sensing_current: {
      kind: "reporter",
      fields: {
        CURRENTMENU: dropdown(
          ["YEAR", "MONTH", "DATE", "DAYOFWEEK", "HOUR", "MINUTE", "SECOND", "TIMESTAMP"],
          "YEAR"
        ),
      },
    },
    sensing_dayssince2000: { kind: "reporter" },
    sensing_username: { kind: "reporter" },

    // ── Operators ─────────────────────────────────────────────────────────
    operator_add: { kind: "reporter", inputs: { NUM1: NUMBER, NUM2: NUMBER } },
    operator_subtract: { kind: "reporter", inputs: { NUM1: NUMBER, NUM2: NUMBER } },
    operator_multiply: { kind: "reporter", inputs: { NUM1: NUMBER, NUM2: NUMBER } },
    operator_divide: { kind: "reporter", inputs: { NUM1: NUMBER, NUM2: NUMBER } },
    operator_random: { kind: "reporter", inputs: { FROM: NUMBER, TO: NUMBER } },
    operator_gt: {
      kind: "boolean",
      inputs: { OPERAND1: TEXT_INPUT, OPERAND2: TEXT_INPUT },
    },
    operator_lt: {
      kind: "boolean",
      inputs: { OPERAND1: TEXT_INPUT, OPERAND2: TEXT_INPUT },
    },
    operator_equals: {
      kind: "boolean",
      inputs: { OPERAND1: TEXT_INPUT, OPERAND2: TEXT_INPUT },
    },
    operator_gtorequal: {
      kind: "boolean",
      inputs: { OPERAND1: TEXT_INPUT, OPERAND2: TEXT_INPUT },
    },
    operator_ltorequal: {
      kind: "boolean",
      inputs: { OPERAND1: TEXT_INPUT, OPERAND2: TEXT_INPUT },
    },
    operator_and: { kind: "boolean", inputs: { OPERAND1: BOOLEAN, OPERAND2: BOOLEAN } },
    operator_or: { kind: "boolean", inputs: { OPERAND1: BOOLEAN, OPERAND2: BOOLEAN } },
    operator_not: { kind: "boolean", inputs: { OPERAND: BOOLEAN } },
    operator_trueBoolean: { kind: "boolean" },
    operator_falseBoolean: { kind: "boolean" },
    operator_join: {
      kind: "reporter",
      inputs: { STRING1: TEXT_INPUT, STRING2: TEXT_INPUT },
    },
    operator_letter_of: {
      kind: "reporter",
      inputs: { LETTER: NUMBER, STRING: TEXT_INPUT },
    },
    operator_length: { kind: "reporter", inputs: { STRING: TEXT_INPUT } },
    operator_contains: {
      kind: "boolean",
      inputs: { STRING1: TEXT_INPUT, STRING2: TEXT_INPUT },
    },
    operator_mod: { kind: "reporter", inputs: { NUM1: NUMBER, NUM2: NUMBER } },
    operator_round: { kind: "reporter", inputs: { NUM: NUMBER } },
    operator_mathop: {
      kind: "reporter",
      fields: {
        OPERATOR: dropdown(
          ["abs", "floor", "ceiling", "sqrt", "sin", "cos", "tan", "asin", "acos", "atan", "ln", "log", "e ^", "10 ^"],
          "abs"
        ),
      },
      inputs: { NUM: NUMBER },
    },

    // ── Literal / primitive blocks ────────────────────────────────────────
    math_number: { kind: "reporter", fields: { NUM: { type: "number", default: 0 } } },
    text: { kind: "reporter", fields: { TEXT: { type: "text", default: "hello" } } },
    colour_picker: { kind: "reporter", fields: { COLOUR: { type: "colour", default: "#000000" } } },

    // ── Data ──────────────────────────────────────────────────────────────
    data_variable: { kind: "reporter", fields: { VARIABLE: VARIABLE } },
    data_setvariableto: { fields: { VARIABLE: VARIABLE }, inputs: { VALUE: TEXT_INPUT } },
    data_changevariableby: { fields: { VARIABLE: VARIABLE }, inputs: { VALUE: NUMBER } },
    data_showvariable: { fields: { VARIABLE: VARIABLE } },
    data_hidevariable: { fields: { VARIABLE: VARIABLE } },
    data_listcontents: { kind: "reporter", fields: { LIST: LIST } },
    data_addtolist: { fields: { LIST: LIST }, inputs: { ITEM: TEXT_INPUT } },
    data_deleteoflist: { fields: { LIST: LIST }, inputs: { INDEX: NUMBER } },
    data_deletealloflist: { fields: { LIST: LIST } },
    data_insertatlist: {
      fields: { LIST: LIST },
      inputs: { ITEM: TEXT_INPUT, INDEX: NUMBER },
    },
    data_replaceitemoflist: {
      fields: { LIST: LIST },
      inputs: { INDEX: NUMBER, ITEM: TEXT_INPUT },
    },
    data_itemoflist: { kind: "reporter", fields: { LIST: LIST }, inputs: { INDEX: NUMBER } },
    data_itemnumoflist: { kind: "reporter", fields: { LIST: LIST }, inputs: { ITEM: TEXT_INPUT } },
    data_lengthoflist: { kind: "reporter", fields: { LIST: LIST } },
    data_listcontainsitem: { kind: "boolean", fields: { LIST: LIST }, inputs: { ITEM: TEXT_INPUT } },
    data_showlist: { fields: { LIST: LIST } },
    data_hidelist: { fields: { LIST: LIST } },
    data_clearlist: { fields: { LIST: LIST } },
  };

  // Only these blocks are ever suggested by Tab. They have safe defaults and
  // can be built without relying on the whole Scratch block catalog.
  // Sensible default values for the inputs the predictor fills in. Anything
  // missing falls back to a type-appropriate default.
  const INPUT_DEFAULTS = {
    "motion_movesteps|STEPS": 10,
    "motion_turnright|DEGREES": 15,
    "motion_turnleft|DEGREES": 15,
    "motion_gotoxy|X": 0,
    "motion_gotoxy|Y": 0,
    "motion_glideto|SECS": 1,
    "motion_glidesecstoxy|SECS": 1,
    "motion_glidesecstoxy|X": 0,
    "motion_glidesecstoxy|Y": 0,
    "motion_pointindirection|DIRECTION": 90,
    "motion_changexby|DX": 10,
    "motion_changeyby|DY": 10,
    "motion_setx|X": 0,
    "motion_sety|Y": 0,
    "looks_say|MESSAGE": "Hello!",
    "looks_think|MESSAGE": "Hmm...",
    "looks_sayforsecs|MESSAGE": "Hello!",
    "looks_sayforsecs|SECS": 2,
    "looks_thinkforsecs|MESSAGE": "Hmm...",
    "looks_thinkforsecs|SECS": 2,
    "looks_setsizeto|SIZE": 100,
    "looks_changesizeby|CHANGE": 10,
    "looks_changeeffectby|CHANGE": 25,
    "looks_seteffectto|VALUE": 0,
    "looks_goforwardbackwardlayers|NUM": 1,
    "sound_changeeffectby|VALUE": 10,
    "sound_seteffectto|VALUE": 100,
    "sound_changevolumeby|VOLUME": -10,
    "sound_setvolumeto|VOLUME": 100,
    "control_wait|DURATION": 1,
    "control_repeat|TIMES": 10,
    "control_for_each|VALUE": 10,
    "sensing_askandwait|QUESTION": "What is your name?",
    "operator_add|NUM1": 0,
    "operator_add|NUM2": 0,
    "operator_subtract|NUM1": 0,
    "operator_subtract|NUM2": 0,
    "operator_multiply|NUM1": 0,
    "operator_multiply|NUM2": 0,
    "operator_divide|NUM1": 0,
    "operator_divide|NUM2": 1,
    "operator_random|FROM": 1,
    "operator_random|TO": 10,
    "operator_gt|OPERAND1": 0,
    "operator_gt|OPERAND2": 0,
    "operator_lt|OPERAND1": 0,
    "operator_lt|OPERAND2": 0,
    "operator_equals|OPERAND1": 0,
    "operator_equals|OPERAND2": 0,
    "operator_gtorequal|OPERAND1": 0,
    "operator_gtorequal|OPERAND2": 0,
    "operator_ltorequal|OPERAND1": 0,
    "operator_ltorequal|OPERAND2": 0,
    "operator_join|STRING1": "hello",
    "operator_join|STRING2": "world",
    "operator_letter_of|LETTER": 1,
    "operator_letter_of|STRING": "world",
    "operator_length|STRING": "world",
    "operator_contains|STRING1": "hello",
    "operator_contains|STRING2": "world",
    "operator_mod|NUM1": 0,
    "operator_mod|NUM2": 1,
    "operator_round|NUM": 0,
    "operator_mathop|NUM": 0,
    "data_setvariableto|VALUE": 0,
    "data_changevariableby|VALUE": 1,
    "data_addtolist|ITEM": "thing",
    "data_deleteoflist|INDEX": 1,
    "data_insertatlist|ITEM": "thing",
    "data_insertatlist|INDEX": 1,
    "data_replaceitemoflist|INDEX": 1,
    "data_replaceitemoflist|ITEM": "thing",
    "data_itemoflist|INDEX": 1,
    "data_itemnumoflist|ITEM": "thing",
    "data_listcontainsitem|ITEM": "thing",
    "sensing_touchingcolor|COLOR": "#000000",
    "sensing_coloristouchingcolor|COLOR": "#000000",
    "sensing_coloristouchingcolor|COLOR2": "#000000",
  };

  // Static continuation table used only when the project has not taught the
  // predictor a better sequence yet.
  const STATIC_NEXT = {
    event_whenflagclicked: "motion_movesteps",
    event_whenkeypressed: "motion_movesteps",
    event_whenthisspriteclicked: "looks_say",
    event_whenstageclicked: "looks_switchbackdropto",
    event_whenbroadcastreceived: "looks_show",
    event_whenbackdropswitchesto: "control_wait",
    event_whengreaterthan: "looks_say",
    event_whenanything: "control_wait",
    control_start_as_clone: "motion_gotoxy",
    motion_movesteps: "motion_ifonedgebounce",
    motion_ifonedgebounce: "motion_movesteps",
    motion_turnright: "motion_movesteps",
    motion_turnleft: "motion_movesteps",
    motion_gotoxy: "motion_movesteps",
    motion_changexby: "motion_changeyby",
    motion_setx: "motion_movesteps",
    motion_sety: "motion_movesteps",
    motion_pointindirection: "motion_movesteps",
    looks_show: "motion_movesteps",
    looks_hide: "control_wait",
    looks_nextcostume: "control_wait",
    looks_say: "control_wait",
    looks_think: "control_wait",
    looks_sayforsecs: "looks_hide",
    looks_thinkforsecs: "looks_hide",
    looks_switchcostumeto: "control_wait",
    looks_switchbackdropto: "control_wait",
    looks_setsizeto: "motion_movesteps",
    looks_changesizeby: "motion_movesteps",
    sound_play: "control_wait",
    sound_playuntildone: "control_wait",
    sound_stopallsounds: "control_wait",
    sound_setvolumeto: "control_wait",
    control_wait: "motion_movesteps",
    control_wait_until: "motion_movesteps",
    control_stop: "control_wait",
    control_create_clone_of: "control_wait",
    control_delete_this_clone: "control_wait",
    data_setvariableto: "control_wait",
    data_changevariableby: "control_wait",
    data_showvariable: "control_wait",
    data_hidevariable: "control_wait",
    data_addtolist: "control_wait",
    data_deletealloflist: "control_wait",
    event_broadcast: "control_wait",
    event_broadcastandwait: "looks_nextcostume",
  };

  const CONDITION_PAIR = {
    OPERAND1: "OPERAND2",
    OPERAND2: "OPERAND1",
    NUM1: "NUM2",
    NUM2: "NUM1",
    STRING1: "STRING2",
    STRING2: "STRING1",
  };

  // Metadata discovered from the live scratch-blocks instance. This is the
  // primary source: the editor knows the real shadow type, field name and
  // dropdown options for every block, including extensions and PenguinMod
  // extras that a hand-written table can never keep up with. BLOCK_CATALOG
  // stays as an offline fallback for blocks the instance cannot describe.
  let DYNAMIC_CATALOG = null;

  const MENU_SOURCE_BY_SHADOW = {
    looks_costume: "costumes",
    looks_backdrops: "backdrops",
    sound_sounds_menu: "sounds",
    motion_goto_menu: "spriteTargets",
    motion_glideto_menu: "spriteTargets",
    motion_pointtowards_menu: "spriteTargets",
    sensing_touchingobjectmenu: "touchTargets",
    sensing_distancetomenu: "distanceTargets",
    control_create_clone_of_menu: "cloneTargets",
    sensing_of_object_menu: "objectTargets",
    event_broadcast_menu: "broadcasts",
  };

  function setCatalog(catalog) {
    DYNAMIC_CATALOG = catalog instanceof Map ? catalog : null;
  }

  function catalogEntry(opcode) {
    const key = String(opcode || "");
    const dynamic = DYNAMIC_CATALOG && DYNAMIC_CATALOG.get(key);
    if (dynamic) return dynamic;
    return BLOCK_CATALOG[key] || null;
  }

  function isBooleanOpcode(opcode) {
    const meta = catalogEntry(opcode);
    return Boolean(meta && meta.kind === "boolean");
  }

  function isStatementOpcode(opcode) {
    const meta = catalogEntry(opcode);
    if (!meta) return true;
    return meta.kind !== "hat" && meta.kind !== "reporter" && meta.kind !== "boolean";
  }

  function contextFromVM(target, vm) {
    const ctx = {
      targetName: targetName(target),
      isStage: Boolean(target && target.isStage),
      costumes: [],
      backdrops: [],
      sounds: [],
      sprites: [],
      variables: [],
      lists: [],
      broadcasts: [],
    };
    if (!vm || !vm.runtime) return ctx;
    const runtime = vm.runtime;
    const stage = runtime.getTargetForStage
      ? runtime.getTargetForStage()
      : (runtime.targets || []).find((item) => item.isStage);
    const targets = (runtime.targets || []).filter((item) => item && item.isOriginal);
    const nameOf = (item) =>
      (item.sprite && item.sprite.name) ||
      (typeof item.getName === "function" && item.getName()) ||
      "";
    ctx.sprites = targets
      .filter((item) => !item.isStage)
      .map(nameOf)
      .filter(Boolean);
    if (target) {
      if (target.getCostumes) {
        ctx.costumes = target.getCostumes().map((item) => item.name).filter(Boolean);
      }
      if (target.getSounds) {
        ctx.sounds = target.getSounds().map((item) => item.name).filter(Boolean);
      }
    }
    if (stage && stage.getCostumes) {
      ctx.backdrops = stage.getCostumes().map((item) => item.name).filter(Boolean);
    }
    const variables = new Set();
    const lists = new Set();
    const broadcasts = new Set();
    const collect = (item) => {
      if (!item) return;
      Object.keys(item.variables || {}).forEach((id) => {
        const variable = item.variables[id];
        if (!variable) return;
        if (variable.type === "broadcast_msg") broadcasts.add(variable.name);
        else variables.add(variable.name);
      });
      Object.keys(item.lists || {}).forEach((id) => {
        const list = item.lists[id];
        if (list) lists.add(list.name);
      });
    };
    collect(target);
    collect(stage);
    ctx.variables = Array.from(variables);
    ctx.lists = Array.from(lists);
    ctx.broadcasts = Array.from(broadcasts);
    return ctx;
  }

  function menuValues(values, ctx) {
    if (Array.isArray(values)) return values;
    const context = ctx || {};
    switch (values) {
      case "costumes":
        return context.costumes && context.costumes.length ? context.costumes : [""];
      case "backdrops":
        return context.backdrops && context.backdrops.length ? context.backdrops : [""];
      case "sounds":
        return context.sounds && context.sounds.length ? context.sounds : [""];
      case "spriteTargets":
        return ["_random_", "_mouse_"].concat(context.sprites || []);
      case "touchTargets":
        return ["_mouse_", "_edge_"].concat(context.sprites || []);
      case "distanceTargets":
        return ["_mouse_"].concat(context.sprites || []);
      case "cloneTargets":
        return ["_myself_"].concat(context.sprites || []);
      case "objectTargets":
        return ["_stage_"].concat(context.sprites || []);
      case "variables":
        return context.variables && context.variables.length ? context.variables : ["score"];
      case "lists":
        return context.lists && context.lists.length ? context.lists : ["items"];
      case "broadcasts":
        return context.broadcasts && context.broadcasts.length
          ? context.broadcasts
          : ["message1"];
      default:
        return [""];
    }
  }

  function normalizeMenuValue(value, meta, ctx) {
    const source = MENU_SOURCE_BY_SHADOW[meta.shadow];
    const values = menuValues(source || meta.values, ctx);
    const text = value === undefined || value === null ? "" : String(value);
    if (text && values.indexOf(text) !== -1) return text;
    if (meta.default !== undefined && values.indexOf(meta.default) !== -1) {
      return meta.default;
    }
    if (values.length && values[0]) return values[0];
    return meta.default !== undefined ? meta.default : "";
  }

  // Literal blocks (math_number, text, colour_picker) carry their value in a
  // field rather than an input. A blank field renders as an empty shell, so
  // every field type needs a sensible default.
  function literalFieldDefault(meta, ctx) {
    if (!meta) return "";
    if (meta.type === "colour") {
      return typeof meta.default === "string" ? meta.default : "#000000";
    }
    if (meta.type === "number") {
      return meta.default !== undefined ? String(meta.default) : "0";
    }
    if (meta.type === "checkbox") {
      return meta.default === "true" ? "true" : "false";
    }
    if (meta.type === "text") {
      return meta.default !== undefined ? String(meta.default) : "hello";
    }
    return "";
  }

  function defaultFieldValue(meta, ctx) {
    if (!meta) return "";
    if (meta.type === "variable") {
      const names = menuValues(
        meta.variableType === "list"
          ? "lists"
          : meta.variableType === "broadcast_msg"
          ? "broadcasts"
          : "variables",
        ctx
      );
      return names.length ? names[0] : "";
    }
    if (meta.type === "dropdown") {
      const values = menuValues(meta.values, ctx);
      if (meta.default !== undefined && values.indexOf(meta.default) !== -1) {
        return meta.default;
      }
      return values.length ? values[0] : "";
    }
    return literalFieldDefault(meta, ctx);
  }

  function defaultInputValue(opcode, name, meta, ctx, depth) {
    const key = `${opcode}|${name}`;
    if (Object.prototype.hasOwnProperty.call(INPUT_DEFAULTS, key)) {
      return INPUT_DEFAULTS[key];
    }
    if (meta.type === "boolean") {
      return depth > 2 ? { op: "operator_trueBoolean" } : { op: "sensing_mousedown" };
    }
    if (meta.type === "menu") {
      if (meta.variableType !== undefined) {
        const names = menuValues(
          meta.variableType === "broadcast_msg"
            ? "broadcasts"
            : meta.variableType === "list"
            ? "lists"
            : "variables",
          ctx
        );
        return names.length ? names[0] : "";
      }
      return normalizeMenuValue(meta.default, meta, ctx);
    }
    if (meta.type === "colour") return "#000000";
    if (meta.type === "number") return 1;
    if (meta.type === "text") return "hello";
    return undefined;
  }

  function coerceInputValue(opcode, name, meta, value, ctx, depth) {
    if (meta.type === "boolean") {
      if (value && typeof value === "object" && value.op) {
        return buildSpec(value.op, value, ctx, depth + 1);
      }
      return defaultInputValue(opcode, name, meta, ctx, depth);
    }
    if (value && typeof value === "object" && value.op) {
      return buildSpec(value.op, value, ctx, depth + 1);
    }
    if (meta.type === "menu") {
      const source = MENU_SOURCE_BY_SHADOW[meta.shadow];
      if (meta.variableType !== undefined) {
        const names = menuValues(
          meta.variableType === "broadcast_msg"
            ? "broadcasts"
            : meta.variableType === "list"
            ? "lists"
            : "variables",
          ctx
        );
        const text = String(value === undefined || value === null ? "" : value);
        if (text && (!names.length || names.indexOf(text) !== -1)) return text;
        if (names.length) return names[0];
        return text;
      }
      const resolved = source
        ? { ...meta, values: source }
        : meta;
      return normalizeMenuValue(value, resolved, ctx);
    }
    if (meta.type === "colour") {
      const text = String(value === undefined || value === null ? "" : value);
      return /^#[0-9a-f]{6}$/i.test(text) ? text : "#000000";
    }
    if (meta.type === "number") {
      const number = numberOf(value);
      return Number.isFinite(number) ? number : 0;
    }
    return String(value === undefined || value === null ? "" : value);
  }

  function buildNodes(list, ctx, depth) {
    if (!Array.isArray(list)) return [];
    const nodes = [];
    for (const node of list.slice(0, 60)) {
      if (!node || typeof node !== "object" || !node.op) continue;
      const spec = buildSpec(node.op, node, ctx, depth + 1);
      if (spec) nodes.push(spec);
    }
    return nodes;
  }

  function isFilled(value) {
    if (value === undefined || value === null) return false;
    if (typeof value === "string" && value.trim() === "") return false;
    return true;
  }

  function isSpecComplete(spec) {
    if (!spec || !spec.op) return false;
    const meta = catalogEntry(spec.op);
    // Blocks without metadata are intentionally raw extension predictions;
    // there is nothing to validate against.
    if (!meta) return true;

    const inputs = meta.inputs || {};
    for (const name of Object.keys(inputs)) {
      const inputMeta = inputs[name];
      if (inputMeta.type === "boolean") continue;
      const value = spec.inputs ? spec.inputs[name] : undefined;
      if (value && typeof value === "object" && value.op) continue;
      if (!isFilled(value)) return false;
    }

    const fields = meta.fields || {};
    for (const name of Object.keys(fields)) {
      const value = spec.fields ? spec.fields[name] : undefined;
      if (!isFilled(value)) return false;
    }

    return true;
  }

  function buildSpec(opcode, options, ctx, depth) {
    const op = String(opcode || "");
    const opts = options || {};
    const level = depth || 0;
    if (!op || level > 8) return null;
    const meta = catalogEntry(op);
    if (!meta) {
      // Once the live catalog is available it is authoritative: an opcode it
      // does not contain does not exist in this editor build, so there is
      // nothing safe to build. Without it (offline / early boot) fall back to
      // a bare block so learned extension sequences still work.
      if (DYNAMIC_CATALOG) return null;
      if (opts.raw || !opts.inputs) {
        return {
          op,
          inputs: {},
          fields: {},
          body: [],
          else: [],
          raw: true,
          label: humanizeOpcode(op),
        };
      }
      return null;
    }

    const inputs = {};
    const fields = {};
    Object.keys(meta.inputs || {}).forEach((name) => {
      const inputMeta = meta.inputs[name];
      const provided =
        opts.inputs && Object.prototype.hasOwnProperty.call(opts.inputs, name)
          ? opts.inputs[name]
          : undefined;
      const value =
        provided === undefined
          ? defaultInputValue(op, name, inputMeta, ctx, level)
          : coerceInputValue(op, name, inputMeta, provided, ctx, level);
      if (value !== undefined && value !== null) inputs[name] = value;
    });
    Object.keys(meta.fields || {}).forEach((name) => {
      const fieldMeta = meta.fields[name];
      const provided =
        opts.fields && Object.prototype.hasOwnProperty.call(opts.fields, name)
          ? opts.fields[name]
          : undefined;
      if (fieldMeta.type === "variable") {
        const names = menuValues(
          fieldMeta.variableType === "list"
            ? "lists"
            : fieldMeta.variableType === "broadcast_msg"
            ? "broadcasts"
            : "variables",
          ctx
        );
        const text = provided === undefined ? "" : String(provided);
        fields[name] = text || (names.length ? names[0] : "");
      } else if (fieldMeta.type === "dropdown") {
        fields[name] =
          provided === undefined
            ? defaultFieldValue(fieldMeta, ctx)
            : normalizeMenuValue(provided, fieldMeta, ctx);
      } else {
        fields[name] =
          provided === undefined ? defaultFieldValue(fieldMeta, ctx) : String(provided);
      }
    });

    const spec = {
      op,
      inputs,
      fields,
      body: buildNodes(opts.body, ctx, level),
      else: buildNodes(opts.else, ctx, level),
    };

    // Never emit a half-built block. If a required input or field could not be
    // resolved (usually a block whose metadata was only partially discovered),
    // skip it instead of inserting an empty shell the user then has to fix.
    if (!isSpecComplete(spec)) return null;

    spec.label = opts.label ? String(opts.label) : describeSpec(spec);
    return spec;
  }

  function friendlyMenuValue(value) {
    const text = String(value === undefined || value === null ? "" : value);
    switch (text) {
      case "_mouse_":
        return "mouse-pointer";
      case "_edge_":
        return "edge";
      case "_random_":
        return "random position";
      case "_myself_":
        return "myself";
      case "_stage_":
        return "Stage";
      default:
        return text;
    }
  }

  function describeSpec(spec) {
    if (!spec) return "";
    const op = spec.op;
    const value = (name, fallback) => {
      const input = spec.inputs && spec.inputs[name];
      if (input && typeof input === "object" && input.op) return describeSpec(input);
      if (input !== undefined && input !== null) return input;
      const field = spec.fields && spec.fields[name];
      if (field !== undefined) return field;
      return fallback;
    };
    switch (op) {
      case "math_number":
        return String(value("NUM", 0));
      case "text":
        return `"${value("TEXT", "")}"`;
      case "colour_picker":
        return "colour";
      case "motion_movesteps":
        return `move ${value("STEPS", 10)} steps`;
      case "motion_turnright":
        return `turn right ${value("DEGREES", 15)} degrees`;
      case "motion_turnleft":
        return `turn left ${value("DEGREES", 15)} degrees`;
      case "motion_gotoxy":
        return `go to x:${value("X", 0)} y:${value("Y", 0)}`;
      case "motion_goto":
        return `go to ${friendlyMenuValue(value("TO", "random position"))}`;
      case "motion_glidesecstoxy":
        return `glide ${value("SECS", 1)}s to x:${value("X", 0)} y:${value("Y", 0)}`;
      case "motion_glideto":
        return `glide ${value("SECS", 1)}s to ${friendlyMenuValue(value("TO", "random position"))}`;
      case "motion_pointindirection":
        return `point in direction ${value("DIRECTION", 90)}`;
      case "motion_pointtowards":
        return `point towards ${friendlyMenuValue(value("TOWARDS", "mouse-pointer"))}`;
      case "motion_ifonedgebounce":
        return "if on edge, bounce";
      case "looks_say":
        return `say "${value("MESSAGE", "")}"`;
      case "looks_think":
        return `think "${value("MESSAGE", "")}"`;
      case "looks_sayforsecs":
        return `say "${value("MESSAGE", "")}" for ${value("SECS", 2)}s`;
      case "looks_thinkforsecs":
        return `think "${value("MESSAGE", "")}" for ${value("SECS", 2)}s`;
      case "looks_show":
        return "show";
      case "looks_hide":
        return "hide";
      case "looks_nextcostume":
        return "next costume";
      case "looks_switchcostumeto":
        return `switch costume to ${value("COSTUME", "costume")}`;
      case "looks_switchbackdropto":
        return `switch backdrop to ${value("BACKDROP", "backdrop")}`;
      case "looks_setsizeto":
        return `set size to ${value("SIZE", 100)}%`;
      case "sound_play":
        return `start sound ${value("SOUND_MENU", "")}`;
      case "sound_playuntildone":
        return `play sound ${value("SOUND_MENU", "")} until done`;
      case "sound_stopallsounds":
        return "stop all sounds";
      case "control_wait":
        return `wait ${value("DURATION", 1)} seconds`;
      case "control_repeat":
        return `repeat ${value("TIMES", 10)}`;
      case "control_forever":
        return "forever";
      case "control_if": {
        const condition = spec.inputs && spec.inputs.CONDITION;
        return condition ? `if ${describeSpec(condition)} then` : "if then";
      }
      case "control_if_else": {
        const condition = spec.inputs && spec.inputs.CONDITION;
        return condition ? `if ${describeSpec(condition)} then/else` : "if then/else";
      }
      case "control_wait_until": {
        const condition = spec.inputs && spec.inputs.CONDITION;
        return condition ? `wait until ${describeSpec(condition)}` : "wait until";
      }
      case "control_repeat_until": {
        const condition = spec.inputs && spec.inputs.CONDITION;
        return condition ? `repeat until ${describeSpec(condition)}` : "repeat until";
      }
      case "control_while": {
        const condition = spec.inputs && spec.inputs.CONDITION;
        return condition ? `while ${describeSpec(condition)}` : "while";
      }
      case "control_stop":
        return `stop ${value("STOP_OPTION", "all")}`;
      case "control_create_clone_of":
        return `create clone of ${friendlyMenuValue(value("CLONE_OPTION", "myself"))}`;
      case "control_delete_this_clone":
        return "delete this clone";
      case "sensing_keypressed":
        return `key ${friendlyMenuValue(value("KEY_OPTION", "space"))} pressed?`;
      case "sensing_mousedown":
        return "mouse down?";
      case "sensing_mouseclicked":
        return "mouse clicked?";
      case "sensing_touchingobject":
        return `touching ${friendlyMenuValue(value("TOUCHINGOBJECTMENU", "mouse-pointer"))}?`;
      case "sensing_distanceto":
        return `distance to ${friendlyMenuValue(value("DISTANCETOMENU", "mouse-pointer"))}`;
      case "sensing_touchingcolor":
        return "touching color?";
      case "sensing_answer":
        return "answer";
      case "sensing_timer":
        return "timer";
      case "sensing_loudness":
        return "loudness";
      case "sensing_username":
        return "username";
      case "operator_equals":
        return `${value("OPERAND1", 0)} = ${value("OPERAND2", 0)}`;
      case "operator_gt":
        return `${value("OPERAND1", 0)} > ${value("OPERAND2", 0)}`;
      case "operator_lt":
        return `${value("OPERAND1", 0)} < ${value("OPERAND2", 0)}`;
      case "operator_and":
        return `${value("OPERAND1", "?")} and ${value("OPERAND2", "?")}`;
      case "operator_or":
        return `${value("OPERAND1", "?")} or ${value("OPERAND2", "?")}`;
      case "operator_not":
        return `not ${value("OPERAND", "?")}`;
      case "operator_random":
        return `random ${value("FROM", 1)} to ${value("TO", 10)}`;
      case "operator_add":
        return `${value("NUM1", 0)} + ${value("NUM2", 0)}`;
      case "operator_subtract":
        return `${value("NUM1", 0)} - ${value("NUM2", 0)}`;
      case "operator_multiply":
        return `${value("NUM1", 0)} * ${value("NUM2", 0)}`;
      case "operator_divide":
        return `${value("NUM1", 0)} / ${value("NUM2", 1)}`;
      case "operator_join":
        return `join "${value("STRING1", "")}" "${value("STRING2", "")}"`;
      case "data_variable":
        return value("VARIABLE", "variable");
      case "data_setvariableto":
        return `set ${value("VARIABLE", "variable")} to ${value("VALUE", 0)}`;
      case "data_changevariableby":
        return `change ${value("VARIABLE", "variable")} by ${value("VALUE", 1)}`;
      case "data_addtolist":
        return `add ${value("ITEM", "thing")} to ${value("LIST", "list")}`;
      case "data_deletealloflist":
        return `delete all of ${value("LIST", "list")}`;
      case "event_broadcast":
        return `broadcast ${value("BROADCAST_INPUT", "message1")}`;
      case "event_broadcastandwait":
        return `broadcast ${value("BROADCAST_INPUT", "message1")} and wait`;
      case "event_whenbroadcastreceived":
        return `when I receive ${value("BROADCAST_OPTION", "message1")}`;
      case "event_whenkeypressed":
        return `when ${friendlyMenuValue(value("KEY_OPTION", "space"))} key pressed`;
      case "event_whenflagclicked":
        return "when green flag clicked";
      case "event_whenthisspriteclicked":
        return "when this sprite clicked";
      case "event_whenbackdropswitchesto":
        return `when backdrop switches to ${value("BACKDROP", "backdrop1")}`;
      case "event_whengreaterthan":
        return `when ${value("WHENGREATERTHANMENU", "timer")} > ${value("VALUE", 10)}`;
      case "control_start_as_clone":
        return "when I start as a clone";
      case "control_for_each":
        return `for each ${value("VARIABLE", "item")} in ${value("VALUE", 10)}`;
      case "motion_xposition":
        return "x position";
      case "motion_yposition":
        return "y position";
      case "motion_direction":
        return "direction";
      case "looks_size":
        return "size";
      case "sound_volume":
        return "volume";
      case "looks_costumenumbername": {
        const mode = (spec.fields && spec.fields.NUMBER_NAME) || "number";
        return mode === "name" ? "costume name" : "costume #";
      }
      case "looks_backdropnumbername": {
        const mode = (spec.fields && spec.fields.NUMBER_NAME) || "number";
        return mode === "name" ? "backdrop name" : "backdrop #";
      }
      case "sensing_of": {
        const property = (spec.fields && spec.fields.PROPERTY) || "x position";
        const object = value("OBJECT", "Stage");
        return `${property} of ${friendlyMenuValue(object)}`;
      }
      case "sensing_current": {
        const unit = (spec.fields && spec.fields.CURRENTMENU) || "YEAR";
        return String(unit).toLowerCase();
      }
      case "operator_mathop": {
        const mathop = (spec.fields && spec.fields.OPERATOR) || "abs";
        return `${mathop} of ${value("NUM", 0)}`;
      }
      default:
        return humanizeOpcode(op);
    }
  }


  function safeTargets(vm) {
    if (!vm || !vm.runtime || !Array.isArray(vm.runtime.targets)) return [];
    return vm.runtime.targets.filter((target) => target && target.isOriginal);
  }

  function targetName(target) {
    if (!target) return "Project";
    return (
      (target.sprite && target.sprite.name) ||
      (typeof target.getName === "function" && target.getName()) ||
      "Target"
    );
  }

  function blocksOf(target) {
    return (target && target.blocks && target.blocks._blocks) || {};
  }

  function scriptsOf(target, blocks) {
    const list = (target && target.blocks && target.blocks._scripts) || [];
    if (Array.isArray(list) && list.length) {
      return list.filter((id) => blocks[id]);
    }
    return Object.keys(blocks).filter((id) => {
      const block = blocks[id];
      return block && !block.shadow && !block.parent;
    });
  }

  function fieldText(block, name) {
    if (!block || !block.fields || !block.fields[name]) return null;
    const field = block.fields[name];
    if (field.value !== undefined && field.value !== null) return field.value;
    if (field.name !== undefined && field.name !== null) return field.name;
    return null;
  }

  function inputBlock(blocks, block, name) {
    if (!block || !block.inputs || !block.inputs[name]) return null;
    const id = childIdOf(block.inputs[name]);
    return id && blocks[id] ? blocks[id] : null;
  }

  // `inputs` entries are not guaranteed to be objects: corrupt or partially
  // saved projects can hold null. Every caller used to read `.block`
  // unconditionally, which threw "Cannot read properties of null" and aborted
  // the whole prediction model build.
  function childIdOf(input) {
    return input ? input.block || input.shadow || null : null;
  }

  function literalFromBlock(block) {
    if (!block) return null;
    const names = [
      "NUM",
      "TEXT",
      "COSTUME",
      "BACKDROP",
      "SOUND_MENU",
      "TO",
      "TOWARDS",
      "TOUCHINGOBJECTMENU",
      "DISTANCETOMENU",
      "CLONE_OPTION",
      "OBJECT",
      "BROADCAST_OPTION",
      "KEY_OPTION",
      "STOP_OPTION",
      "VARIABLE",
      "LIST",
    ];
    for (const name of names) {
      const value = fieldText(block, name);
      if (value !== null) return value;
    }
    return null;
  }

  function inputLiteral(blocks, block, name) {
    return literalFromBlock(inputBlock(blocks, block, name));
  }

  function numberOf(value) {
    if (value === null || value === undefined || value === "") return NaN;
    const number = Number(value);
    return Number.isFinite(number) ? number : NaN;
  }

  function opcodeOf(block) {
    if (!block) return "";
    return String(block.opcode || block.type || "");
  }

  function isPredictableOpcode(opcode) {
    const op = String(opcode || "");
    if (!op) return false;
    // Calls and definitions need a mutation (procedure ID, arguments).
    // A raw opcode alone produces an empty, broken block.
    if (op.startsWith("procedures_")) return false;
    return true;
  }

  function isPredictableBlock(block) {
    if (!block || isShadow(block)) return false;
    const op = opcodeOf(block);
    if (!isPredictableOpcode(op)) return false;
    if (block.mutation && Object.keys(block.mutation).length) return false;
    return true;
  }

  function isShadow(block) {
    return Boolean(block && block.shadow);
  }

  function humanizeOpcode(opcode) {
    return String(opcode || "block")
      .replace(/^[a-z]+_/, "")
      .replace(/_/g, " ")
      .replace(/\b\w/g, (char) => char.toUpperCase());
  }

  const CONDITION_CONTAINERS = new Set([
    "control_if",
    "control_if_else",
    "control_while",
    "control_repeat_until",
    "control_wait_until",
  ]);

  const SUBSTACK_DEFAULT = {
    control_if: "motion_movesteps",
    control_if_else: "motion_movesteps",
    control_while: "motion_movesteps",
    control_repeat: "motion_movesteps",
    control_repeat_until: "motion_movesteps",
    control_forever: "motion_movesteps",
    control_for_each: "motion_movesteps",
  };

  function argumentCount(mutation) {
    if (!mutation) return 0;
    const ids = mutation.argumentids;
    if (Array.isArray(ids)) return ids.length;
    if (typeof ids === "string") {
      try {
        const parsed = JSON.parse(ids);
        return Array.isArray(parsed) ? parsed.length : 0;
      } catch (error) {
        return 0;
      }
    }
    return 0;
  }

  function addCount(map, key, child) {
    if (!key || !child) return;
    const bucket = map[key] || (map[key] = Object.create(null));
    bucket[child] = (bucket[child] || 0) + 1;
  }

  function conditionChildId(block) {
    return childIdOf(block && block.inputs && block.inputs.CONDITION);
  }

  function conditionFacts(blocks, conditionId) {
    const block = conditionId && blocks[conditionId];
    if (!block || isShadow(block)) return null;
    const literals = {};
    Object.keys(block.inputs || {}).forEach((name) => {
      const value = inputLiteral(blocks, block, name);
      if (value !== null && value !== undefined) literals[name] = value;
    });
    Object.keys(block.fields || {}).forEach((name) => {
      const value = fieldText(block, name);
      if (value !== null && value !== undefined) literals[name] = value;
    });
    return { id: conditionId, op: opcodeOf(block), literals };
  }

  function buildContexts(target, blocks) {
    const contexts = Object.create(null);
    const stack = [];
    const scripts = scriptsOf(target, blocks);
    scripts.forEach((id) =>
      stack.push({ id, branch: "root", hat: "", conditions: [] })
    );

    while (stack.length) {
      const item = stack.pop();
      let id = item.id;
      let guard = 0;
      while (id && guard++ < 200000) {
        if (contexts[id]) break;
        const block = blocks[id];
        if (!block || isShadow(block)) break;
        const op = opcodeOf(block);
        const hat = item.hat || op;
        const conditions = item.conditions;
        contexts[id] = { branch: item.branch, hat, conditions };

        let ownCondition = null;
        if (CONDITION_CONTAINERS.has(op)) {
          const conditionId = conditionChildId(block);
          if (conditionId) ownCondition = conditionFacts(blocks, conditionId);
        }
        const bodyConditions = ownCondition
          ? conditions.concat([ownCondition])
          : conditions;

        if (block.inputs) {
          Object.keys(block.inputs).forEach((name) => {
            const childId = childIdOf(block.inputs[name]);
            if (!childId || !blocks[childId]) return;
            const child = blocks[childId];
            if (isShadow(child)) return;
            if (name === "SUBSTACK" || name === "SUBSTACK2") {
              stack.push({ id: childId, branch: op, hat, conditions: bodyConditions });
            } else if (name === "CONDITION") {
              stack.push({ id: childId, branch: item.branch, hat, conditions: bodyConditions });
            } else {
              stack.push({ id: childId, branch: item.branch, hat, conditions });
            }
          });
        }
        id = block.next;
      }
    }
    return contexts;
  }

  function createModelMaps() {
    return {
      exact: Object.create(null),
      branch: Object.create(null),
      hat: Object.create(null),
      input: Object.create(null),
      first: Object.create(null),
      firstHat: Object.create(null),
      conditionCounts: Object.create(null),
      conditionTransitions: Object.create(null),
      contexts: Object.create(null),
    };
  }

  function accumulateTarget(item, maps) {
    const blocks = blocksOf(item);
    if (!blocks || !Object.keys(blocks).length) return;
    const contexts = buildContexts(item, blocks);
    Object.keys(contexts).forEach((id) => {
      maps.contexts[id] = contexts[id];
    });

    Object.keys(blocks).forEach((id) => {
      const block = blocks[id];
      if (!block || isShadow(block)) return;
      const op = opcodeOf(block);
      if (!op) return;
      const context = contexts[id] || { branch: "root", hat: "", conditions: [] };

      if (block.next) {
        const next = blocks[block.next];
        if (isPredictableBlock(next)) {
          const nextOp = opcodeOf(next);
          if (nextOp) {
            addCount(maps.exact, op, nextOp);
            addCount(maps.branch, `${context.branch}|${op}`, nextOp);
            addCount(maps.hat, `${context.hat}|${op}`, nextOp);
          }
        }
      }

      if (block.inputs) {
        Object.keys(block.inputs).forEach((name) => {
          const childId = childIdOf(block.inputs[name]);
          const child = childId && blocks[childId];
          if (!isPredictableBlock(child)) return;
          const childOp = opcodeOf(child);
          if (!childOp) return;
          addCount(maps.input, `${op}|${name}`, childOp);
          if (name === "SUBSTACK" || name === "SUBSTACK2") {
            addCount(maps.first, op, childOp);
            addCount(maps.firstHat, `${context.hat}|${op}`, childOp);
          }
        });
      }

      if (CONDITION_CONTAINERS.has(op)) {
        const conditionId = conditionChildId(block);
        const condition = conditionId && conditionFacts(blocks, conditionId);
        if (condition) {
          maps.conditionCounts[condition.op] =
            (maps.conditionCounts[condition.op] || 0) + 1;
          const enclosing =
            context.conditions && context.conditions.length
              ? context.conditions[context.conditions.length - 1]
              : null;
          if (enclosing && enclosing.op !== condition.op) {
            addCount(maps.conditionTransitions, enclosing.op, condition.op);
          }
        }
      }
    });
  }

  // Learns continuations from the whole project so a new sprite benefits from
  // patterns used elsewhere. Contexts are keyed by globally unique block IDs,
  // so the editing target can reuse the merged map directly.
  function buildPredictionModel(target, vm) {
    const maps = createModelMaps();
    const runtime = vm && vm.runtime;
    const originals =
      runtime && Array.isArray(runtime.targets)
        ? runtime.targets.filter((item) => item && item.isOriginal)
        : [];
    const targets = originals.length ? originals : target ? [target] : [];
    if (target && targets.indexOf(target) === -1) targets.push(target);
    targets.forEach((item) => accumulateTarget(item, maps));
    return {
      targetId: target && target.id,
      ctx: contextFromVM(target, vm),
      exact: maps.exact,
      branch: maps.branch,
      hat: maps.hat,
      input: maps.input,
      first: maps.first,
      firstHat: maps.firstHat,
      conditionCounts: maps.conditionCounts,
      conditionTransitions: maps.conditionTransitions,
      contexts: maps.contexts,
    };
  }

  function pickBest(bucket, filter) {
    if (!bucket) return "";
    let best = "";
    let bestCount = 0;
    Object.keys(bucket).forEach((op) => {
      if (filter && !filter(op)) return;
      if (bucket[op] > bestCount) {
        best = op;
        bestCount = bucket[op];
      }
    });
    return best;
  }

  function siblingLiteral(blocks, parent, inputName) {
    if (!parent || !parent.inputs) return null;
    const names = Object.keys(parent.inputs);
    for (const name of names) {
      if (name === inputName) continue;
      const value = inputLiteral(blocks, parent, name);
      if (value !== null) return value;
    }
    return null;
  }

  function applySiblingValue(spec, sibling, currentInputName) {
    if (!spec) return spec;
    if (sibling === null || sibling === undefined) return spec;
    const targetName = CONDITION_PAIR[currentInputName];
    if (!targetName) return spec;
    const meta = catalogEntry(spec.op);
    if (!meta || !meta.inputs || !meta.inputs[targetName]) return spec;
    const inputs = { ...(spec.inputs || {}) };
    if (inputs[targetName] !== undefined && typeof inputs[targetName] === "object") {
      return spec;
    }
    if (meta.inputs[targetName].type === "boolean") return spec;
    inputs[targetName] = sibling;
    return { ...spec, inputs, label: describeSpec({ ...spec, inputs }) };
  }

  function inputTypeOf(tail) {
    const type = tail && tail.inputType;
    if (type === "Boolean" || type === "boolean") return "boolean";
    if (type === "Number" || type === "number") return "number";
    if (type === "Colour" || type === "colour") return "colour";
    return "text";
  }

  // When the cursor sits inside a condition that already asks about one kind
  // of input, the most useful next condition is its natural partner.
  function complementCondition(enclosing) {
    if (!enclosing) return null;
    const literals = enclosing.literals || {};
    switch (enclosing.op) {
      case "sensing_mouseclicked":
      case "sensing_mousedown":
        return { op: "sensing_touchingobject", inputs: { TOUCHINGOBJECTMENU: "_mouse_" } };
      case "sensing_touchingobject":
        return { op: "sensing_mousedown" };
      case "sensing_keypressed":
        return { op: "sensing_mousedown" };
      case "operator_gt":
        return {
          op: "operator_lt",
          inputs: { OPERAND1: literals.OPERAND1, OPERAND2: literals.OPERAND2 },
        };
      case "operator_lt":
        return {
          op: "operator_gt",
          inputs: { OPERAND1: literals.OPERAND1, OPERAND2: literals.OPERAND2 },
        };
      case "operator_equals":
        return {
          op: "operator_equals",
          inputs: { OPERAND1: literals.OPERAND2, OPERAND2: literals.OPERAND1 },
        };
      default:
        return null;
    }
  }

  function contextualConditionCount(bucket) {
    if (!bucket) return "";
    const preferred = [
      "sensing_mouseclicked",
      "sensing_mousedown",
      "sensing_touchingobject",
      "sensing_keypressed",
      "sensing_touchingcolor",
      "operator_and",
      "operator_or",
      "operator_not",
    ];
    let best = "";
    let bestCount = 0;
    preferred.forEach((op) => {
      const count = bucket[op] || 0;
      if (count > bestCount) {
        best = op;
        bestCount = count;
      }
    });
    if (best) return best;
    return pickBest(bucket, isBooleanOpcode);
  }

  function predictCondition(tail, model) {
    const parent = tail.block;
    const blocks = tail.blocks || {};
    const parentOp = opcodeOf(parent);
    const inputName = tail.inputName;
    const ctx = model.ctx || {};
    const context =
      (model.contexts && model.contexts[parent.id]) || {
        branch: "root",
        hat: "",
        conditions: [],
      };
    const enclosing =
      context.conditions && context.conditions.length
        ? context.conditions[context.conditions.length - 1]
        : null;
    const sibling = siblingLiteral(blocks, parent, inputName);

    const complement = complementCondition(enclosing);
    if (complement) {
      const spec = buildSpec(complement.op, complement, ctx, 0);
      if (spec) return applySiblingValue(spec, sibling, tail.inputName);
    }

    const learned = pickBest(
      model.input[`${parentOp}|${inputName}`],
      isBooleanOpcode
    );
    if (learned) {
      const spec = buildSpec(learned, null, ctx, 0);
      if (spec) return applySiblingValue(spec, sibling, tail.inputName);
    }

    if (enclosing) {
      const next = contextualConditionCount(
        model.conditionTransitions[enclosing.op]
      );
      if (next) {
        const spec = buildSpec(next, null, ctx, 0);
        if (spec) return applySiblingValue(spec, sibling, tail.inputName);
      }
    }

    const frequent = contextualConditionCount(model.conditionCounts);
    if (frequent) {
      const spec = buildSpec(frequent, null, ctx, 0);
      if (spec) return applySiblingValue(spec, sibling, tail.inputName);
    }

    const fallback = buildSpec("sensing_mousedown", null, ctx, 0);
    return applySiblingValue(fallback, sibling, tail.inputName);
  }

  function predictInput(tail, model) {
    const parent = tail.block;
    const blocks = tail.blocks || {};
    const name = tail.inputName;
    const parentOp = opcodeOf(parent);
    const ctx = model.ctx || {};
    const meta = catalogEntry(parentOp) && catalogEntry(parentOp).inputs
      ? catalogEntry(parentOp).inputs[name]
      : null;
    const type = (meta && meta.type) || inputTypeOf(tail);
    const sibling = siblingLiteral(blocks, parent, name);

    if (type === "boolean") return predictCondition(tail, model);
    // Menus are real dropdowns: only the block's own options make sense, and
    // a plain text shadow would replace them with a broken text field.
    if (type === "menu") return null;

    const learned = pickBest(model.input[`${parentOp}|${name}`]);
    if (learned) {
      const spec = buildSpec(learned, null, ctx, 0);
      if (spec) {
        const fitted = applySiblingValue(spec, sibling, name);
        if (fitted) return fitted;
      }
    }

    if (type === "number") {
      const spec = buildSpec("math_number", null, ctx, 0);
      const numeric = numberOf(sibling);
      if (spec && Number.isFinite(numeric)) {
        return { ...spec, fields: { NUM: numeric }, label: String(numeric) };
      }
      return spec;
    }

    if (type === "colour") return buildSpec("colour_picker", null, ctx, 0);

    const spec = buildSpec("text", null, ctx, 0);
    if (spec && sibling !== null && sibling !== undefined) {
      return {
        ...spec,
        fields: { TEXT: String(sibling) },
        label: `"${sibling}"`,
      };
    }
    return spec;
  }

  function predictNext(tail, model) {
    if (!tail || !tail.block) return null;
    if (tail.mode === "input") return predictInput(tail, model);

    const op = opcodeOf(tail.block);
    if (!op) return null;
    const ctx = model.ctx || {};
    const context =
      (model.contexts && model.contexts[tail.block.id]) || {
        branch: "root",
        hat: op,
        conditions: [],
      };

    if (tail.mode === "substack") {
      const candidates = [
        { map: model.firstHat, key: `${context.hat}|${op}` },
        { map: model.first, key: op },
      ];
      for (const { map, key } of candidates) {
        const best = pickBest(map && map[key], isStatementOpcode);
        if (best) {
          const spec = buildSpec(best, null, ctx, 0);
          if (spec) return spec;
        }
      }
      return buildSpec(SUBSTACK_DEFAULT[op] || "motion_movesteps", null, ctx, 0);
    }

    const candidates = [
      { map: model.branch, key: `${context.branch}|${op}`, weight: 8 },
      { map: model.hat, key: `${context.hat}|${op}`, weight: 5 },
      { map: model.exact, key: op, weight: 3 },
    ];
    let best = "";
    let bestScore = 0;
    candidates.forEach(({ map, key, weight }) => {
      const bucket = map && map[key];
      if (!bucket) return;
      Object.keys(bucket).forEach((nextOp) => {
        if (!isPredictableOpcode(nextOp) || !isStatementOpcode(nextOp)) return;
        const score = bucket[nextOp] * weight;
        if (score > bestScore) {
          best = nextOp;
          bestScore = score;
        }
      });
    });
    if (best) {
      const spec = buildSpec(best, null, ctx, 0);
      if (spec) return spec;
    }

    const staticOp = STATIC_NEXT[op] || categoryNext(op);
    if (staticOp) return buildSpec(staticOp, null, ctx, 0);
    return null;
  }

  function categoryNext(op) {
    if (op.startsWith("motion_")) return "motion_ifonedgebounce";
    if (op.startsWith("looks_")) return "looks_nextcostume";
    if (op.startsWith("sound_")) return "control_wait";
    if (op.startsWith("data_")) return "control_wait";
    if (op.startsWith("control_")) return "motion_movesteps";
    if (op.startsWith("sensing_")) return "control_wait";
    if (op.startsWith("event_")) return "motion_movesteps";
    return "control_wait";
  }

  function labelPrediction(spec) {
    return spec && spec.label ? spec.label : spec ? humanizeOpcode(spec.op) : "";
  }

  function escapeXml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function fieldXml(spec, name, value) {
    const meta = catalogEntry(spec.op);
    const fieldMeta = meta && meta.fields && meta.fields[name];
    if (fieldMeta && fieldMeta.type === "variable") {
      return `<field name="${escapeXml(name)}" variabletype="${escapeXml(
        fieldMeta.variableType || ""
      )}">${escapeXml(value)}</field>`;
    }
    return `<field name="${escapeXml(name)}">${escapeXml(value)}</field>`;
  }

  function inputXml(spec, name, value) {
    const meta = catalogEntry(spec.op);
    const inputMeta = meta && meta.inputs && meta.inputs[name];
    if (value && typeof value === "object" && value.op) {
      return `<value name="${escapeXml(name)}">${blockXml(value)}</value>`;
    }
    if (!inputMeta || inputMeta.type === "boolean") return "";
    let shadowType = inputMeta.shadow;
    let fieldName = inputMeta.field;
    if (!shadowType) {
      if (inputMeta.type === "number") {
        shadowType = "math_number";
        fieldName = "NUM";
      } else if (inputMeta.type === "colour") {
        shadowType = "colour_picker";
        fieldName = "COLOUR";
      } else {
        shadowType = "text";
        fieldName = "TEXT";
      }
    }
    if (!fieldName) fieldName = shadowType === "text" ? "TEXT" : "NUM";
    const variableType = inputMeta.variableType
      ? ` variabletype="${escapeXml(inputMeta.variableType)}"`
      : "";
    return `<value name="${escapeXml(
      name
    )}"><shadow type="${escapeXml(shadowType)}"><field name="${escapeXml(
      fieldName
    )}"${variableType}>${escapeXml(value)}</field></shadow></value>`;
  }

  function statementXml(specs) {
    if (!Array.isArray(specs) || !specs.length) return "";
    const first = blockXml(specs[0]);
    const rest = statementXml(specs.slice(1));
    if (!rest) return first;
    return first.replace(/<\/block>$/, `<next>${rest}</next></block>`);
  }

  function blockXml(spec) {
    if (!spec || !spec.op) return "";
    const fields = spec.fields || {};
    const inputs = spec.inputs || {};
    const meta = catalogEntry(spec.op);
    const substacks = (meta && meta.substacks) || [];
    let xml = `<block type="${escapeXml(spec.op)}">`;
    Object.keys(fields).forEach((name) => {
      xml += fieldXml(spec, name, fields[name]);
    });
    Object.keys(inputs).forEach((name) => {
      xml += inputXml(spec, name, inputs[name]);
    });
    if (substacks.length) {
      const body = spec.body || [];
      const elseBody = spec.else || [];
      if (substacks[0]) {
        const bodyXml = statementXml(body);
        if (bodyXml) {
          xml += `<statement name="${escapeXml(substacks[0])}">${bodyXml}</statement>`;
        }
      }
      if (substacks[1]) {
        const elseXml = statementXml(elseBody);
        if (elseXml) {
          xml += `<statement name="${escapeXml(substacks[1])}">${elseXml}</statement>`;
        }
      }
    }
    xml += "</block>";
    return xml;
  }

  function buildPredictionXml(spec) {
    if (!spec || !spec.op) return "";
    return `<xml>${blockXml(spec)}</xml>`;
  }

  // Exposes the catalog's input type so the editor can pick the right kind of
  // prediction (and avoid dropping text blocks into menu sockets).
  function inputKind(opcode, inputName) {
    const meta = catalogEntry(opcode);
    const input = meta && meta.inputs && meta.inputs[inputName];
    return input ? input.type : null;
  }

  return {
    HAT_TYPES,
    isHatOpcode,
    buildPredictionModel,
    predictNext,
    buildPredictionXml,
    labelPrediction,
    inputKind,
    isSpecComplete,
    setCatalog,
    buildSpec,
    humanizeOpcode,
  };
});
