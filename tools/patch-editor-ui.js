"use strict";

/**
 * Editor UI performance patches for the compiled GUI bundle.
 *
 * The editor is a compiled React 16.4 app (there is no GUI source in this
 * repo), so these are surgical rewrites of the shipped bundle text. They target
 * one measured problem: the per-tick monitor churn.
 *
 * Why it is hot
 * -------------
 * Whenever a monitor is visible, every VM tick does this:
 *
 *   execute -> handleReport -> runtime.requestUpdateMonitor(Map({...}))
 *     -> _monitorState.set(id, ...)                     (new OrderedMap identity)
 *   -> _step sees !_prevMonitorState.equals(_monitorState)
 *     -> emit MONITORS_UPDATE
 *   -> GUI listener dispatches redux UPDATE_MONITORS
 *     -> connect() rebuilds {monitors, monitorLayout, customStageSize}
 *     -> <MonitorList> re-runs .filter().map() and re-renders every <Monitor>
 *
 * <Monitor> is a plain arrow function component, so React reconciles the whole
 * monitor subtree at the frame rate even when no value changed. React 16.4 has
 * no React.memo (that arrived in 16.6), but PureComponent is available and is
 * exactly right here: every Monitor prop is a flat primitive.
 *
 * The fixes
 * ---------
 *  1. Cache the merged monitor record in requestUpdateMonitor so a tick that
 *     does not change any value reuses the previous record and the previous
 *     OrderedMap. That stops the emit, the dispatch and the re-render at the
 *     source, which is far more effective than optimising the render.
 *  2. Wrap MonitorComponent in a shallow-prop-comparing component so unchanged
 *     monitors skip render even if a parent does re-render.
 *
 * Both are behaviour preserving: same state object identity when nothing
 * changed, same rendered output when it did.
 *
 * Idempotent: running it twice leaves the bundle byte-identical.
 */

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
// The React components live in the GUI chunk; `Runtime` lives in the shared VM
// vendor chunk, so the two halves of the fix land in different files.
const guiBundle = path.join(
  root,
  "build",
  "js",
  "editor~embed~fullscreen~player~playground.js"
);
const vmBundle = path.join(
  root,
  "build",
  "js",
  "vendors~editor~embed~fullscreen~player~playground.js"
);
// The packaged player runs the same Runtime, and monitors are just as visible
// there, so the identity fix belongs in both VM copies.
const packagedBundles = [
  path.join(root, "build", "packager-app", "scaffolding", "scaffolding-min.js"),
  path.join(root, "build", "packager-app", "scaffolding", "scaffolding-full.js"),
];

// ── 1. requestUpdateMonitor: keep identity when nothing changed ───────────
// `mergeWith` always produces a new record, so the `.set()` always produced a
// new map. Compare the merged record against the existing one field by field,
// and when they are equal, return the existing record untouched so `.set()`
// is a no-op identity-wise.
const REQUEST_UPDATE_MONITOR_OLD = `  requestUpdateMonitor(monitor) {
    const id = monitor.get('id');
    if (this._monitorState.has(id)) {
      this._monitorState =
      // Use mergeWith here to prevent undefined values from overwriting existing ones
      this._monitorState.set(id, this._monitorState.get(id).mergeWith((prev, next) => {
        if (typeof next === 'undefined' || next === null) {
          return prev;
        }
        return next;
      }, monitor));
      return true;
    }
    return false;
  }`;
const REQUEST_UPDATE_MONITOR_NEW = `  requestUpdateMonitor(monitor) {
    const id = monitor.get('id');
    if (this._monitorState.has(id)) {
      const existing = this._monitorState.get(id);
      // Use mergeWith here to prevent undefined values from overwriting existing ones
      const merged = existing.mergeWith((prev, next) => {
        if (typeof next === 'undefined' || next === null) {
          return prev;
        }
        return next;
      }, monitor);
      // Set only when something actually changed. Otherwise the OrderedMap keeps
      // its identity and _step's equals() check short-circuits, so no
      // MONITORS_UPDATE is emitted, no redux action is dispatched and React
      // does not re-render the monitor overlay for an unchanged value.
      if (!merged.equals(existing)) {
        this._monitorState = this._monitorState.set(id, merged);
      }
      return true;
    }
    return false;
  }`;

// ── 2. MonitorComponent: skip render when props are unchanged ─────────────
// <MonitorList> builds a fresh <Monitor> element for every monitor on each
// parent render, and the monitors map changes on every VM tick, so the whole
// overlay reconciles at the frame rate even when no value changed.
//
// React.memo does not exist in 16.4 (it arrived in 16.6), so wrap the component
// in one that shallow-compares props and bails out via shouldComponentUpdate.
// Every Monitor prop is a flat primitive (plus stable callbacks), so the
// comparison is exact.
//
// Two constraints decide the shape of this patch:
//
//  * The module publishes `default` as a getter returning the `MonitorComponent`
//    binding. That binding is `const` and webpack's `d()` refuses to redefine a
//    key it already owns, so the wrapper cannot be installed after the fact --
//    the exported *name* has to be the wrapper, and the original keeps a new
//    name.
//  * `MonitorComponent.categories` and `.propTypes` are evaluated eagerly at
//    module top level. Declaring the wrapper after them would put those reads
//    in the temporal dead zone and throw "Cannot access 'MonitorComponent'
//    before initialization". So the wrapper is declared immediately after the
//    original function body and *before* those assignments, which then attach
//    to the wrapper exactly as they did before.
const MONITOR_DECL_OLD =
  "const MonitorComponent = props => /*#__PURE__*/react__WEBPACK_IMPORTED_MODULE_0___default.a.createElement(react_contextmenu__WEBPACK_IMPORTED_MODULE_5__[\"ContextMenuTrigger\"]";
