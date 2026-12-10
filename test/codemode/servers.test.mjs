// Code mode: the loopback callback server, execute_code's sandbox lifecycle
// (with a fake sandbox), and both MCP servers over an in-memory transport.
// Covers FAMILIAR_TOOLS / FAMILIAR_HIDE_TOOLS, schema coercion and client cancel.
// No wrangler and no browser needed; sandbox.test.mjs runs the real Worker.

import { ok, section, done } from "../_harness.mjs";
import { Client } from "../../host/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../../host/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";

import * as runtimeModule from "../../host/tool-runtime.js";
import * as definitions from "../../host/tool-definitions.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildToolView, createCodeMode, openToolCallbackServer, startSidecar, CANCELLED_TEXT } from "../../host/codemode/common.js";
import { buildCodemodeServer } from "../../host/codemode/server-codemode.js";
import { buildHybridServer, CHANNEL_METHOD } from "../../host/codemode/server-hybrid.js";

const text = (r) => (r && r.content && r.content[0] && r.content[0].text) || "";
const tx = (t) => ({ content: [{ type: "text", text: t }] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A runtime that records calls. `answer(name, args, opts)` decides the reply. */
function fakeRuntime(answer = () => tx("ok")) {
  const calls = [];
  let recordingCb = null;
  return {
    calls,
    callTool: async (name, args, opts = {}) => {
      calls.push({ name, args, signal: opts.signal || null });
      return answer(name, args, opts);
    },
    normalizeArgs: runtimeModule.normalizeArgs,
    coerceBySchema: runtimeModule.coerceBySchema,
    filterTools: runtimeModule.filterTools,
    onRecordingNotice: (cb) => {
      recordingCb = cb;
      return () => (recordingCb = null);
    },
    fireRecording: (ev) => recordingCb && recordingCb(ev),
  };
}

async function post(url, body, headers = {}) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
  const raw = await res.text();
  let json = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {}
  return { status: res.status, json, raw };
}

async function connect(server) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await server.connect(a);
  await client.connect(b);
  return client;
}

// ---------------------------------------------------------------------------
section("callback server");
{
  const rt = fakeRuntime((name, args) => {
    if (name === "fails") return { content: [{ type: "text", text: "it broke" }, { type: "text", text: "badly" }], isError: true };
    if (name === "fails_silently") return { content: [], isError: true };
    if (name === "throws") throw new Error("thrown here");
    if (name === "slow") return new Promise((r) => setTimeout(() => r(tx("late")), 400));
    return tx(JSON.stringify({ got: args }) + "\nnote");
  });
  const cb = await openToolCallbackServer({
    callTool: rt.callTool,
    isAllowed: (n) => n !== "hidden_tool",
    prepareArgs: (n, a) => (n === "prep" ? { ...a, prepared: true } : a),
  });
  const base = `http://127.0.0.1:${cb.port}`;
  const run = cb.beginRun(null);

  let r = await post(`${run.url}/tool/navigate`, JSON.stringify({ url: "https://a.test" }));
  ok(r.status === 200 && r.json.got.url === "https://a.test" && r.json._text === "note", "200 with the unwrapped result");
  ok(rt.calls.at(-1).signal instanceof AbortSignal, "inner call gets an abort signal");

  r = await post(`${run.url}/tool/navigate`, "");
  ok(r.status === 200 && JSON.stringify(r.json.got) === "{}", "empty body means {}");

  r = await post(`${run.url}/tool/prep`, "{}");
  ok(r.json.got.prepared === true, "arguments go through prepareArgs");

  r = await post(`${run.url}/tool/${encodeURIComponent("we ird")}`, "{}");
  ok(rt.calls.at(-1).name === "we ird", "tool name is URL-decoded");

  r = await post(`${run.url}/tool/navigate`, "{nope");
  ok(r.status === 400 && /not valid JSON/.test(r.json.error), "invalid JSON is 400 with a reason");

  r = await post(`${run.url}/tool/fails`, "{}");
  ok(r.status === 500 && r.json.error === "it broke\nbadly", "isError result is 500 with joined text");

  r = await post(`${run.url}/tool/fails_silently`, "{}");
  ok(r.status === 500 && /fails_silently/.test(r.json.error), "isError without text gets a fallback naming the tool");

  r = await post(`${run.url}/tool/throws`, "{}");
  ok(r.status === 500 && r.json.error === "thrown here", "a throw is 500 with its message");

  const before = rt.calls.length;
  r = await post(`${run.url}/tool/hidden_tool`, "{}");
  ok(r.status === 500 && /not available in this session/.test(r.json.error) && rt.calls.length === before, "hidden tools are refused without reaching the runtime");

  r = await post(`${base}/tool/navigate`, "{}");
  ok(r.status === 404, "a path without a live run id is 404");
  r = await post(`${base}/run/notarealrun/tool/navigate`, "{}");
  ok(r.status === 404, "an unknown run id is 404");
  const g = await fetch(`${run.url}/tool/navigate`);
  ok(g.status === 404, "GET is 404");
  r = await post(`${run.url}/tool/navigate`, "{}", { origin: "https://evil.test" });
  ok(r.status === 403, "requests with a browser Origin are refused");

  // Cancel: an outer abort reaches the in-flight inner call and refuses later ones.
  const outer = new AbortController();
  const run2 = cb.beginRun(outer.signal);
  const pending = post(`${run2.url}/tool/slow`, "{}");
  await sleep(50);
  const innerSignal = rt.calls.at(-1).signal;
  outer.abort();
  ok(innerSignal.aborted, "outer cancel aborts the inner call's signal");
  r = await pending;
  ok(r.status === 500 && r.json.error === CANCELLED_TEXT, "the cancelled call reports cancellation");
  const n = rt.calls.length;
  r = await post(`${run2.url}/tool/navigate`, "{}");
  ok(r.status === 500 && r.json.error === CANCELLED_TEXT && rt.calls.length === n, "calls after the cancel never reach the runtime");

  run.end();
  r = await post(`${run.url}/tool/navigate`, "{}");
  ok(r.status === 404, "a finished run's path is gone");
  run2.end();
  await cb.close();
}

