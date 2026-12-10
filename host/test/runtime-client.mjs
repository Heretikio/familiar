#!/usr/bin/env node
// Helper for host/test/ownership.test.mjs (not a test itself): a minimal MCP
// server stand-in. It loads the real host/tool-runtime.js, calls init() and
// stays alive. Each line "call <tool>" on stdin runs callTool(<tool>, {}) and
// prints {"tool","text"} as one JSON line on stdout. Closing stdin ends it.

import readline from "node:readline";

const rt = await import("../tool-runtime.js");
await rt.init();
const keepAlive = setInterval(() => {}, 60000);

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const [cmd, tool] = line.trim().split(/\s+/);
  if (cmd !== "call" || !tool) return;
  const r = await rt.callTool(tool, {});
  const text = (r && r.content && r.content[0] && r.content[0].text) || "";
  process.stdout.write(JSON.stringify({ tool, text }) + "\n");
});
rl.on("close", () => {
  clearInterval(keepAlive);
  rt.shutdown();
  process.exit(0);
});
