#!/usr/bin/env node
// Manual smoke test for server-codemode.js (not part of test/run-all.mjs).
//
//   node host/codemode/test-codemode.js
//
// Starts the server over stdio and checks: the tool list is exactly
// execute_code, screenshot and zoom; a constant program returns 42 (no browser
// needed, the sandbox must be installed); with a browser connected, a program
// reads the session's tabs and screenshot returns an image of the first one.
// Live browser steps print their errors without failing the run.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const textOf = (r) => (r.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
let failed = false;
const check = (cond, what) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${what}`);
  if (!cond) failed = true;
};

const client = new Client({ name: "codemode-smoke", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({ command: process.execPath, args: [path.join(here, "server-codemode.js")], stderr: "inherit" })
);

const names = (await client.listTools()).tools.map((t) => t.name).sort();
check(names.join(",") === "execute_code,screenshot,zoom", `tools: ${names.join(", ")}`);

const constant = await client.callTool({ name: "execute_code", arguments: { code: "async () => 42" } });
console.log(textOf(constant));
check(!constant.isError && /\b42\b/.test(textOf(constant)), "execute_code returns 42");

const live = await client.callTool({
  name: "execute_code",
  arguments: {
    code: `async () => {
      const context = await chrome.tabs_context_mcp({ createIfEmpty: true });
      if (typeof context === "string") return { failure: context };
      return { group: context.tabGroupId, tabIds: (context.availableTabs || []).map((entry) => entry.tabId) };
    }`,
  },
});
console.log(textOf(live));
let tabId = null;
if (live.isError || /"failure"/.test(textOf(live))) {
  console.log("note: live browser step failed (is a browser with the extension running?)");
} else {
  const first = /"tabIds": \[\s*(\d+)/.exec(textOf(live));
  tabId = first ? Number(first[1]) : null;
  check(/"tabIds"/.test(textOf(live)) && /"group"/.test(textOf(live)), "tab context fields came back");
}

if (tabId !== null) {
  const shot = await client.callTool({ name: "screenshot", arguments: { tabId } });
  check((shot.content || []).some((b) => b.type === "image"), "screenshot returned an image block");
}

await client.close();
console.log(failed ? "\nsmoke test FAILED" : "\nsmoke test passed");
process.exit(failed ? 1 : 0);
