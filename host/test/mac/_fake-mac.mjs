// Stand-ins for Familiar for Mac in tests: never the real app.
//
// makeFakeHelper(dir) writes an executable script that behaves like the
// helper inside the app bundle (`familiar-mac mcp`): it answers initialize
// itself, then relays every other message to the app over FAMILIAR_MAC_SOCK
// after the hello frame, and answers app_not_running when nothing listens
// there. `familiar-mac status --json` prints what the app reports, or
// running false when it is not there.
//
// fakeApp(sockPath, handler) is the app's side of that socket: it records
// each hello and answers JSON-RPC requests with handler(method, params),
// which returns a result, or { error: { code, message } }.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-mac-test-"));
process.on("exit", () => {
  try {
    fs.rmSync(SCRATCH, { recursive: true, force: true });
  } catch {}
});

const HELPER_SOURCE = String.raw`
const net = require("net");
const sockPath = process.env.FAMILIAR_MAC_SOCK;
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const args = process.argv.slice(2);

function lines(stream, fn) {
  let buf = "";
  stream.setEncoding("utf-8");
  stream.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) !== -1) {
      const l = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (l) fn(l);
    }
  });
}

function hello() {
  return { type: "hello", proto: 1, kind: args[0] === "status" ? "cli" : "mcp", helper_version: "test", env: { FAMILIAR_SESSION: process.env.FAMILIAR_SESSION || null, FAMILIAR_SESSION_NAME: process.env.FAMILIAR_SESSION_NAME || null }, cwd: process.cwd() };
}

if (args[0] === "status") {
  const c = net.connect(sockPath);
  c.on("error", () => {
    out({ running: false, socket: sockPath, error: "Familiar for Mac is not running." });
    process.exit(1);
  });
  c.on("connect", () => c.write(JSON.stringify(hello()) + "\n" + JSON.stringify({ jsonrpc: "2.0", id: 1, method: "familiar/status" }) + "\n"));
  lines(c, (l) => {
    const m = JSON.parse(l);
    if (m.type === "hello_ack") return;
    if (m.id === 1) {
      out({ running: true, socket: sockPath, ...(m.result || {}) });
      process.exit(0);
    }
  });
} else if (args[0] === "mcp") {
  let conn = null;
  let ready = false;
  const queue = [];
  const notRunning = (m) => {
    if (m.method === "tools/call") out({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "Error [app_not_running]: Familiar for Mac is not running and could not be started.\nNext step: open it from ~/Applications." }], isError: true } });
    else out({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "app_not_running: Familiar for Mac is not running" } });
  };
  const connect = () => {
    conn = net.connect(sockPath);
    conn.on("error", () => {
      conn = null;
      ready = false;
      while (queue.length) notRunning(queue.shift());
    });
    conn.on("close", () => {
      conn = null;
      ready = false;
    });
    conn.on("connect", () => conn.write(JSON.stringify(hello()) + "\n"));
    lines(conn, (l) => {
      const m = JSON.parse(l);
      if (m.type === "hello_ack") {
        ready = true;
        while (queue.length) conn.write(JSON.stringify(queue.shift()) + "\n");
        return;
      }
      out(m);
    });
  };
  lines(process.stdin, (l) => {
    const m = JSON.parse(l);
    if (m.method === "initialize") return out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "familiar-mac", version: "test" } } });
    if (m.method === "notifications/initialized") return;
    if (m.method === "test/die") process.exit(3);
    if (m.id === undefined) {
      // Notifications (notifications/cancelled) go on to the app, as the real helper's do.
      if (ready) conn.write(JSON.stringify(m) + "\n");
      return;
    }
    if (ready) return conn.write(JSON.stringify(m) + "\n");
    queue.push(m);
    if (!conn) connect();
  });
  process.stdin.on("end", () => process.exit(0));
} else {
  process.exit(2);
}
`;

let helperSeq = 0;
/** Write the fake helper (an executable node script) and return its path. */
export function makeFakeHelper(dir = SCRATCH) {
  const p = path.join(dir, `familiar-mac-${++helperSeq}`);
  fs.writeFileSync(p, `#!${process.execPath}\n${HELPER_SOURCE}`);
  fs.chmodSync(p, 0o755);
  return p;
}

let sockSeq = 0;
/** A fresh socket path in the scratch folder (short, for the unix socket limit). */
export function newSock() {
  return path.join(SCRATCH, `m${++sockSeq}.sock`);
}

/** A fake Familiar for Mac app on sockPath. */
export async function fakeApp(sockPath, handler) {
  const hellos = [];
  const requests = [];
  const conns = new Set();
  const server = net.createServer((c) => {
    conns.add(c);
    c.on("close", () => conns.delete(c));
    c.on("error", () => {});
    let buf = "";
    let greeted = false;
    c.setEncoding("utf-8");
    c.on("data", async (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const m = JSON.parse(line);
        if (!greeted) {
          greeted = true;
          hellos.push(m);
          c.write(JSON.stringify({ type: "hello_ack", proto: 1, app_version: "0.5.0", session: m.env && m.env.FAMILIAR_SESSION ? m.env.FAMILIAR_SESSION : "s1234" }) + "\n");
          continue;
        }
        if (m.id === undefined) {
          requests.push({ method: m.method, params: m.params, notification: true });
          continue;
        }
        requests.push({ method: m.method, params: m.params });
        let answer;
        try {
          answer = await handler(m.method, m.params);
        } catch (e) {
          answer = { error: { code: -32000, message: String(e.message || e) } };
        }
        if (answer && answer.error) c.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: answer.error }) + "\n");
        else c.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: answer }) + "\n");
      }
    });
  });
  await new Promise((resolve) => server.listen(sockPath, resolve));
  return {
    hellos,
    requests,
    methods: () => requests.map((r) => (r.method === "tools/call" ? `tools/call ${r.params.name}` : r.method)),
    close: () =>
      new Promise((resolve) => {
        for (const c of conns) c.destroy();
        server.close(() => resolve());
      })
  };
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
