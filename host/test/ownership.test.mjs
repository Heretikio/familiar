#!/usr/bin/env node
// Bridge ownership: one native host owns the pipe and serves many MCP clients.
//
// Real host/native-host.js processes with a fake extension on their stdio,
// fake MCP clients on a scratch pipe, and real host/tool-runtime.js processes
// (host/test/runtime-client.mjs). Checks: claiming a free pipe, request and
// reply routing under the client's own id, many concurrent clients, clients
// that die mid-request or before saying hello, attach and detach counting,
// a fresh host after a crowd of stale clients, releasing the pipe when the
// extension goes, recording_complete fan-out, a runtime that joins but never
// owns, sessions that outlive a host, a session started before any host, and
// a second host waiting its turn.
//
// Slow (several multi-second waits). Run: node host/test/ownership.test.mjs

import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// Every process this test starts writes its exit breadcrumbs (host-exits.log,
// server-exits.log) under a scratch folder, never under the real
// ~/.config/familiar of the person running the tests.
{
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const scratch = mkdtempSync(path.join(tmpdir(), "familiar-host-test-"));
  process.env.HOME = scratch;
  process.env.FAMILIAR_CONFIG_DIR = path.join(scratch, "config");
  process.on("exit", () => {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {}
  });
}

const { ok, section, finish, until, sleep, newPipe, newHome, fakeExtension, fakeClient, safeEnv, text } = await import("./sessions/_bridge.mjs");
const { onJsonLines } = await import("./_wire.mjs");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_CLIENT = path.join(HERE, "runtime-client.mjs");

const serving = (ext) => /\] listening on .* \(native host\)/.test(ext.stderr());

/** Answer "hang_echo" (which autoRespond leaves alone) with the request's args as JSON, after a short random delay. */
function echoResponder(ext) {
  ext.onMessage((m) => {
    if (m.type !== "tool_request" || m.tool !== "hang_echo") return;
    setTimeout(() => ext.send({ id: m.id, type: "tool_response", result: { content: [{ type: "text", text: JSON.stringify(m.args) }] } }), Math.floor(Math.random() * 40));
  });
}

function canConnect(pipe, ms = 500) {
  return new Promise((resolve) => {
    const s = net.createConnection(pipe);
    const done = (v) => {
      clearTimeout(t);
      s.destroy();
      resolve(v);
    };
    const t = setTimeout(() => done(false), ms);
    s.on("connect", () => done(true));
    s.on("error", () => done(false));
  });
}

const runtimes = new Set();
process.on("exit", () => {
  for (const r of runtimes) {
    try {
      r.proc.kill();
    } catch {}
  }
});

/** A real tool-runtime.js process on this pipe. */
function runtimeClient(pipe, extraEnv = {}) {
  const proc = spawn(process.execPath, [RUNTIME_CLIENT], { env: safeEnv(pipe, newHome("rt"), extraEnv), stdio: ["pipe", "pipe", "pipe"] });
  const r = { proc, stderr: "", replies: [] };
  onJsonLines(proc.stdout, (reply) => r.replies.push(reply), { lenient: true });
  proc.stderr.on("data", (c) => (r.stderr += c));
  r.call = async (tool, ms = 8000) => {
    const before = r.replies.length;
    proc.stdin.write(`call ${tool}\n`);
    return until(() => r.replies.slice(before).find((x) => x.tool === tool), ms);
  };
  r.stop = () => {
    try {
      proc.stdin.end();
    } catch {}
    try {
      proc.kill();
    } catch {}
  };
  runtimes.add(r);
  proc.on("exit", () => runtimes.delete(r));
  return r;
}

section("a host claims a free pipe");
const pipe = newPipe();
const host = fakeExtension(pipe);
echoResponder(host);
host.autoRespond("host");
ok(!!(await until(() => serving(host))), "says it is serving the bridge");
ok(await canConnect(pipe), "the pipe accepts connections");

section("a request reaches the extension and the answer comes back under the client's id");
{
  const c = fakeClient(pipe, { session: "one" });
  await c.ready;
  c.send({ id: "1", type: "tool_request", tool: "navigate", args: { url: "a" } });
  const seen = await until(() => host.received.find((m) => m.type === "tool_request" && m.tool === "navigate"));
  ok(!!seen && seen.id !== "1" && /_1$/.test(seen.id), `delivered with a per-client id (${seen && seen.id})`);
  const reply = await until(() => c.received.find((m) => m.id === "1"));
  ok(!!reply && reply.type === "tool_response" && text(reply) === "host:navigate", "the client gets the reply as id 1");
  c.destroy();
}

section("eight clients at once each get only their own answers");
{
  const crowd = Array.from({ length: 8 }, (_, i) => fakeClient(pipe, { session: `m${i}` }));
  await Promise.all(crowd.map((c) => c.ready));
  crowd.forEach((c, i) => {
    for (let k = 1; k <= 5; k++) c.send({ id: String(k), type: "tool_request", tool: "hang_echo", args: { who: i, k } });
  });
  await until(() => crowd.every((c) => c.received.filter((m) => m.type === "tool_response").length >= 5), 8000);
  const clean = crowd.every((c, i) => {
    const replies = c.received.filter((m) => m.type === "tool_response");
    return replies.length === 5 && replies.every((m) => JSON.parse(text(m)).who === i && JSON.parse(text(m)).k === Number(m.id));
  });
  ok(clean, "every reply went to the client that asked, under the id it used");
  crowd.forEach((c) => c.destroy());
}

