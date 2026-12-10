#!/usr/bin/env node
// Hybrid MCP server: every browser tool directly, plus execute_code, plus the
// recording channel (recording_complete events become Claude Code channel
// notifications; recording_ack confirms them).
//
// Register with:
//   claude mcp add familiar-hybrid -- node <abs path>/host/codemode/server-hybrid.js
// The recording channel needs Claude Code started with
//   --dangerously-load-development-channels server:familiar-hybrid

import "../legacy-env.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import {
  RECORDING_GUIDANCE,
  BROWSER_GUIDANCE,
  createCodeMode,
  errorResult,
  registerShutdownHooks,
  isMain,
  loadHost,
  log,
  ownToolVisible,
} from "./common.js";

export const SERVER_NAME = "familiar-hybrid";
export const CHANNEL_METHOD = "notifications/claude/channel";
const VARIANT = "hybrid";

const EXECUTE_SCHEMA = {
  type: "object",
  properties: {
    code: {
      type: "string",
      description: "Source of one async arrow function, run in the sandbox. Its return value is the result.",
    },
  },
  required: ["code"],
  additionalProperties: false,
};

const ACK_TOOL = {
  name: "recording_ack",
  description:
    "Confirm that a recording_complete channel event was received. Call it straight away with the recording_id from that event.",
  inputSchema: {
    type: "object",
    properties: { recording_id: { type: "string", description: "recording_id attribute of the event." } },
    required: ["recording_id"],
    additionalProperties: false,
  },
};

/** The channel notification for one recording_complete event. */
export function channelParams(event) {
  const ev = event && typeof event === "object" ? event : {};
  const str = (v, fallback = "") => (typeof v === "string" && v ? v : fallback);
  const where = str(ev.path);
  const content =
    typeof ev.summary === "string" && ev.summary.trim()
      ? ev.summary
      : `A browser recording is ready${where ? ` at ${where}` : ""}.`;
  return {
    content,
    meta: {
      event: "recording_complete",
      recording_id: str(ev.recording_id),
      path: where,
      schema: str(ev.schema, "v0"),
      transcript_status: str(ev.transcript_status, "ok"),
    },
  };
}

/**
 * Build the low-level Server. deps:
 *   runtime   { callTool(name, args, { signal }), onRecordingNotice?(cb) }
 *   view      from buildToolView
 *   codeMode  from createCodeMode
 *   env       for FAMILIAR_HIDE_TOOLS
 */
export function buildHybridServer({ runtime, view, codeMode, env = process.env }) {
  const server = new Server(
    { name: SERVER_NAME, version: "1.0.0" },
    {
      capabilities: { tools: {}, experimental: { "claude/channel": {} } },
      instructions: `${BROWSER_GUIDANCE}\n\n${RECORDING_GUIDANCE}`,
    }
  );

  const showExecute = ownToolVisible("execute_code", env);
  const showAck = ownToolVisible("recording_ack", env);

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = view.listed.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    if (showExecute) tools.push({ name: "execute_code", description: codeMode.description, inputSchema: EXECUTE_SCHEMA });
    if (showAck) tools.push(ACK_TOOL);
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const { name } = params;
    const args = params.arguments ?? {};
    const signal = extra && extra.signal;

    if (name === "recording_ack" && showAck) {
      const id = typeof args.recording_id === "string" ? args.recording_id : "";
      try {
        await runtime.callTool("recording_ack", { recording_id: id }, { signal });
      } catch {}
      return { content: [{ type: "text", text: `Recording ${id || "(no id)"} acknowledged.` }] };
    }
    if (name === "execute_code" && showExecute) {
      return codeMode.execute(typeof args.code === "string" ? args.code : "", { signal });
    }
    // Only the browser tools this session lists. Any other name (a tool
    // filtered out, a host-only request such as clients_list, an internal
    // extension tool) is refused here, the same allowlist execute_code's
    // callback uses, so it never reaches the bridge.
    if (!view.allowed.has(name) || name === "recording_ack" || name === "execute_code") {
      return errorResult(`Tool ${name} is not available in this session (FAMILIAR_TOOLS / FAMILIAR_HIDE_TOOLS).`);
    }
    return runtime.callTool(name, view.prepareArgs(name, args), { signal });
  });

  if (typeof runtime.onRecordingNotice === "function") {
    runtime.onRecordingNotice((event) => {
      Promise.resolve()
        .then(() => server.notification({ method: CHANNEL_METHOD, params: channelParams(event) }))
        .catch(() => {});
    });
  }
  return server;
}

async function main() {
  const { runtime, parentWatch, view } = await loadHost(VARIANT);
  const codeMode = await createCodeMode({ variant: VARIANT, runtime, view });
  registerShutdownHooks({
    variant: VARIANT,
    codeMode,
    shutdownRuntime: () => runtime.shutdown(),
    watchParent: parentWatch.watchParent,
  });
  const server = buildHybridServer({ runtime, view, codeMode });
  await server.connect(new StdioServerTransport());
  log(VARIANT, "MCP server connected on stdio");
}

if (isMain(import.meta.url)) {
  main().catch((e) => {
    log(VARIANT, `fatal: ${(e && e.stack) || e}`);
    process.exit(1);
  });
}
