#!/usr/bin/env node
//
// The host half of the package seam: module discovery (host/familiar/load.js), tool
// schema extension, tools answered in the MCP server process, and the native
// host's session passthrough, host tools and extension message handlers.
//
// Runs the REAL native-host.js against a fake extension and a fake MCP client
// on a scratch pipe, with fixture modules loaded through FAMILIAR_TEST_MODULES.
//
// Run: node host/test/seam.test.mjs

import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { encodeNative, onNativeFrames, onJsonLines, jsonLine } from "./_wire.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOST = path.join(HERE, "..", "native-host.js");
const FIXTURES = path.join(HERE, "fixtures", "seam-modules");
const PIPE =
  process.platform === "win32"
    ? `\\\\.\\pipe\\familiar-seam-test-${process.pid}`
    : path.join(process.env.TMPDIR || "/tmp", `familiar-seam-test-${process.pid}.sock`);

let failures = 0;
let passes = 0;
const ok = (cond, message) => {
  cond ? passes++ : failures++;
  console.log((cond ? "  PASS " : "  FAIL ") + message);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = fn();
    if (v) return v;
    await sleep(25);
  }
  return fn();
}

function runNode(code) {
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd: path.join(HERE, ".."),
    env: { ...process.env, FAMILIAR_TEST_MODULES: FIXTURES, FAMILIAR_PIPE: PIPE + ".none" },
    encoding: "utf-8",
    timeout: 20000
  });
  return (res.stdout || "").trim() + (res.status === 0 ? "" : `\n[exit ${res.status}] ${res.stderr}`);
}

console.log("== tool schemas can be added and extended from host/tools/ ==");
{
  const out = runNode(`
    const m = await import("./tool-definitions.js");
    const list = m.toolsAsJsonSchemaList();
    const local = list.find((t) => t.name === "seam_local");
    const computer = list.find((t) => t.name === "computer");
    console.log(JSON.stringify({
      local: !!local && !!local.inputSchema.properties.word,
      extra: !!computer.inputSchema.properties.seam_extra,
      kept: !!computer.inputSchema.properties.coordinate,
      builtin: list.some((t) => t.name === "navigate")
    }));
  `);
  let r = {};
  try {
    r = JSON.parse(out.split("\n").pop());
  } catch {}
  ok(r.local === true, `a module adds a tool with its schema (${out.slice(0, 120)})`);
  ok(r.extra === true && r.kept === true, "a module adds a parameter to a built-in tool without losing the others");
  ok(r.builtin === true, "the core tools are still listed");
}

console.log("== a tool can be answered inside the MCP server process ==");
{
  const out = runNode(`
    const rt = await import("./tool-runtime.js");
    const r = await rt.callTool("seam_local", { word: "hi" });
    const s = rt.sessionInfo();
    console.log(JSON.stringify({ text: r.content[0].text, session: typeof s.session === "string" && s.session.length > 8 }));
    process.exit(0);
  `);
  let r = {};
  try {
    r = JSON.parse(out.split("\n").pop());
  } catch {}
  ok(r.text === "local hi session=string", `a local tool answers without a browser (${out.slice(0, 120)})`);
  ok(r.session === true, "the process has a stable session id");
}

// The real host with a scripted browser on its stdio.
function fakeExtension() {
  const child = spawn(process.execPath, [HOST], {
    env: { ...process.env, FAMILIAR_PIPE: PIPE, FAMILIAR_TEST_MODULES: FIXTURES },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const fromHost = [];
  onNativeFrames(child.stdout, (msg) => fromHost.push(msg));
  const errLog = [];
  child.stderr.on("data", (c) => errLog.push(String(c)));
  return {
    proc: child,
    received: fromHost,
    stderr: () => errLog.join(""),
    send: (msg) => child.stdin.write(encodeNative(msg))
  };
}

// A bare MCP-side connection to the bridge that introduces itself with `hello`.
function fakeClient(hello) {
  const conn = net.connect(PIPE);
  const inbox = [];
  conn.on("error", () => {});
  onJsonLines(conn, (msg) => inbox.push(msg));
  conn.once("connect", () => conn.write(jsonLine({ type: "client_hello", ...hello })));
  return { socket: conn, received: inbox, send: (m) => conn.write(jsonLine(m)) };
}

const ext = fakeExtension();
await until(() => /listening on .* \(native host\)/.test(ext.stderr()));

console.log("== the native host passes each client's session to the extension ==");
const client = fakeClient({ session: "sess-123", name: "research", pid: 4242 });
await until(() => client.received.some((m) => m.type === "client_ack"));
const joined = await until(() => ext.received.find((m) => m.type === "client_joined"));
ok(!!joined && joined.session === "sess-123" && joined.sessionName === "research", "the extension is told who attached");

client.send({ id: "1", type: "tool_request", tool: "navigate", args: { url: "https://a.test" } });
const fwd = await until(() => ext.received.find((m) => m.type === "tool_request" && m.tool === "navigate"));
ok(!!fwd && fwd.session === "sess-123" && fwd.sessionName === "research", "a forwarded request carries the session");
ok(!!fwd && /^h\d+_1$/.test(fwd.id), "the request id is still namespaced per client");
ext.send({ id: fwd.id, type: "tool_response", result: { content: [{ type: "text", text: "done" }] } });
const back = await until(() => client.received.find((m) => m.id === "1"));
ok(!!back && back.result.content[0].text === "done", "the reply is routed back under the client's own id");

console.log("== a host tool is answered by the host and never reaches the browser ==");
client.send({ id: "2", type: "tool_request", tool: "seam_host_tool", args: { x: 5 } });
const hostReply = await until(() => client.received.find((m) => m.id === "2"));
ok(!!hostReply && hostReply.type === "tool_response" && hostReply.result.content[0].text === "host tool for sess-123 (research) arg=5", "the host tool answers with its client context");
ok(!ext.received.some((m) => m.tool === "seam_host_tool"), "the extension never saw the request");
client.send({ id: "3", type: "tool_request", tool: "seam_host_throws", args: {} });
const hostErr = await until(() => client.received.find((m) => m.id === "3"));
ok(!!hostErr && hostErr.type === "tool_error" && /on purpose/.test(hostErr.error), "a host tool that throws becomes a tool_error");

console.log("== a module can claim a message type the extension sends ==");
ext.send({ type: "seam_ping", id: "nr_1", n: 9 });
const pong = await until(() => ext.received.find((m) => m.id === "nr_1"));
ok(!!pong && pong.ok === true && pong.result.pong === 9 && pong.result.started === true, "the handler replies in the shape askHost() expects");
ok(!!pong && pong.result.clients === 1, "the handler sees the attached clients");

console.log("== the extension hears when a client goes away ==");
client.socket.destroy();
const gone = await until(() => ext.received.find((m) => m.type === "client_gone"));
ok(!!gone && gone.session === "sess-123", "client_gone names the session");

ext.proc.kill();
console.log(`\n${passes}/${passes + failures} passed`);
process.exit(failures ? 1 : 0);
