// Helpers for the sessions package's host tests: real native-host.js
// processes on a scratch pipe, fake extensions on their stdio, fake MCP
// clients on the pipe.
//
// R5: every process started here gets FAMILIAR_PIPE, HOME and FAMILIAR_CONFIG_DIR in
// a temp folder, so nothing reaches the live bridge or writes to the real
// ~/.config/familiar.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { encodeNative, onNativeFrames, onJsonLines, jsonLine } from "../_wire.mjs";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HOST_DIR = path.join(HERE, "..", "..");
export const HOST = path.join(HOST_DIR, "native-host.js");

export const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-sessions-host-"));
process.on("exit", () => {
  try {
    fs.rmSync(SCRATCH, { recursive: true, force: true });
  } catch {}
});

let pipeSeq = 0;
/** A fresh pipe path inside the scratch folder (kept short for the unix socket limit). */
export function newPipe() {
  if (process.platform === "win32") return `\\\\.\\pipe\\familiar-sess-${process.pid}-${++pipeSeq}`;
  return path.join(SCRATCH, `p${++pipeSeq}.sock`);
}

/** A fresh HOME / config dir pair inside the scratch folder. */
export function newHome(name) {
  const home = path.join(SCRATCH, `${name}-${++pipeSeq}`);
  fs.mkdirSync(home, { recursive: true });
  return { home, config: path.join(home, "cfg") };
}

let failures = 0;
let passes = 0;
export function ok(cond, message) {
  cond ? passes++ : failures++;
  console.log((cond ? "  PASS " : "  FAIL ") + message);
  return !!cond;
}
export function section(name) {
  console.log(`== ${name} ==`);
}
export function finish() {
  console.log(`\n${passes}/${passes + failures} passed`);
  process.exit(failures ? 1 : 0);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(fn, ms = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(25);
  }
  return fn();
}

const children = new Set();
process.on("exit", () => {
  for (const c of children) {
    try {
      c.kill();
    } catch {}
  }
});

/** The env every spawned host or server gets. */
export function safeEnv(pipe, home, extra = {}) {
  return { ...process.env, FAMILIAR_PIPE: pipe, HOME: home.home, USERPROFILE: home.home, FAMILIAR_CONFIG_DIR: home.config, ...extra };
}

/**
 * Start a real native-host.js whose browser side is scripted by the test:
 * frames the host writes land in `received` and in onMessage callbacks.
 */
export function fakeExtension(pipe, { home = newHome("ext"), identity = null, extraEnv = {} } = {}) {
  const child = spawn(process.execPath, [HOST], { env: safeEnv(pipe, home, extraEnv), stdio: ["pipe", "pipe", "pipe"] });
  children.add(child);
  child.on("exit", () => children.delete(child));
  const fromHost = [];
  const listeners = [];
  onNativeFrames(child.stdout, (msg) => {
    fromHost.push(msg);
    listeners.forEach((fn) => fn(msg));
  });
  const errLog = [];
  child.stderr.on("data", (c) => errLog.push(String(c)));
  const send = (msg) => {
    try {
      child.stdin.write(encodeNative(msg));
    } catch {
      // the host may already be gone
    }
  };
  const ext = {
    proc: child,
    home,
    received: fromHost,
    stderr: () => errLog.join(""),
    onMessage: (fn) => listeners.push(fn),
    send,
    /** Reply "<label>:<tool>" to each tool_request; tools named never* or hang* get no reply. */
    autoRespond(label) {
      listeners.push((m) => {
        if (m.type !== "tool_request" || /^(never|hang)/.test(m.tool)) return;
        send({ id: m.id, type: "tool_response", result: { content: [{ type: "text", text: `${label}:${m.tool}` }] } });
      });
    },
    disconnect: () => child.stdin.end(),
    kill: () => child.kill()
  };
  if (identity) send({ type: "browser_hello", ...identity });
  return ext;
}

/** Stand-in for an MCP server process: connects to the bridge and says hello. */
export function fakeClient(pipe, hello = {}) {
  const conn = net.connect(pipe);
  const inbox = [];
  let ended = false;
  let counter = 0;
  conn.on("error", () => {});
  conn.on("close", () => {
    ended = true;
  });
  onJsonLines(conn, (msg) => inbox.push(msg));
  const ready = new Promise((resolve) => {
    conn.once("connect", () => {
      conn.write(jsonLine({ type: "client_hello", ...hello }));
      resolve();
    });
  });
  const send = (m) => conn.write(jsonLine(m));
  return {
    socket: conn,
    received: inbox,
    ready,
    isClosed: () => ended,
    send,
    /** Send a tool request and wait for its reply (null once `ms` has passed). */
    call(tool, args = {}, ms = 5000) {
      counter += 1;
      const id = String(counter);
      send({ id, type: "tool_request", tool, args });
      return until(() => inbox.find((m) => m.id === id), ms);
    },
    lastId: () => String(counter),
    nextId: () => String(++counter),
    close: () => conn.end(),
    destroy: () => conn.destroy()
  };
}

/** Run a node snippet in the host folder with a safe env; returns stdout's last line. */
export function runNode(code, env, timeout = 30000) {
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: HOST_DIR, env, encoding: "utf-8", timeout });
  return { out: (res.stdout || "").trim(), err: res.stderr || "", status: res.status };
}

export function lastJson(out) {
  try {
    return JSON.parse(String(out).split("\n").pop());
  } catch {
    return null;
  }
}

export function text(reply) {
  return (reply && reply.result && reply.result.content && reply.result.content[0] && reply.result.content[0].text) || (reply && reply.error) || "";
}

/** List every file under a folder (relative paths), for "wrote nothing" checks. */
export function filesUnder(dir) {
  const out = [];
  const walk = (d) => {
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(path.relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}
