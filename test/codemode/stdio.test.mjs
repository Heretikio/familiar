// Code mode servers as real processes: stdio MCP on one side, a fake browser
// bridge (the pipe protocol of a native host) on the other. Checks startup
// speed, the tool lists, direct calls, client cancel reaching the bridge, the
// recording channel, execute_code end to end (when the worker dependencies
// are installed) and that shutdown leaves no sandbox processes behind.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";
import { Client } from "../../host/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StdioClientTransport } from "../../host/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CODEMODE = path.join(ROOT, "host", "codemode");
const HAVE_WORKER = fs.existsSync(path.join(CODEMODE, "worker", "node_modules", "wrangler", "bin", "wrangler.js"));

if (process.platform === "win32") {
  console.log("SKIP: POSIX-only process checks");
  process.exit(0);
}

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-cm-"));
process.on("exit", () => {
  try {
    fs.rmSync(SCRATCH, { recursive: true, force: true });
  } catch {}
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (r) => (r && r.content && r.content[0] && r.content[0].text) || "";

async function until(cond, ms = 5000, step = 25) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(step);
  }
  return !!cond();
}

/** A fake native host: owns the pipe, acks clients, answers tool requests. */
function fakeBridge(sock, answer) {
  const seen = { hellos: [], requests: [], cancels: [], sockets: new Set() };
  const server = net.createServer((s) => {
    seen.sockets.add(s);
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.type === "client_hello") {
          seen.hellos.push(msg);
          s.write(JSON.stringify({ type: "client_ack", clientId: seen.hellos.length }) + "\n");
        } else if (msg.type === "tool_request") {
          seen.requests.push(msg);
          const reply = answer(msg);
          if (reply !== undefined) s.write(JSON.stringify({ type: "tool_response", id: msg.id, result: reply }) + "\n");
        } else if (msg.type === "tool_cancel") {
          seen.cancels.push(msg);
        }
      }
    });
    s.on("error", () => {});
    s.on("close", () => seen.sockets.delete(s));
  });
  server.listen(sock);
  return {
    seen,
    broadcast(msg) {
      for (const s of seen.sockets) s.write(JSON.stringify(msg) + "\n");
    },
    close: () => new Promise((r) => server.close(() => r())),
  };
}

function answer(msg) {
  if (msg.tool === "tabs_context_mcp") {
    return { content: [{ type: "text", text: '{"availableTabs":[{"tabId":5}],"tabGroupId":77}\n\nTabs in this session.' }] };
  }
  if (msg.tool === "computer" && msg.args && msg.args.action === "wait") return undefined; // never answers
  if (msg.tool === "recording_ack") return { content: [{ type: "text", text: "ack" }] };
  return { content: [{ type: "text", text: `${msg.tool} ok` }] };
}

function sandboxProcesses(variant, serverPid) {
  const out = spawnSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8" }).stdout || "";
  const tag = `familiar-codemode-${variant}-${serverPid}`;
  return out.split("\n").filter((l) => l.includes(tag));
}

async function startServer(variant, sock, extraEnv = {}) {
  let stderr = "";
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(CODEMODE, `server-${variant}.js`)],
    env: {
      ...process.env,
      FAMILIAR_PIPE: sock,
      FAMILIAR_CONFIG_DIR: path.join(SCRATCH, "cfg"),
      HOME: SCRATCH,
      FAMILIAR_SESSION: `cm-test-${variant}`,
      ...extraEnv,
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", (d) => (stderr += d.toString("utf8")));
  const client = new Client({ name: "stdio-test", version: "1" });
  const t0 = Date.now();
  await client.connect(transport);
  return { client, transport, startedMs: Date.now() - t0, stderr: () => stderr };
}