// ---------------------------------------------------------------------------
section("tool view: filtering and coercion");
{
  const rt = fakeRuntime();
  const all = definitions.toolsAsJsonSchemaList();
  const v1 = buildToolView({ runtime: rt, definitions, env: {} });
  ok(v1.listed.length === all.length, "no env: every tool");
  const v2 = buildToolView({ runtime: rt, definitions, env: { FAMILIAR_TOOLS: "navigate,computer,find", FAMILIAR_HIDE_TOOLS: "find" } });
  ok(v2.listed.map((t) => t.name).join() === "computer,navigate" || v2.listed.map((t) => t.name).join() === "navigate,computer", "FAMILIAR_TOOLS and FAMILIAR_HIDE_TOOLS applied");
  ok(v2.allowed.has("navigate") && !v2.allowed.has("find"), "allowed set follows the filter");
  const coerced = v1.prepareArgs("read_console_messages", { tabId: "7", onlyErrors: "TRUE", limit: "5" });
  ok(coerced.tabId === 7 && coerced.onlyErrors === true && coerced.limit === 5, "string numbers and booleans repaired by schema");
  ok(JSON.stringify(v1.prepareArgs("navigate", undefined)) === "{}", "missing args become {}");
}

// ---------------------------------------------------------------------------
section("createCodeMode with a fake sandbox");

function fakeSandbox({ delay = 0, fail = null, reply = null } = {}) {
  const runs = [];
  const sb = {
    runs,
    stopped: false,
    run: async (body, signal) => {
      runs.push({ body, signal });
      if (reply) return reply(body, signal);
      return { result: "fine", logs: [], latencyMs: 1, calls: [] };
    },
    stop: async () => {
      sb.stopped = true;
    },
    stopSync: () => {
      sb.stopped = true;
    },
  };
  const box = { sb, launch: null, launchedWith: null };
  const launch = async (opts) => {
    box.launchedWith = opts;
    if (delay) await sleep(delay);
    if (fail) throw new Error(fail);
    return sb;
  };
  box.launch = launch;
  return box;
}

