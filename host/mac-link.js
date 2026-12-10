// Familiar for Mac, seen from the browser side: where its helper and socket
// are, whether it is installed and running, and a small MCP client that
// talks to it.
//
// One door into the app: this process never connects to the app's socket
// itself. The app admits only its own signed helper there, so the browser
// side spawns that helper (`familiar-mac mcp`, inside the installed app) as
// an MCP client over stdio, exactly as Claude Code and pi do. The helper
// starts the app when needed and relays every message to it.
//
// The socket is only looked at (never opened) to tell "running" from "not
// running" without starting the app. Its path follows Familiar for Mac's own
// rule: FAMILIAR_MAC_SOCK when set, else the per-user temp folder from
// confstr(_CS_DARWIN_USER_TEMP_DIR) (read here with getconf) plus
// familiar-mac/mac.sock. TMPDIR plays no part, so both ends agree.
//
// Where the helper is: FAMILIAR_MAC_HELPER when set (tests, dev builds), else
// ~/Applications/Familiar for Mac.app/Contents/Helpers/familiar-mac, where
// familiar-mac setup installs it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

export const MAC_APP_NAME = "Familiar for Mac";
export const NOT_AVAILABLE = "Familiar for Mac is not installed or not running";
export const HELPER_ENV = "FAMILIAR_MAC_HELPER";
export const SOCK_ENV = "FAMILIAR_MAC_SOCK";
const PROTOCOL_VERSION = "2025-06-18";

const homeOf = (env) => env.HOME || os.homedir();

/** The installed helper's path (it may not exist). */
export function installedHelperPath(env = process.env) {
  return path.join(homeOf(env), "Applications", `${MAC_APP_NAME}.app`, "Contents", "Helpers", "familiar-mac");
}

function isExecutableFile(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The helper to run, or null when Familiar for Mac is not installed. */
export function findHelper(env = process.env, platform = process.platform) {
  const named = env[HELPER_ENV];
  if (named) return isExecutableFile(named) ? named : null;
  if (platform !== "darwin") return null;
  const p = installedHelperPath(env);
  return isExecutableFile(p) ? p : null;
}

let cachedUserTemp;
/** confstr(_CS_DARWIN_USER_TEMP_DIR) through getconf; null when it cannot be read. */
export function darwinUserTempDir(run = execFileSync) {
  if (cachedUserTemp !== undefined && run === execFileSync) return cachedUserTemp;
  let out = null;
  try {
    const s = String(run("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf-8", timeout: 2000 })).trim();
    if (s && path.isAbsolute(s)) out = s;
  } catch {}
  if (run === execFileSync) cachedUserTemp = out;
  return out;
}

/**
 * Familiar for Mac's socket path, the way fm_proto::paths::socket_path
 * computes it for the installed (prod) app: FAMILIAR_MAC_SOCK, else the
 * confstr temp folder (falling back to TMPDIR, then /tmp, as the app does)
 * plus familiar-mac/mac.sock. Null off macOS without an override.
 */
export function socketPath(env = process.env, platform = process.platform, userTemp = darwinUserTempDir) {
  if (env[SOCK_ENV]) return env[SOCK_ENV];
  if (platform !== "darwin") return null;
  const base = userTemp() || env.TMPDIR || "/tmp";
  return path.join(base, "familiar-mac", "mac.sock");
}

/** Is there a socket at p? Looked at only, never opened. */
export function socketPresent(p) {
  if (!p) return false;
  try {
    return fs.statSync(p).isSocket();
  } catch {
    return false;
  }
}

/**
 * What can be said about Familiar for Mac without starting it:
 * { installed, helper, socket, socketPresent, running, version, grants, error }.
 * running and grants come from `familiar-mac status --json`, which never
 * starts the app; run(helper, args, opts) is promisified execFile's shape
 * (resolves to { stdout }, rejects with an error that may carry stdout).
 */
