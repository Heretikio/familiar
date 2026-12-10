#!/usr/bin/env node
// Code mode MCP server: three tools only.
//
//   execute_code  run a JavaScript program; every browser tool is chrome.<name>(...)
//   screenshot    look at a tab (images cannot be seen from inside the sandbox)
//   zoom          close-up of a rectangle of a tab
//
// Register with:
//   claude mcp add familiar-codemode -- node <abs path>/host/codemode/server-codemode.js

import "../legacy-env.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  BROWSER_GUIDANCE,
  createCodeMode,
  registerShutdownHooks,
  isMain,
  loadHost,
  log,
  ownToolVisible,
} from "./common.js";

export const SERVER_NAME = "familiar-codemode";
const VARIANT = "codemode";

export const OWN_SHAPES = {
  execute_code: {
    code: z.string().describe("Source of one async arrow function, run in the sandbox. Its return value is the result."),
  },
  screenshot: {
    tabId: z
      .number()
      .describe(
        "Tab to capture. It must be in this session's tab group; get one inside execute_code with chrome.tabs_context_mcp({ createIfEmpty: true })."
      ),
  },
  zoom: {
    tabId: z.number().describe("Tab to capture, from this session's tab group."),
    region: z
      .array(z.number())
      .length(4)
      .describe("Rectangle [x0, y0, x1, y1] in viewport pixels, measured from the top left corner."),
  },
};

const DESCRIPTIONS = {
  screenshot:
    "Take a screenshot of a tab and show it to you. This is how to look at the page: images are not visible inside execute_code.",
  zoom: "Capture one rectangle of a tab at full detail, for reading small text or making out icons.",
};

/**
 * Build the McpServer. deps:
 *   runtime   { callTool(name, args, { signal }), normalizeArgs?, coerceBySchema? }
 *   view      from buildToolView
 *   codeMode  from createCodeMode
 *   env       for FAMILIAR_HIDE_TOOLS
 */
export function buildCodemodeServer({ runtime, view, codeMode, env = process.env }) {
  const server = new McpServer({ name: SERVER_NAME, version: "1.0.0" }, { instructions: BROWSER_GUIDANCE });

  // Repair string-typed arguments before the SDK validates them, as the
  // default MCP server does (numbers and booleans sent as strings).
  const original = server.server.setRequestHandler.bind(server.server);
  server.server.setRequestHandler = (schema, handler) =>
    original(schema, (req, extra) => {
      const params = req && req.params;
      if (params && params.arguments && typeof params.arguments === "object") {
        let args = params.arguments;
        if (typeof runtime.normalizeArgs === "function") args = runtime.normalizeArgs(args);
        const shape = OWN_SHAPES[params.name];
        if (shape && typeof runtime.coerceBySchema === "function") args = runtime.coerceBySchema(shape, args);
        params.arguments = args;
      }
      return handler(req, extra);
    });

  if (ownToolVisible("execute_code", env)) {
    server.tool("execute_code", codeMode.description, OWN_SHAPES.execute_code, async ({ code }, extra) =>
      codeMode.execute(code, { signal: extra && extra.signal })
    );
  }

  // screenshot and zoom are views onto the computer tool; they disappear with it.
  const computerOk = view.allowed.has("computer");
  if (computerOk && ownToolVisible("screenshot", env)) {
    server.tool("screenshot", DESCRIPTIONS.screenshot, OWN_SHAPES.screenshot, async ({ tabId }, extra) =>
      runtime.callTool("computer", { action: "screenshot", tabId }, { signal: extra && extra.signal })
    );
  }
  if (computerOk && ownToolVisible("zoom", env)) {
    server.tool("zoom", DESCRIPTIONS.zoom, OWN_SHAPES.zoom, async ({ tabId, region }, extra) =>
      runtime.callTool("computer", { action: "zoom", tabId, region }, { signal: extra && extra.signal })
    );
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
  const server = buildCodemodeServer({ runtime, view, codeMode });
  await server.connect(new StdioServerTransport());
  log(VARIANT, "MCP server connected on stdio");
}

if (isMain(import.meta.url)) {
  main().catch((e) => {
    log(VARIANT, `fatal: ${(e && e.stack) || e}`);
    process.exit(1);
  });
}