// ---------------------------------------------------------------------------
section("hybrid server");
{
  const sock = path.join(SCRATCH, "h.sock");
  const bridge = fakeBridge(sock, answer);
  const s = await startServer("hybrid", sock, { FAMILIAR_HIDE_TOOLS: "gif_creator" });
  const pid = s.transport.pid;
  const t0 = Date.now();
  const { tools } = await s.client.listTools();
  ok(s.startedMs + (Date.now() - t0) < 3000, `initialize + tools/list answered quickly (${s.startedMs + (Date.now() - t0)} ms)`);
  const names = tools.map((t) => t.name);
  ok(names.includes("tabs_context_mcp") && names.includes("execute_code") && names.at(-1) === "recording_ack", "hybrid lists browser tools, execute_code, recording_ack");
  ok(!names.includes("gif_creator"), "FAMILIAR_HIDE_TOOLS applied");

  ok(await until(() => bridge.seen.hellos.length > 0), "joined the bridge");
  ok(bridge.seen.hellos[0].session === "cm-test-hybrid", "client_hello carries FAMILIAR_SESSION");

  const notes = [];
  s.client.fallbackNotificationHandler = async (n) => notes.push(n);

  let r = await s.client.callTool({ name: "tabs_context_mcp", arguments: { createIfEmpty: "true" } });
  ok(/availableTabs/.test(text(r)), "direct call answered by the bridge");
  ok(bridge.seen.requests.at(-1).args.createIfEmpty === true, "direct call arguments repaired by schema");

  // Client cancel reaches the bridge as tool_cancel.
  const ac = new AbortController();
  const p = s.client
    .callTool({ name: "computer", arguments: { action: "wait", duration: 30, tabId: 5 } }, undefined, { signal: ac.signal })
    .catch((e) => e);
  ok(await until(() => bridge.seen.requests.some((m) => m.tool === "computer")), "slow call reached the bridge");
  const waitId = bridge.seen.requests.find((m) => m.tool === "computer").id;
  ac.abort();
  await p;
  ok(await until(() => bridge.seen.cancels.some((c) => c.id === waitId)), "client cancel sent tool_cancel for that call");

  bridge.broadcast({ type: "recording_complete", recording_id: "rec-1", path: "/tmp/rec-1", schema: "v0", transcript_status: "ok", summary: "A recording" });
  ok(await until(() => notes.some((n) => n.method === "notifications/claude/channel")), "recording_complete became a channel notification");
  const note = notes.find((n) => n.method === "notifications/claude/channel");
  ok(note && note.params.meta.recording_id === "rec-1" && note.params.content === "A recording", "notification carries the event");

  r = await s.client.callTool({ name: "recording_ack", arguments: { recording_id: "rec-1" } });
  ok(!r.isError && /rec-1/.test(text(r)), "recording_ack answers success");
  ok(bridge.seen.requests.some((m) => m.tool === "recording_ack" && m.args.recording_id === "rec-1"), "recording_ack reached the extension side");

  if (HAVE_WORKER) {
    r = await s.client.callTool({
      name: "execute_code",
      arguments: { code: "async () => { const c = await chrome.tabs_context_mcp({}); return { n: c.availableTabs.length, g: c.tabGroupId }; }" },
    });
    ok(!r.isError && /"n": 1/.test(text(r)) && /"g": 77/.test(text(r)), "execute_code reaches the bridge through the sandbox");
    ok(sandboxProcesses("hybrid", pid).length > 0, "sandbox processes running while the server is up");
  } else {
    console.log("  SKIP execute_code end to end (worker dependencies not installed)");
  }

  const exited = new Promise((res) => s.transport._process?.once("exit", (code) => res(code)));
  process.kill(pid, "SIGTERM");
  const code = await Promise.race([exited, sleep(8000).then(() => "timeout")]);
  ok(code === 0, `SIGTERM: server exits 0 (got ${code})`);
  ok(await until(() => sandboxProcesses("hybrid", pid).length === 0, 5000), "SIGTERM: no wrangler or workerd left");
  try {
    await s.client.close();
  } catch {}
  await bridge.close();
}

// ---------------------------------------------------------------------------
section("codemode server");
{
  const sock = path.join(SCRATCH, "c.sock");
  const bridge = fakeBridge(sock, answer);
  const s = await startServer("codemode", sock);
  const pid = s.transport.pid;
  const { tools } = await s.client.listTools();
  ok(tools.map((t) => t.name).sort().join() === "execute_code,screenshot,zoom", "exactly three tools");

  let r = await s.client.callTool({ name: "screenshot", arguments: { tabId: 5 } });
  const req = bridge.seen.requests.at(-1);
  ok(req.tool === "computer" && req.args.action === "screenshot" && req.args.tabId === 5, "screenshot goes to computer");

  if (HAVE_WORKER) {
    r = await s.client.callTool({ name: "execute_code", arguments: { code: "async () => 42" } });
    ok(!r.isError && /Returned:\n42/.test(text(r)), "execute_code returns 42");
  }

  const exited = new Promise((res) => s.transport._process?.once("exit", (code) => res(code)));
  await s.client.close(); // closes stdin
  const code = await Promise.race([exited, sleep(8000).then(() => "timeout")]);
  ok(code === 0 || code === null, `stdin closed: server exits (got ${code})`);
  ok(await until(() => sandboxProcesses("codemode", pid).length === 0, 5000), "stdin closed: no wrangler or workerd left");
  ok(!/Parent process is gone/.test(s.stderr()), "parent watch did not fire");
  await bridge.close();
}

done();
setTimeout(() => process.exit(process.exitCode || 0), 50).unref();