export async function macStatus({ env = process.env, platform = process.platform, run = promisify(execFile), timeoutMs = 3000 } = {}) {
  const helper = findHelper(env, platform);
  const socket = socketPath(env, platform);
  const out = { installed: !!helper, helper, socket, socketPresent: socketPresent(socket), running: false, version: null, grants: null, error: null };
  if (!helper) return out;
  let text = "";
  try {
    const r = await run(helper, ["status", "--json"], { encoding: "utf-8", timeout: timeoutMs, env });
    text = String((r && r.stdout) || "");
  } catch (e) {
    // Exit 1 means "not running" and still prints the JSON.
    text = e && e.stdout ? String(e.stdout) : "";
    if (!text) out.error = String((e && e.message) || e).split("\n", 1)[0];
  }
  try {
    const j = JSON.parse(text);
    out.running = j.running === true;
    out.version = typeof j.version === "string" ? j.version : null;
    if (j.grants && typeof j.grants === "object") {
      out.grants = { accessibility: j.grants.accessibility === true, screen_recording: j.grants.screen_recording === true };
    }
    if (!out.running && typeof j.error === "string") out.error = j.error.split("\n", 1)[0];
  } catch {
    if (text && !out.error) out.error = "familiar-mac status did not print JSON";
  }
  return out;
}

/** One line for browser_status and doctor. */
export function describeMacStatus(s) {
  if (!s.installed) return `${MAC_APP_NAME}: not installed (optional; it lets agents use any Mac app and answer native dialogs)`;
  if (!s.running) return `${MAC_APP_NAME}: installed, not running${s.error ? ` (${s.error.slice(0, 160)})` : ""}; it starts on first use`;
  const g = s.grants;
  const grants = g ? `, Accessibility ${g.accessibility ? "granted" : "NOT granted"}, Screen Recording ${g.screen_recording ? "granted" : "not granted"}` : "";
  return `${MAC_APP_NAME}: running${s.version ? ` ${s.version}` : ""}${grants}`;
}

/** An error from Familiar for Mac's helper, with the JSON-RPC code when there was one. */
export class MacError extends Error {
  constructor(message, { code = null, kind = "failed" } = {}) {
    super(message);
    this.code = code;
    this.kind = kind; // "unavailable" | "unsupported" | "cancelled" | "failed"
  }
}

/**
 * An MCP client session with Familiar for Mac through its helper. Started on
 * the first request, kept for the life of this process (one Familiar for Mac
 * session, so element refs stay valid between calls), started again after
 * the helper exits.
 */
export class MacLink {
  constructor({ helper, env = process.env, session = null, sessionName = null, spawnImpl = spawn, requestTimeoutMs = 120000, startTimeoutMs = 15000 } = {}) {
    this.helper = helper;
    this.env = env;
    this.session = session;
    this.sessionName = sessionName;
    this.spawnImpl = spawnImpl;
    this.requestTimeoutMs = requestTimeoutMs;
    this.startTimeoutMs = startTimeoutMs;
    this.child = null;
    this.started = null; // promise of the initialize handshake
    this.pending = new Map(); // id -> { resolve, reject, timer, method }
    this.nextId = 0;
    this.stderrTail = "";
    this.disconnected = false;
    this.closed = false;
  }

