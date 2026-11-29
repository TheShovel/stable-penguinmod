"use strict";

/**
 * Tests for tools/patch-editor-ui.js and the per-tick monitor churn.
 *
 * The editor is a compiled React 16.4 bundle with no source in this repo, so
 * these tests verify the patched text directly and then evaluate the rewritten
 * logic against stand-ins for immutable and React.
 *
 * The behaviour being protected:
 *  - a tick that changes no monitor value must not produce a new monitor state,
 *    because that is what stops the emit -> dispatch -> re-render chain;
 *  - a real value change must still produce one;
 *  - an unchanged <Monitor> must not re-render.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const ui = require("../tools/patch-editor-ui.js");

const guiBundle = path.join(root, "build", "js", "editor~embed~fullscreen~player~playground.js");
const vmBundle = path.join(
  root,
  "build",
  "js",
  "vendors~editor~embed~fullscreen~player~playground.js"
);

function read(file) {
  return fs.readFileSync(file, "utf8");
}

// ── Minimal immutable stand-ins ───────────────────────────────────────────
// Enough of Record/OrderedMap to exercise mergeWith/equals/set semantics,
// including identity preservation on a no-op set.
class Record {
  constructor(fields) {
    this._fields = { ...fields };
    this.size = Object.keys(this._fields).length;
  }
  get(key) {
    return this._fields[key];
  }
  equals(other) {
    if (this === other) return true;
    if (!other || this.size !== other.size) return false;
    for (const key in this._fields) {
      if (this._fields[key] !== other._fields[key]) return false;
    }
    return true;
  }
  mergeWith(merger, other) {
    const out = { ...this._fields };
    for (const key in other._fields) {
      out[key] = merger(this._fields[key], other._fields[key]);
    }
    return new Record(out);
  }
}

class OrderedMap {
  constructor(entries) {
    this._map = new Map(entries || []);
  }
  has(key) {
    return this._map.has(key);
  }
  get(key) {
    return this._map.get(key);
  }
  set(key, value) {
    if (this._map.get(key) === value) return this;
    const next = new OrderedMap(this._map);
    next._map.set(key, value);
    return next;
  }
  equals(other) {
    if (this === other) return true;
    if (!other || this._map.size !== other._map.size) return false;
    for (const [key, value] of this._map) {
      if (!other._map.has(key) || !value.equals(other._map.get(key))) return false;
    }
    return true;
  }
}

function loadRequestUpdateMonitor() {
  const source = read(vmBundle);
  const start = source.indexOf("  requestUpdateMonitor(monitor) {");
  assert.notEqual(start, -1, "requestUpdateMonitor should exist");
  const end = source.indexOf("\n  }", start) + "\n  }".length;
  const body = source.slice(start, end);
  // eslint-disable-next-line no-new-func
  return new Function(
    "Record",
    "OrderedMap",
    `return { update: function ${body} };`
  )(Record, OrderedMap).update;
}

// ── Patch presence ────────────────────────────────────────────────────────
test("the monitor identity fix is applied to both VM copies", () => {
  for (const file of [vmBundle, ...ui.packagedBundles]) {
    const source = read(file);
    assert.ok(
      source.includes("if (!merged.equals(existing)) {"),
      `${path.basename(file)} should only replace the record when it changed`
    );
    assert.ok(
      !source.includes("this._monitorState =\n      // Use mergeWith here"),
      `${path.basename(file)} should no longer assign unconditionally`
    );
  }
});

test("the monitor component is memoised in the GUI bundle", () => {
  const source = read(guiBundle);
  assert.ok(
    source.includes("const MonitorComponentImpl = props =>"),
    "the original component should be renamed so the export name can wrap it"
  );
  assert.ok(
    source.includes("const MonitorComponent = class extends"),
    "the exported name should be the memoised wrapper"
  );
  assert.ok(
    source.includes("shouldComponentUpdate(nextProps)"),
    "the wrapper should compare props"
  );
  assert.ok(
    source.includes("MonitorComponent.defaultProps = MonitorComponentImpl.defaultProps;"),
    "the wrapper should forward defaultProps for prop resolution"
  );
});

test("the UI patch is idempotent across every target", () => {
  const files = [vmBundle, guiBundle, ...ui.packagedBundles];
  const before = files.map(read);
  for (const file of files) {
    const result = ui.patchFile(file, file === guiBundle ? "gui" : "vm");
    assert.deepEqual(
      result.applied,
      [],
      `${path.basename(file)} reported work on an already patched file`
    );
  }
  files.forEach((file, index) => {
    assert.equal(read(file), before[index], `${path.basename(file)} changed`);
  });
});

// ── Behaviour ─────────────────────────────────────────────────────────────
test("an unchanged monitor value keeps state identity, so nothing re-renders", () => {
  const update = loadRequestUpdateMonitor();
  const runtime = { _monitorState: new OrderedMap() };
  runtime._monitorState = runtime._monitorState.set(
    "m1",
    new Record({ id: "m1", value: 0, visible: true })
  );

  // A real change must replace the record.
  const before = runtime._monitorState;
  update.call(runtime, new Record({ id: "m1", value: 1 }));
  assert.notEqual(runtime._monitorState, before, "a changed value must update state");
  assert.equal(runtime._monitorState.get("m1").get("value"), 1);

  // Repeating the same value must not.
  const settled = runtime._monitorState;
  for (let tick = 0; tick < 100; tick++) {
    update.call(runtime, new Record({ id: "m1", value: 1 }));
  }
  assert.equal(
    runtime._monitorState,
    settled,
    "100 identical ticks must not produce a new state object"
  );
  assert.ok(
    runtime._monitorState.equals(settled),
    "the step loop's equals() check must short-circuit"
  );
});

test("undefined fields still do not overwrite the existing value", () => {
  const update = loadRequestUpdateMonitor();
  const runtime = { _monitorState: new OrderedMap() };
  runtime._monitorState = runtime._monitorState.set(
    "m1",
    new Record({ id: "m1", value: 7 })
  );

  const before = runtime._monitorState;
  update.call(runtime, new Record({ id: "m1", value: undefined }));
  assert.equal(runtime._monitorState, before, "undefined must be a no-op");
  assert.equal(runtime._monitorState.get("m1").get("value"), 7);
});

test("an unknown monitor id is reported without touching state", () => {
  const update = loadRequestUpdateMonitor();
  const runtime = { _monitorState: new OrderedMap() };
  const before = runtime._monitorState;
  const handled = update.call(runtime, new Record({ id: "missing", value: 1 }));
  assert.equal(handled, false);
  assert.equal(runtime._monitorState, before);
});

test("an unchanged Monitor does not re-render, a changed one does", () => {
  const source = read(guiBundle);
  const start = source.indexOf("const MonitorComponent = class extends");
  assert.notEqual(start, -1);
  const endMarker = "MonitorComponent.defaultProps = MonitorComponentImpl.defaultProps;";
  const end = source.indexOf(endMarker, start) + endMarker.length;
  const wrapper = source.slice(start, end);

  // eslint-disable-next-line no-new-func
  const MonitorComponent = new Function(
    "react__WEBPACK_IMPORTED_MODULE_0___default",
    "MonitorComponentImpl",
    `${wrapper}\nreturn MonitorComponent;`
  )(
    {
      a: {
        Component: class {
          constructor(props) {
            this.props = props;
          }
        },
        createElement: (Ctor, props) => ({ Ctor, props }),
      },
    },
    function MonitorComponentImpl(props) {
      return props.value;
    }
  );

  const instance = new MonitorComponent({ id: "m1", value: 1, x: 10, y: 20 });

  // 60 ticks with identical primitive props: no update.
  for (let tick = 0; tick < 60; tick++) {
    assert.equal(
      instance.shouldComponentUpdate({ id: "m1", value: 1, x: 10, y: 20 }),
      false,
      "an unchanged monitor must skip rendering"
    );
  }

  // A real value change must render.
  assert.equal(
    instance.shouldComponentUpdate({ id: "m1", value: 2, x: 10, y: 20 }),
    true,
    "a changed value must render"
  );

  // A new prop (different callback identity) must also render.
  assert.equal(
    instance.shouldComponentUpdate({ id: "m1", value: 2, x: 10, y: 20, onDragEnd() {} }),
    true,
    "a new prop must render"
  );
});