{
  const rt = fakeRuntime();
  const view = buildToolView({ runtime: rt, definitions, env: { FAMILIAR_HIDE_TOOLS: "gif_creator" } });

  // Unavailable sandbox.
  let f = fakeSandbox({ fail: "wrangler is not installed" });
  let cm = await createCodeMode({ variant: "codemode", runtime: rt, view, launchSandbox: f.launch });
  let res = await cm.execute("async () => 1");
  ok(res.isError && /unavailable: wrangler is not installed/.test(text(res)), "failed startup: sandbox unavailable with the reason");
  ok(cm.status() === "failed", "status failed");
  await cm.close();

  // Slow startup: the first call waits instead of failing.
  f = fakeSandbox({ delay: 300 });
  cm = await createCodeMode({ variant: "codemode", runtime: rt, view, launchSandbox: f.launch });
  ok(cm.status() === "starting", "status starting");
  const t0 = Date.now();
  res = await cm.execute("async () => 1");
  ok(!res.isError && /Returned:\nfine/.test(text(res)) && Date.now() - t0 >= 250, "a call during boot waits for the sandbox");
  const warm = f.sb.runs[0].body;
  ok(warm.code === "async () => 0" && warm.timeoutMs === 30000, "warm-up program with a 30 s budget ran first");
  const body = f.sb.runs.at(-1).body;
  ok(body.code === "async () => 1" && body.namespace === "chrome" && body.timeoutMs === 300000, "run body: code, namespace, 5 min budget");
  ok(body.toolNames.includes("navigate") && !body.toolNames.includes("gif_creator"), "toolNames follow FAMILIAR_HIDE_TOOLS");
  ok(/^[A-Za-z0-9_-]{20,}$/.test(body.runId) && body.callbackUrl === undefined, "the run body carries the per-run secret id, never an address to call");
  ok(Number.isInteger(f.launchedWith && f.launchedWith.callbackPort) && f.launchedWith.callbackPort > 0, "the sandbox is told the callback port when it starts");
  ok(!/gif_creator:/.test(cm.description) && /navigate: \(input: NavigateInput\)/.test(cm.description), "API block in the description follows the filter");
  await cm.close();
  ok(f.sb.stopped, "close stops the sandbox");

  // Non-2xx from the Worker becomes an error result.
  f = fakeSandbox({
    reply: () => {
      throw new Error("sandbox answered HTTP 500: kaput");
    },
  });
  cm = await createCodeMode({ variant: "hybrid", runtime: rt, view, launchSandbox: f.launch, warmUp: false });
  await cm.ready;
  res = await cm.execute("async () => 1");
  ok(res.isError && /could not reach the sandbox: sandbox answered HTTP 500: kaput/.test(text(res)), "worker failure is an error result");
  await cm.close();

  // Cancel while running: the run's signal aborts and the reply says cancelled.
  f = fakeSandbox({
    reply: (_body, signal) =>
      new Promise((_r, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
  });
  cm = await createCodeMode({ variant: "hybrid", runtime: rt, view, launchSandbox: f.launch, warmUp: false });
  await cm.ready;
  const ac = new AbortController();
  const p = cm.execute("async () => { for(;;) await chrome.find({}) }", { signal: ac.signal });
  await sleep(30);
  ac.abort();
  res = await p;
  ok(res.isError && /cancelled by the client/.test(text(res)), "cancel ends execute_code with a cancelled error");
  ok(f.sb.runs.at(-1).signal.aborted, "the sandbox request was aborted");
  const pre = new AbortController();
  pre.abort();
  const nRuns = f.sb.runs.length;
  res = await cm.execute("async () => 1", { signal: pre.signal });
  ok(res.isError && /cancelled/.test(text(res)) && f.sb.runs.length === nRuns, "already-cancelled call never runs");
  await cm.close();

  // Cancel while waiting for boot.
  f = fakeSandbox({ delay: 5000 });
  cm = await createCodeMode({ variant: "hybrid", runtime: rt, view, launchSandbox: f.launch });
  const ac2 = new AbortController();
  const t1 = Date.now();
  const p2 = cm.execute("async () => 1", { signal: ac2.signal });
  setTimeout(() => ac2.abort(), 50);
  res = await p2;
  ok(res.isError && /cancelled/.test(text(res)) && Date.now() - t1 < 2000, "cancel during the boot wait returns at once");
  await cm.close();
  await sleep(10);
}

section("sidecar without dependencies");
{
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-cm-empty-"));
  const t0 = Date.now();
  let err = null;
  try {
    await startSidecar({ variant: "t", workerDir: empty });
  } catch (e) {
    err = e;
  }
  ok(err && /not installed/.test(err.message) && Date.now() - t0 < 1000, "missing worker dependencies fail fast, no download");
  fs.rmSync(empty, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
section("codemode server");
{
  const rt = fakeRuntime((name, args) =>
    name === "computer" ? { content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] } : tx("x")
  );
  const view = buildToolView({ runtime: rt, definitions, env: {} });
  const executed = [];
  const codeMode = {
    description: "EXEC DESCRIPTION",
    execute: async (code, opts) => {
      executed.push({ code, signal: opts.signal });
      return tx(`ran ${code}`);
    },
  };
  const server = buildCodemodeServer({ runtime: rt, view, codeMode, env: {} });
  const client = await connect(server);
  ok(client.getServerVersion().name === "familiar-codemode" && client.getServerVersion().version === "1.0.0", "name and version");
  ok(/logins and cookies are live/.test(client.getInstructions() || ""), "server instructions sent");
  const { tools } = await client.listTools();
  ok(tools.map((t) => t.name).sort().join() === "execute_code,screenshot,zoom", "exactly three tools");
  ok(tools.find((t) => t.name === "execute_code").description === "EXEC DESCRIPTION", "execute_code description from the core");
  ok(tools.find((t) => t.name === "zoom").inputSchema.required.includes("region"), "zoom requires region");

  let r = await client.callTool({ name: "execute_code", arguments: { code: "async () => 2" } });
  ok(text(r) === "ran async () => 2" && executed[0].signal instanceof AbortSignal, "execute_code delegates with the request's abort signal");

  r = await client.callTool({ name: "screenshot", arguments: { tabId: "42" } });
  const shot = rt.calls.at(-1);
  ok(shot.name === "computer" && shot.args.action === "screenshot" && shot.args.tabId === 42, "screenshot -> computer, tabId string repaired to a number");
  ok(r.content[0].type === "image", "image block passed through unchanged");

  r = await client.callTool({ name: "zoom", arguments: { tabId: 3, region: "[0,0,10,10]" } });
  const z1 = rt.calls.at(-1);
  ok(z1.args.action === "zoom" && Array.isArray(z1.args.region) && z1.args.region[2] === 10, "zoom -> computer with region parsed from a string");
  ok(z1.signal instanceof AbortSignal, "zoom passes the abort signal");

  r = await client.callTool({ name: "zoom", arguments: { tabId: 3, region: [1, 2, 3] } });
  ok(r.isError, "region must have 4 numbers");
  await client.close();

  // Client cancel reaches the runtime call.
  let seen = null;
  const rtSlow = fakeRuntime(
    (_n, _a, opts) =>
      new Promise((resolve) => {
        seen = opts.signal;
        opts.signal.addEventListener("abort", () => resolve(tx("Error: cancelled by the client")), { once: true });
      })
  );
  const server2 = buildCodemodeServer({ runtime: rtSlow, view, codeMode, env: {} });
  const client2 = await connect(server2);
  const ac = new AbortController();
  const pending = client2.callTool({ name: "screenshot", arguments: { tabId: 1 } }, undefined, { signal: ac.signal }).catch((e) => e);
  await sleep(50);
  ac.abort();
  await pending;
  await sleep(50);
  ok(seen && seen.aborted, "client cancel aborts the runtime call's signal");
  await client2.close();

  // Filtering: hiding computer hides screenshot and zoom; FAMILIAR_HIDE_TOOLS hides own tools.
  const envA = { FAMILIAR_HIDE_TOOLS: "computer" };
  const s3 = buildCodemodeServer({ runtime: rt, view: buildToolView({ runtime: rt, definitions, env: envA }), codeMode, env: envA });
  const c3 = await connect(s3);
  ok((await c3.listTools()).tools.map((t) => t.name).join() === "execute_code", "no computer: only execute_code");
  await c3.close();
  const envB = { FAMILIAR_HIDE_TOOLS: "zoom" };
  const s4 = buildCodemodeServer({ runtime: rt, view: buildToolView({ runtime: rt, definitions, env: envB }), codeMode, env: envB });
  const c4 = await connect(s4);
  ok((await c4.listTools()).tools.map((t) => t.name).sort().join() === "execute_code,screenshot", "FAMILIAR_HIDE_TOOLS=zoom hides zoom");
  await c4.close();
}

// ---------------------------------------------------------------------------
section("hybrid server");
{
  const rt = fakeRuntime((name, args) => {
    if (name === "recording_ack") throw new Error("extension unreachable");
    if (name === "computer") return { content: [{ type: "text", text: "shot" }, { type: "image", data: "AAAA", mimeType: "image/png" }] };
    return tx(`${name} ${JSON.stringify(args)}`);
  });
  const env = { FAMILIAR_HIDE_TOOLS: "gif_creator" };
  const view = buildToolView({ runtime: rt, definitions, env });
  const executed = [];
  const codeMode = {
    description: "EXEC",
    execute: async (code, opts) => {
      executed.push({ code, signal: opts.signal });
      return tx("ran");
    },
  };
  const server = buildHybridServer({ runtime: rt, view, codeMode, env });
  const notes = [];
  const client = await connect(server);
  client.fallbackNotificationHandler = async (n) => {
    notes.push(n);
  };
  ok(client.getServerVersion().name === "familiar-hybrid", "name");
  ok(client.getServerCapabilities().experimental && "claude/channel" in client.getServerCapabilities().experimental, "declares the claude/channel capability");
  ok(/recording_ack/.test(client.getInstructions() || "") && /logins and cookies/.test(client.getInstructions() || ""), "instructions include the recording channel part");

  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  const expected = view.listed.map((t) => t.name);
  ok(names.slice(0, expected.length).join() === expected.join(), "browser tools first, in order");
  ok(names.slice(-2).join() === "execute_code,recording_ack", "then execute_code and recording_ack");
  ok(!names.includes("gif_creator"), "FAMILIAR_HIDE_TOOLS respected in the list");
  const ex = tools.find((t) => t.name === "execute_code").inputSchema;
  ok(ex.required.join() === "code" && ex.additionalProperties === false, "execute_code schema");
  const ack = tools.find((t) => t.name === "recording_ack").inputSchema;
  ok(ack.required.join() === "recording_id" && ack.additionalProperties === false, "recording_ack schema");

  let r = await client.callTool({ name: "read_console_messages", arguments: { tabId: "9", onlyErrors: "false" } });
  const call = rt.calls.at(-1);
  ok(call.name === "read_console_messages" && call.args.tabId === 9 && call.args.onlyErrors === false, "direct call coerced by schema");
  ok(call.signal instanceof AbortSignal, "direct call carries the abort signal");

  r = await client.callTool({ name: "computer", arguments: { action: "screenshot", tabId: 1 } });
  ok(r.content.length === 2 && r.content[1].type === "image", "direct call result unchanged, images included");

  // Only listed tools go to the bridge: a raw tools/call for a name the list
  // does not have (a host-only request that lists every session, an internal
  // extension tool, a made-up name) is refused here.
  for (const unlisted of ["clients_list", "made_up_tool", "reload_extension"]) {
    const before = rt.calls.length;
    r = await client.callTool({ name: unlisted, arguments: {} });
    ok(r.isError && /not available/.test(text(r)) && rt.calls.length === before, `${unlisted}: not listed, so refused without reaching the bridge`);
  }

  const n = rt.calls.length;
  r = await client.callTool({ name: "gif_creator", arguments: {} });
  ok(r.isError && /not available/.test(text(r)) && rt.calls.length === n, "hidden tool refused without reaching the runtime");

  r = await client.callTool({ name: "execute_code", arguments: {} });
  ok(executed.at(-1).code === "" && executed.at(-1).signal instanceof AbortSignal, "execute_code defaults code to empty and passes the signal");

  r = await client.callTool({ name: "recording_ack", arguments: { recording_id: "rec-7" } });
  ok(!r.isError && /rec-7/.test(text(r)), "recording_ack answers success even when the extension fails");
  ok(rt.calls.at(-1).name === "recording_ack" && rt.calls.at(-1).args.recording_id === "rec-7", "recording_ack forwarded with the id");

  rt.fireRecording({ recording_id: "rec-8", path: "/tmp/rec-8", schema: "v0", transcript_status: "ok", summary: "Recorded something" });
  await sleep(50);
  const ch = notes.find((x) => x.method === CHANNEL_METHOD);
  ok(ch && ch.params.content === "Recorded something" && ch.params.meta.recording_id === "rec-8" && ch.params.meta.event === "recording_complete", "recording event becomes one channel notification");
  ok(notes.filter((x) => x.method === CHANNEL_METHOD).length === 1, "exactly one");
  await client.close();
  rt.fireRecording({ recording_id: "late" }); // not connected: must not throw
  await sleep(20);
  ok(true, "event after close is ignored");

  const env2 = { FAMILIAR_HIDE_TOOLS: "execute_code,recording_ack" };
  const s2 = buildHybridServer({ runtime: rt, view: buildToolView({ runtime: rt, definitions, env: env2 }), codeMode, env: env2 });
  const c2 = await connect(s2);
  const names2 = (await c2.listTools()).tools.map((t) => t.name);
  ok(!names2.includes("execute_code") && !names2.includes("recording_ack"), "own tools can be hidden");
  const m = rt.calls.length;
  r = await c2.callTool({ name: "execute_code", arguments: { code: "1" } });
  ok(r.isError && rt.calls.length === m, "hidden execute_code is refused, not forwarded");
  await c2.close();
}

done();
setTimeout(() => process.exit(process.exitCode || 0), 50).unref();
