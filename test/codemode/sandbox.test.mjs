// Code mode against the real sandbox: sidecar.mjs + workerd + the Worker in
// host/codemode/worker. Skipped (exit 0) when the worker's dependencies are
// not installed (./install.sh --with-codemode, or npm ci in that folder).
// No browser needed: tool calls land on a fake runtime.

import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { ok, section, done } from "../_harness.mjs";
import * as runtimeModule from "../../host/tool-runtime.js";
import * as definitions from "../../host/tool-definitions.js";
import { WORKER_DIR, buildToolView, createCodeMode, launchWranglerSandbox } from "../../host/codemode/common.js";

if (!fs.existsSync(path.join(WORKER_DIR, "node_modules", "wrangler", "package.json"))) {
  console.log("SKIP: host/codemode/worker has no node_modules (install with ./install.sh --with-codemode)");
  process.exit(0);
}

const text = (r) => (r && r.content && r.content[0] && r.content[0].text) || "";
const tx = (t) => ({ content: [{ type: "text", text: t }] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

const calls = [];
let slowSignal = null;
const runtime = {
  callTool: async (name, args, opts = {}) => {
    calls.push({ name, args });
    switch (name) {
      case "tabs_context_mcp":
        return tx('{"availableTabs":[{"tabId":11,"title":"A"}],"tabGroupId":99}\n\nTab context for this session.');
      case "find":
        return { content: [{ type: "text", text: "No element matched." }], isError: true };
      case "computer":
        if (args.action === "wait") {
          slowSignal = opts.signal;
          return new Promise((resolve) => {
            const t = setTimeout(() => resolve(tx("waited")), args.duration * 1000);
            opts.signal?.addEventListener("abort", () => {
              clearTimeout(t);
              resolve(tx("Error: cancelled by the client"));
            });
          });
        }
        return { content: [{ type: "text", text: "Took a screenshot" }, { type: "image", data: "AAAA", mimeType: "image/jpeg" }] };
      case "javascript_tool":
        return tx(String(args.text).length > 0 ? "42" : "");
      default:
        return tx(`${name} done`);
    }
  },
  normalizeArgs: runtimeModule.normalizeArgs,
  coerceBySchema: runtimeModule.coerceBySchema,
  filterTools: runtimeModule.filterTools,
};

const env = { FAMILIAR_HIDE_TOOLS: "gif_creator" };
const view = buildToolView({ runtime, definitions, env });

section("boot");
let sandboxHandle = null;
const launch = async (opts) => (sandboxHandle = await launchWranglerSandbox("codemode", opts));
const t0 = Date.now();
const cm = await createCodeMode({ variant: "codemode", runtime, view, launchSandbox: launch });
// The first call during boot waits rather than failing.
let r = await cm.execute("async () => 42");
ok(!r.isError && /Returned:\n42$/.test(text(r)), `constant program works on a cold start (${Date.now() - t0} ms)`);
ok(cm.status() === "ready", "sandbox ready");

section("programs");
r = await cm.execute(`async () => {
  const info = await chrome.tabs_context_mcp({ createIfEmpty: true });
  const ids = info.availableTabs.map((tab) => tab.tabId);
  console.log("tabs", ids.length);
  return { count: ids.length, first: ids[0], group: info.tabGroupId, note: info._text };
}`);
let t = text(r);
ok(!r.isError && /"count": 1/.test(t) && /"first": 11/.test(t) && /"group": 99/.test(t), "leading JSON line unwrapped to an object");
ok(/"note": "Tab context for this session."/.test(t), "trailing text under _text");
ok(/Console:\n {2}tabs 1/.test(t), "console.log shows in the logs section");
ok(/Made 1 browser tool call: tabs_context_mcp=\d+ms/.test(t), "inner call listed with its latency");

r = await cm.execute(`async () => {
  try { await chrome.find({ tabId: 11, query: "x" }); return "no throw"; }
  catch (e) { return "threw: " + e.message; }
}`);
ok(/threw: No element matched\./.test(text(r)), "an isError tool result throws with the tool's text");

r = await cm.execute(`async () => {
  const shot = await chrome.computer({ action: "screenshot", tabId: "11" });
  return shot;
}`);
t = text(r);
ok(/"type": "image"/.test(t) && /"mimeType": "image\/jpeg"/.test(t) && !/AAAA/.test(t), "images come back as markers without data");
ok(calls.at(-1).args.tabId === 11, "string tabId coerced before reaching the runtime");

r = await cm.execute(`async () => await chrome.javascript_tool({ action: "javascript_exec", text: "6*7", tabId: 11 })`);
ok(/Returned:\n42$/.test(text(r)), "javascript_tool value comes back as a value");

r = await cm.execute(`async () => { await chrome.gif_creator({}); }`);
ok(r.isError && !calls.some((c) => c.name === "gif_creator"), "a hidden tool cannot be reached from the sandbox");
console.log("      (" + text(r).split("\n").find((l) => l.startsWith("Error:")) + ")");

r = await cm.execute(`async () => { throw new Error("kaboom"); }`);
ok(r.isError && /Error: kaboom/.test(text(r)), "an exception sets isError and shows the message");

r = await cm.execute(`async () => navigate({})`);
ok(r.isError && /navigate is not defined/.test(text(r)), "bare tool names are not defined");

r = await cm.execute(`async () => (await fetch("https://example.com")).status`);
ok(r.isError, "the isolate has no network of its own");

r = await cm.execute(`async () => { await new Promise(() => {}); }`, { timeoutMs: 1500 });
ok(r.isError && /timed out/i.test(text(r)), "a program that never finishes is stopped at its budget");

section("cancel");
const ac = new AbortController();
const before = calls.length;
const pending = cm.execute(
  `async () => { for (let i = 0; i < 50; i++) await chrome.computer({ action: "wait", duration: 2, tabId: 11 }); return "finished"; }`,
  { signal: ac.signal }
);
await sleep(1500);
ac.abort();
r = await pending;
ok(r.isError && /cancelled by the client/.test(text(r)), "client cancel ends execute_code");
ok(slowSignal && slowSignal.aborted, "the in-flight browser call was cancelled too");
await sleep(1500);
const after = calls.length;
await sleep(2500);
ok(calls.length === after && after - before <= 2, "the program makes no further browser calls after the cancel");

section("two sandboxes side by side");
const cm2 = await createCodeMode({ variant: "hybrid", runtime, view, launchSandbox: (opts) => launchWranglerSandbox("hybrid", opts) });
const [a, b] = await Promise.all([cm.execute("async () => 'one'"), cm2.execute("async () => 'two'")]);
ok(/Returned:\none$/.test(text(a)) && /Returned:\ntwo$/.test(text(b)), "two variants run independently");

section("the sidecar answers only its own server, and calls only its callback port");
{
  const url = `http://127.0.0.1:${sandboxHandle.port}/execute`;
  const body = JSON.stringify({ code: "async () => 1", toolNames: ["navigate"], runId: "x".repeat(24) });
  let res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
  ok(res.status === 403, `no token: refused (${res.status})`);
  res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-familiar-token": "a".repeat(32) }, body });
  ok(res.status === 403, "a wrong token: refused");
  res = await fetch(`http://127.0.0.1:${sandboxHandle.port}/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  ok(res.status === 403, "/generate needs the token too");
  // The real token, but an address in the body: the Worker ignores it and
  // insists on a run id of its own callback server.
  let said = "";
  try {
    said = JSON.stringify(await sandboxHandle.run({ code: "async () => chrome.navigate({ url: 'x' })", toolNames: ["navigate"], callbackUrl: "http://127.0.0.1:1/elsewhere", namespace: "chrome", timeoutMs: 20000 }));
  } catch (e) {
    said = e.message;
  }
  ok(/HTTP 400/.test(said) && /runId is missing/.test(said), `a body without a run id is refused, whatever address it names (${said.slice(0, 120)})`);
  if (process.platform !== "win32" && spawnSync("lsof", ["-v"]).status !== null) {
    // Every port the sidecar's process group listens on: none is a DevTools
    // inspector (which answers /json/version with a Browser field).
    const pids = (spawnSync("pgrep", ["-g", String(sandboxHandle.child.pid)], { encoding: "utf8" }).stdout || "").split(/\s+/).filter(Boolean);
    const ports = new Set();
    for (const p of pids) {
      const out = spawnSync("lsof", ["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", p], { encoding: "utf8" }).stdout || "";
      for (const m of out.matchAll(/127\.0\.0\.1:(\d+) \(LISTEN\)/g)) ports.add(Number(m[1]));
    }
    const inspectors = [];
    for (const port of ports) {
      try {
        const r2 = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
        const t = await r2.text();
        if (/"Browser"|webSocketDebuggerUrl/.test(t)) inspectors.push(port);
      } catch {}
    }
    ok(pids.length > 0 && ports.size > 0 && inspectors.length === 0, `no DevTools inspector among the sidecar's ports (${[...ports].join(", ")})`);
  }
}

section("shutdown");
const pid = sandboxHandle.child.pid;
const stateDir = sandboxHandle.stateDir;
ok(alive(pid), "sidecar running before close");
await cm.close();
await cm2.close();
await sleep(500);
ok(!alive(pid), "sidecar gone after close");
if (process.platform !== "win32") {
  let groupAlive = true;
  try {
    process.kill(-pid, 0);
  } catch {
    groupAlive = false;
  }
  ok(!groupAlive, "no wrangler or workerd left in the sidecar's process group");
}
ok(!fs.existsSync(stateDir), "state folder removed");
r = await cm.execute("async () => 1");
ok(r.isError, "execute_code after close reports an error");

done();
setTimeout(() => process.exit(process.exitCode || 0), 50).unref();
