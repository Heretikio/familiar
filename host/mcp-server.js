#!/usr/bin/env node

// MCP server for the Familiar extension, started by an MCP client
// (Claude Code or any other) over stdio.
//
// This process only speaks MCP on stdio and forwards tool calls to the browser
// bridge through host/tool-runtime.js. The native host that the browser starts
// serves the bridge, so any number of these servers (one per client session)
// can run side by side.

import "./legacy-env.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { TOOLS } from "./tool-definitions.js";
import { init, callTool, shutdown, normalizeArgs, coerceBySchema, filterTools, sessionInfo } from "./tool-runtime.js";
import { watchParent } from "./parent-watch.js";

function exitNow() {
  try {
    shutdown();
  } catch {}
  process.exit(0);
}

process.on("SIGTERM", exitNow);
process.on("SIGINT", exitNow);
process.on("SIGHUP", exitNow);
process.stdin.on("end", exitNow);
process.stdin.resume();

// Leave when the client that started us is gone, even if stdin never closes.
watchParent(exitNow);

await init();
if (sessionInfo().bypass) {
  process.stderr.write("[familiar] DANGEROUS BYPASS MODE: this session may act on every tab, with no permission prompts and no safety gates.\n");
}

// The server name is what MCP clients already have in their configs.
const mcp = new McpServer({ name: "familiar", version: "1.0.0" });

// Models often send tab ids, coordinates, booleans and numbers as strings.
// Fix the arguments of each tools/call in place as the message arrives: the
// SDK runs a handler already set on the transport before it parses and
// validates the message, so the schemas only ever see the repaired values.
// Arguments a tool lists in forwardUnlisted are not in its schema, so the
// SDK's validation would drop them; they are kept here by request id and
// handed to the tool with the validated ones.
const unlistedByRequest = new Map();

function repairToolCall(message) {
  if (!message || message.method !== "tools/call" || !message.params) return;
  const args = message.params.arguments;
  if (!args || typeof args !== "object") return;
  normalizeArgs(args);
  // "true" / "25" for boolean and number parameters of any tool.
  const def = TOOLS.find((t) => t.name === message.params.name);
  if (def) coerceBySchema(def.paramShape, args);
  if (def && Array.isArray(def.forwardUnlisted) && message.id !== undefined) {
    const kept = {};
    for (const key of def.forwardUnlisted) if (Object.hasOwn(args, key) && args[key] !== undefined) kept[key] = args[key];
    if (Object.keys(kept).length) unlistedByRequest.set(String(message.id), kept);
  }
}

function withUnlisted(args, extra) {
  const id = extra && extra.requestId !== undefined ? String(extra.requestId) : null;
  if (id === null || !unlistedByRequest.has(id)) return args;
  const kept = unlistedByRequest.get(id);
  unlistedByRequest.delete(id);
  return { ...kept, ...args };
}

// FAMILIAR_TOOLS / FAMILIAR_HIDE_TOOLS trim the list a small model has to read.
const listed = filterTools(TOOLS);
for (const name of String(process.env.FAMILIAR_TOOLS || "").split(",").map((x) => x.trim()).filter(Boolean)) {
  if (!TOOLS.some((t) => t.name === name)) process.stderr.write(`FAMILIAR_TOOLS names an unknown tool: ${name}\n`);
}

for (const t of listed) {
  mcp.tool(
    t.name,
    t.description,
    t.paramShape,
    // extra.signal aborts when the client cancels the call; the runtime then
    // tells the browser (tool_cancel) instead of letting the call run on.
    async (args, extra) => callTool(t.name, withUnlisted(args, extra), { signal: extra && extra.signal })
  );
}

const stdio = new StdioServerTransport();
stdio.onmessage = repairToolCall;
await mcp.connect(stdio);
