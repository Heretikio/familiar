#!/usr/bin/env node
// host/mcp-server.js end to end over stdio: the SDK client starts the real
// server, lists its tools, and calls them through a real native host with a
// fake extension. Checks the tool list (and FAMILIAR_TOOLS / FAMILIAR_HIDE_TOOLS),
// argument repair before validation, the session on forwarded requests, a
// client cancel reaching the browser as tool_cancel, and the server leaving
// when its stdin closes.
//
// Run: node host/test/mcp-server.test.mjs

import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const { ok, section, finish, until, sleep, newPipe, newHome, fakeExtension, safeEnv, HOST_DIR } = await import("./sessions/_bridge.mjs");
const { TOOLS } = await import("../tool-definitions.js");

const SERVER = path.join(HOST_DIR, "mcp-server.js");

async function startServer(pipe, extra = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: safeEnv(pipe, newHome("srv"), extra),
    stderr: "pipe"
  });
  const client = new Client({ name: "familiar-server-test", version: "0.0.0" });
  await client.connect(transport);
  return { client, transport };
}

const pipe = newPipe();
const ext = fakeExtension(pipe);
// Answer every tool at once, except javascript_tool, which is left running
// so a client cancel can be observed.
ext.onMessage((m) => {
  if (m.type === "tool_request" && m.tool !== "javascript_tool") {
    ext.send({ id: m.id, type: "tool_response", result: { content: [{ type: "text", text: `ext:${m.tool}` }] } });
  }
});
await until(() => /listening on .* \(native host\)/.test(ext.stderr()));

section("the full tool list");
const { client, transport } = await startServer(pipe, { FAMILIAR_SESSION: "srv-session", FAMILIAR_SESSION_NAME: "tester" });
const tools = (await client.listTools()).tools;
ok(tools.length === TOOLS.length && tools.length >= 34, `${tools.length} tools listed`);
ok(JSON.stringify(tools.map((t) => t.name)) === JSON.stringify(TOOLS.map((t) => t.name)), "in TOOLS order");
ok(!JSON.stringify(tools).includes("\u2014"), "no em dash anywhere in the listed schemas");

section("calls reach the browser with the session, arguments repaired first");
{
  const r = await client.callTool({ name: "read_console_messages", arguments: { tabId: "7", onlyErrors: "true", limit: "5" } });
  ok(r.content[0].text === "ext:read_console_messages" && !r.isError, `answered (${r.content[0].text})`);
  const seen = ext.received.find((m) => m.tool === "read_console_messages");
  ok(!!seen && seen.args.tabId === 7 && seen.args.onlyErrors === true && seen.args.limit === 5, "string tabId, boolean and number were repaired");
  ok(!!seen && seen.session === "srv-session" && seen.sessionName === "tester", "the request carries FAMILIAR_SESSION and FAMILIAR_SESSION_NAME");
}

section("an argument a tool forwards outside its schema reaches the browser");
{
  await client.callTool({ name: "shortcuts_save", arguments: { command: "x1", description: "d", prompt: "p", schedule: { kind: "daily", time: "09:00" } } });
  const seen = ext.received.find((m) => m.tool === "shortcuts_save");
  ok(!!seen && seen.args.schedule && seen.args.schedule.kind === "daily", "schedule is passed on for the extension to refuse");
  const list = (await client.listTools()).tools.find((t) => t.name === "shortcuts_save");
  ok(list && !list.inputSchema.properties.schedule, "and is still not in the listed schema");
  await client.callTool({ name: "read_console_messages", arguments: { tabId: 7, schedule: 1 } });
  const other = ext.received.filter((m) => m.tool === "read_console_messages").pop();
  ok(!!other && !("schedule" in other.args), "other tools still drop unknown arguments");
}

section("a cancelled call is cancelled in the browser");
{
  const ac2 = new AbortController();
  const never = client
    .callTool({ name: "javascript_tool", arguments: { action: "javascript_exec", text: "1", tabId: 1 } }, undefined, { signal: ac2.signal })
    .catch(() => "aborted");
  const req = await until(() => ext.received.find((m) => m.tool === "javascript_tool"));
  ac2.abort();
  ok((await never) === "aborted", "the client sees its own cancel");
  const cancel = await until(() => ext.received.find((m) => m.type === "tool_cancel" && req && m.id === req.id));
  ok(!!cancel, `the browser got tool_cancel for ${req && req.id}`);
}

section("the server leaves when its stdin closes");
{
  const pid = transport.pid;
  await client.close();
  const gone = await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 5000);
  ok(!!gone, "the process exited");
}

section("FAMILIAR_TOOLS and FAMILIAR_HIDE_TOOLS through the real server");
{
  const s = await startServer(pipe, { FAMILIAR_TOOLS: "navigate,computer,debug,no_such_tool", FAMILIAR_HIDE_TOOLS: "debug" });
  const names = (await s.client.listTools()).tools.map((t) => t.name);
  ok(JSON.stringify(names) === '["navigate","computer"]', `only the kept tools, hidden ones removed (${names.join(",")})`);
  await s.client.close();
}

ext.kill();
finish();