const MONITOR_DECL_NEW =
  "const MonitorComponentImpl = props => /*#__PURE__*/react__WEBPACK_IMPORTED_MODULE_0___default.a.createElement(react_contextmenu__WEBPACK_IMPORTED_MODULE_5__[\"ContextMenuTrigger\"]";

const MONITOR_INSERT_OLD = `}))), document.body));
MonitorComponent.categories = categories;`;
const MONITOR_INSERT_NEW = `}))), document.body));
const MonitorComponent = class extends react__WEBPACK_IMPORTED_MODULE_0___default.a.Component {
  shouldComponentUpdate(nextProps) {
    const prev = this.props;
    if (prev === nextProps) return false;
    const prevKeys = Object.keys(prev);
    if (prevKeys.length !== Object.keys(nextProps).length) return true;
    for (let i = 0; i < prevKeys.length; i++) {
      const key = prevKeys[i];
      if (prev[key] !== nextProps[key]) return true;
    }
    return false;
  }
  render() {
    return react__WEBPACK_IMPORTED_MODULE_0___default.a.createElement(MonitorComponentImpl, this.props);
  }
};
MonitorComponent.categories = categories;`;

// Repair for the earlier, broken form of this patch, which appended the wrapper
// at the end of the module and renamed the defaultProps assignment. That left
// the eager `.categories`/`.propTypes` reads above the declaration and threw a
// temporal-dead-zone ReferenceError at load. This restores the original
// defaultProps assignment; the corrected insertion above then declares the
// wrapper before it, so it attaches to the wrapper as intended.
const MONITOR_REPAIR_OLD = `MonitorComponentImpl.defaultProps = {
  category: 'extension',
  mode: 'default'
};
// Keep the exported name pointing at a memoised wrapper. React.memo does not
// exist in 16.4, so this is the equivalent: shallow-compare props and skip the
// render when nothing changed. <MonitorList> re-creates every <Monitor> element
// on each parent render, and the monitors map changes on every VM tick, so
// without this the overlay re-renders at the frame rate.
const MonitorComponent = class extends react__WEBPACK_IMPORTED_MODULE_0___default.a.Component {
  shouldComponentUpdate(nextProps) {
    const prev = this.props;
    if (prev === nextProps) return false;
    const prevKeys = Object.keys(prev);
    if (prevKeys.length !== Object.keys(nextProps).length) return true;
    for (let i = 0; i < prevKeys.length; i++) {
      const key = prevKeys[i];
      if (prev[key] !== nextProps[key]) return true;
    }
    return false;
  }
  render() {
    return react__WEBPACK_IMPORTED_MODULE_0___default.a.createElement(MonitorComponentImpl, this.props);
  }
};
MonitorComponent.categories = MonitorComponentImpl.categories;
MonitorComponent.propTypes = MonitorComponentImpl.propTypes;
MonitorComponent.defaultProps = MonitorComponentImpl.defaultProps;`;
const MONITOR_REPAIR_NEW = `MonitorComponent.defaultProps = {
  category: 'extension',
  mode: 'default'
};`;

function replaceExactlyOnce(source, from, to, label) {
  const count = source.split(from).length - 1;
  if (count === 0) return { source, applied: false };
  if (count !== 1) {
    throw new Error(`${label}: anchor matched ${count} times, expected 1`);
  }
  return { source: source.replace(from, to), applied: true };
}

const PATCHES = [
  {
    name: "monitor update keeps identity",
    from: REQUEST_UPDATE_MONITOR_OLD,
    to: REQUEST_UPDATE_MONITOR_NEW,
    target: "vm",
  },
  {
    name: "repair earlier monitor wrapper placement",
    from: MONITOR_REPAIR_OLD,
    to: MONITOR_REPAIR_NEW,
    target: "gui",
  },
  {
    name: "monitor component renamed for wrapping",
    from: MONITOR_DECL_OLD,
    to: MONITOR_DECL_NEW,
    target: "gui",
  },
  {
    name: "monitor renders only on change",
    from: MONITOR_INSERT_OLD,
    to: MONITOR_INSERT_NEW,
    target: "gui",
  },
];

function patchFile(file, target) {
  if (!fs.existsSync(file)) {
    return { file, skipped: "missing" };
  }
  const original = fs.readFileSync(file, "utf8");
  let source = original;
  const applied = [];

  for (const patch of PATCHES) {
    if (target && patch.target !== target) continue;
    const result = replaceExactlyOnce(source, patch.from, patch.to, patch.name);
    source = result.source;
    if (result.applied) applied.push(patch.name);
  }

  if (source !== original) {
    fs.writeFileSync(file, source);
  }
  return { file, applied, before: original.length, after: source.length };
}

function main() {
  const results = [
    patchFile(vmBundle, "vm"),
    ...packagedBundles.map((file) => patchFile(file, "vm")),
    patchFile(guiBundle, "gui"),
  ];
  for (const result of results) {
    if (result.skipped) {
      console.log(`skipped ${path.relative(root, result.file)}: ${result.skipped}`);
      continue;
    }
    console.log(
      `patched ${path.relative(root, result.file)}: ` +
        `${result.applied.length ? result.applied.join(", ") : "already patched"} ` +
        `(${result.before} -> ${result.after} bytes)`
    );
  }
}

if (require.main === module) {
  main();
}

module.exports = { main, patchFile, guiBundle, vmBundle, packagedBundles, PATCHES };