  _spawn() {
    const env = { ...this.env };
    if (this.session) env.FAMILIAR_SESSION = this.session;
    if (this.sessionName) env.FAMILIAR_SESSION_NAME = this.sessionName;
    let child;
    try {
      child = this.spawnImpl(this.helper, ["mcp"], { stdio: ["pipe", "pipe", "pipe"], env });
    } catch (e) {
      throw new MacError(`${NOT_AVAILABLE}: could not start its helper (${(e && e.message) || e}).`, { kind: "unavailable" });
    }
    this.child = child;
    let buf = "";
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) this._onLine(line);
      }
    });
    child.stderr.setEncoding("utf-8");
    child.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    child.stdin.on("error", () => {});
    const gone = (why, kind) => {
      if (this.child !== child) return;
      this.child = null;
      this.started = null;
      const err = new MacError(why, { kind });
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        this.pending.delete(id);
        p.reject(err);
      }
    };
    child.on("error", (e) => {
      const missing = e && (e.code === "ENOENT" || e.code === "EACCES");
      gone(missing ? `${NOT_AVAILABLE}: its helper could not be started (${e.code}).` : `${MAC_APP_NAME}'s helper failed: ${(e && e.message) || e}`, missing ? "unavailable" : "failed");
    });
    child.on("exit", (code, signal) => {
      const tail = this.stderrTail.trim().split("\n").slice(-2).join(" ").slice(0, 300);
      gone(`${MAC_APP_NAME}'s helper stopped (${signal || `exit ${code}`})${tail ? `: ${tail}` : ""}. The call may or may not have happened.`, "failed");
    });
  }

  _write(obj) {
    if (!this.child) throw new MacError(`${MAC_APP_NAME}'s helper is not running.`);
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  _onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    const hasId = msg.id !== undefined && msg.id !== null;
    if (typeof msg.method === "string") {
      if (msg.method === "notifications/familiar/disconnected") this.disconnected = true;
      // A request from the server: this client offers nothing but ping.
      if (hasId) {
        try {
          if (msg.method === "ping") this._write({ jsonrpc: "2.0", id: msg.id, result: {} });
          else this._write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `${msg.method} is not offered by this client` } });
        } catch {}
      }
      return;
    }
    if (!hasId) return;
    const p = this.pending.get(String(msg.id));
    if (!p) return;
    this.pending.delete(String(msg.id));
    clearTimeout(p.timer);
    if (msg.error) {
      const code = Number(msg.error.code);
      const unsupported = code === -32601;
      p.reject(new MacError(String(msg.error.message || "error without a message"), { code, kind: unsupported ? "unsupported" : "failed" }));
    } else p.resolve(msg.result);
  }

  _send(method, params, { timeoutMs = this.requestTimeoutMs, signal = null } = {}) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) return reject(new MacError("cancelled by the client", { kind: "cancelled" }));
      const id = String(++this.nextId);
      const onAbort = () => {
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        clearTimeout(p.timer);
        try {
          this._write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: Number(id), reason: "cancelled by the client" } });
        } catch {}
        reject(new MacError("cancelled by the client", { kind: "cancelled" }));
      };
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        if (signal) signal.removeEventListener("abort", onAbort);
        reject(new MacError(`${MAC_APP_NAME} did not answer ${method} within ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      this.pending.set(id, {
        method,
        timer,
        resolve: (v) => {
          if (signal) signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        reject: (e) => {
          if (signal) signal.removeEventListener("abort", onAbort);
          reject(e);
        }
      });
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      try {
        this._write({ jsonrpc: "2.0", id: Number(id), method, ...(params === undefined ? {} : { params }) });
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(e instanceof MacError ? e : new MacError(String((e && e.message) || e)));
      }
    });
  }

  _start() {
    if (this.started) return this.started;
    if (this.closed) return Promise.reject(new MacError(`${MAC_APP_NAME} link is closed.`));
    if (!this.helper) return Promise.reject(new MacError(`${NOT_AVAILABLE}.`, { kind: "unavailable" }));
    this._spawn();
    const started = this._send(
      "initialize",
      { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "familiar", version: "1.0.0" } },
      { timeoutMs: this.startTimeoutMs }
    ).then((result) => {
      this._write({ jsonrpc: "2.0", method: "notifications/initialized" });
      return result;
    });
    this.started = started;
    started.catch(() => {
      if (this.started === started) this.started = null;
    });
    return started;
  }

  /** Send one request; resolves to its result, rejects with a MacError. */
  async request(method, params, opts = {}) {
    if (this.disconnected) {
      throw new MacError(`${MAC_APP_NAME} disconnected this session from its menu. Restart the agent session to use it again.`, { kind: "unavailable" });
    }
    await this._start();
    return this._send(method, params, opts);
  }

  /** tools/call on one of Familiar for Mac's tools; resolves to the MCP result. */
  callTool(name, args = {}, opts = {}) {
    return this.request("tools/call", { name, arguments: args }, opts);
  }

  close() {
    this.closed = true;
    const child = this.child;
    this.child = null;
    this.started = null;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(new MacError(`${MAC_APP_NAME} link closed.`));
    }
    if (child) {
      try {
        child.stdin.end();
      } catch {}
      try {
        child.kill();
      } catch {}
    }
  }
}