section("clients that die mid-request or before saying hello do not hurt the host");
{
  const survivor = fakeClient(pipe, { session: "survivor" });
  await survivor.ready;
  const doomed = Array.from({ length: 20 }, (_, i) => fakeClient(pipe, { session: `d${i}` }));
  await Promise.all(doomed.map((c) => c.ready));
  doomed.forEach((c) => c.send({ id: "1", type: "tool_request", tool: "hang_forever", args: {} }));
  await sleep(100);
  doomed.forEach((c) => c.destroy());
  const silent = Array.from({ length: 20 }, () => {
    const s = net.createConnection(pipe);
    s.on("error", () => {});
    s.on("connect", () => s.destroy());
    return s;
  });
  await sleep(800);
  ok(host.proc.exitCode === null, "the host is still running");
  const r = await survivor.call("hang_echo", { who: "survivor" });
  ok(!!r && JSON.parse(text(r)).who === "survivor", "the surviving client is still served");
  silent.forEach((s) => s.destroy());
  survivor.destroy();
}

section("attach and detach are counted");
{
  await sleep(300);
  const twelve = Array.from({ length: 12 }, (_, i) => fakeClient(pipe, { session: `c${i}` }));
  await Promise.all(twelve.map((c) => c.ready));
  ok(!!(await until(() => /now 12 attached/.test(host.stderr()))), "twelve clients attached");
  twelve.forEach((c, i) => (i % 2 ? c.close() : c.destroy()));
  ok(!!(await until(() => /-client \S+, now 0 attached/.test(host.stderr()))), "all of them detached, half closed and half destroyed");
}

section("recording_complete reaches every attached client");
{
  const listeners = Array.from({ length: 3 }, (_, i) => fakeClient(pipe, { session: `r${i}` }));
  await Promise.all(listeners.map((c) => c.ready));
  await until(() => host.received.filter((m) => m.type === "client_joined" && /^r\d$/.test(m.session)).length === 3);
  host.send({ type: "recording_complete", recording_id: "rec_1", path: "/x", schema: "v0", transcript_status: "ok", summary: "s" });
  const all = await until(() => listeners.every((c) => c.received.some((m) => m.type === "recording_complete" && m.recording_id === "rec_1")));
  ok(!!all, "all three got it");
  listeners.forEach((c) => c.destroy());
}

section("a real tool-runtime process joins the bridge and never owns it");
const rt = runtimeClient(pipe);
ok(!!(await until(() => /attached to .* \(MCP client\)/.test(rt.stderr))), "it says it joined");
ok(!/listening on/.test(rt.stderr), "it does not claim the pipe");
const viaRuntime = await rt.call("navigate");
ok(!!viaRuntime && viaRuntime.text === "host:navigate", `its call is served (${viaRuntime && viaRuntime.text})`);

section("when the extension disconnects the pipe is released at once");
{
  host.disconnect();
  await until(() => host.proc.exitCode !== null, 3000);
  ok(host.proc.exitCode === 0, "the host exited cleanly");
  ok(!(await canConnect(pipe)), "the pipe no longer accepts");
}

section("the session survives the host being replaced");
{
  const next = fakeExtension(pipe);
  next.autoRespond("next");
  ok(!!(await until(() => serving(next))), "a new host claims the pipe");
  const r = await rt.call("navigate", 10000);
  ok(!!r && r.text === "next:navigate", `the same runtime process is served by the new host (${r && r.text})`);
  const fresh = fakeClient(pipe, { session: "fresh" });
  await fresh.ready;
  ok(text(await fresh.call("navigate")) === "next:navigate", "a new client is served too");
  fresh.destroy();
  next.kill();
  await until(() => next.proc.exitCode !== null || next.proc.signalCode !== null);
}
rt.stop();

section("thirty stale clients do not stop a fresh host");
{
  const p2 = newPipe();
  const first = fakeExtension(p2);
  await until(() => serving(first));
  const stale = Array.from({ length: 30 }, (_, i) => fakeClient(p2, { session: `s${i}` }));
  await Promise.all(stale.map((c) => c.ready));
  first.disconnect();
  await until(() => first.proc.exitCode !== null, 3000);
  const second = fakeExtension(p2);
  second.autoRespond("second");
  ok(!!(await until(() => serving(second), 5000)), "the fresh host claims the pipe");
  const c = fakeClient(p2, { session: "new" });
  await c.ready;
  ok(text(await c.call("navigate")) === "second:navigate", "and serves a new client");
  c.destroy();
  stale.forEach((s) => s.destroy());
  second.kill();
}

section("a session started before any host waits quietly, then joins");
{
  const p3 = newPipe();
  const early = runtimeClient(p3);
  await sleep(3000);
  ok(early.proc.exitCode === null, "still running with no host");
  ok(!/attached to .* \(MCP client\)/.test(early.stderr), "and does not claim to have joined");
  const late = fakeExtension(p3);
  late.autoRespond("late");
  await until(() => serving(late));
  ok(!!(await until(() => /attached to .* \(MCP client\)/.test(early.stderr), 8000)), "joins within 8 s once a host appears");
  const r = await early.call("navigate");
  ok(!!r && r.text === "late:navigate", "and is served");
  early.stop();
  late.kill();
}

section("a second host waits while the first owns the pipe, then takes over");
{
  const p4 = newPipe();
  const a = fakeExtension(p4);
  a.autoRespond("a");
  await until(() => serving(a));
  const b = fakeExtension(p4);
  b.autoRespond("b");
  await sleep(2500);
  ok(!serving(b), "the second host does not claim a pipe that is owned");
  ok(b.proc.exitCode === null, "and keeps running");
  a.disconnect();
  ok(!!(await until(() => serving(b), 5000)), "it claims the pipe within 5 s after the first host goes");
  const c = fakeClient(p4, { session: "after" });
  await c.ready;
  ok(text(await c.call("navigate")) === "b:navigate", "and serves clients");
  c.destroy();
  b.kill();
}

finish();
