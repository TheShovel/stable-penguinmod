const { spawn } = require("child_process");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Every browser this process starts, so a crash or early exit can reap them.
const __launched = new Set();
function killTree(proc) {
  try {
    if (proc.pid) process.kill(-proc.pid, "SIGKILL");
  } catch (e) {
    try {
      proc.kill("SIGKILL");
    } catch (e2) {
      /* already gone */
    }
  }
}
process.on("exit", () => {
  for (const proc of __launched) killTree(proc);
});
["SIGINT", "SIGTERM"].forEach((sig) => {
  process.on(sig, () => {
    for (const proc of __launched) killTree(proc);
    process.exit(1);
  });
});

/**
 * Starts headless Chromium and resolves with the process and its chosen
 * DevTools port.
 *
 * The port is always 0 (let Chromium pick) and is read from the
 * "DevTools listening on ws://..." line. Requesting a specific port fails
 * silently in this environment when a previous socket is still bound: Chromium
 * exits with code 0 and prints nothing, which is indistinguishable from a crash.
 */
// Removes profile dirs left by runs that were killed before they could clean up.
function sweepStale() {
  let entries;
  try {
    entries = fs.readdirSync(os.tmpdir());
  } catch (e) {
    return;
  }
  const cutoff = Date.now() - 6 * 60 * 60 * 1000;
  for (const name of entries) {
    if (!/^pm-cdp-/.test(name)) continue;
    const full = path.join(os.tmpdir(), name);
    try {
      if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true });
    } catch (e) {
      /* in use or already gone */
    }
  }
}
sweepStale();

function launch(_ignoredPort) {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-cdp-"));
  const proc = spawn(
    "chromium",
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--allow-file-access-from-files",
      "--autoplay-policy=no-user-gesture-required",
      "--remote-debugging-port=0",
      "--user-data-dir=" + userDir,
      "--window-size=1400,900",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], detached: true }
  );
  __launched.add(proc);
  proc.on("exit", () => {
    __launched.delete(proc);
    try {
      fs.rmSync(userDir, { recursive: true, force: true });
    } catch (e) {
      /* best effort */
    }
  });

  return new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch (e) {
        /* already gone */
      }
      reject(new Error("chromium printed no devtools URL in 25s\n" + out.slice(0, 600)));
    }, 25000);

    proc.stderr.on("data", (chunk) => {
      out += String(chunk);
      const m = out.match(/DevTools listening on ws:\/\/([^\s]+)/);
      if (!m) return;
      clearTimeout(timer);
      const match = m[1].match(/:([0-9]+)\//);
      if (!match) {
        reject(new Error("could not parse port from " + m[1]));
        return;
      }
      resolve({ proc, port: Number(match[1]), browserWs: m[1], userDir });
    });

    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("chromium exited early (" + code + ")\n" + out.slice(0, 600)));
    });
  });
}

function httpJson(port, path, method) {
  return new Promise((resolve, reject) => {
    http.request({ host: "127.0.0.1", port, path, method: method || "GET" }, (res) => {
      let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    }).on("error", reject).end();
  });
}

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = []; }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const c = new Cdp(ws);
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && c.pending.has(msg.id)) { const { resolve, reject } = c.pending.get(msg.id); c.pending.delete(msg.id); msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result); }
      else if (msg.method) c.events.push(msg);
    };
    return c;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  async eval(expression, { awaitPromise = true } = {}) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true, allowUnsafeEvalBlockedByCSP: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  }
}

async function openPage(port) {
  const targets = await httpJson(port, "/json/new?about:blank", "PUT");
  return Cdp.connect(targets.webSocketDebuggerUrl);
}

async function navigate(cdp, url, waitMs) {
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.navigate", { url });
  await new Promise((r) => setTimeout(r, waitMs));
}
module.exports = { launch, Cdp, openPage, navigate, httpJson };
