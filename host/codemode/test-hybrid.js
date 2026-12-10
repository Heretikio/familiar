#!/usr/bin/env node
// Manual smoke test for server-hybrid.js (not part of test/run-all.mjs).
//
//   node host/codemode/test-hybrid.js
//
// Checks that the list holds execute_code and tabs_context_mcp, that a direct
// tabs_context_mcp call returns text, that execute_code can return a small
// object, and (browser connected) that a program can read tab context fields.
// Without a browser the live calls print their errors but do not fail the run.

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

const client = new Client({ name: "hybrid-smoke", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({ command: process.execPath, args: [path.join(here, "server-hybrid.js")], stderr: "inherit" })
);

const names = (await client.listTools()).tools.map((t) => t.name);
console.log(`${names.length} tools`);
check(names.includes("execute_code") && names.includes("tabs_context_mcp"), "list has execute_code and tabs_context_mcp");

const direct = await client.callTool({ name: "tabs_context_mcp", arguments: {} });
console.log(textOf(direct).slice(0, 400));
check(typeof textOf(direct) === "string" && textOf(direct).length > 0, "direct tabs_context_mcp returned text");

const small = await client.callTool({ name: "execute_code", arguments: { code: "async () => ({ ok: true, n: 3 })" } });
console.log(textOf(small));
check(!small.isError && /"ok": true/.test(textOf(small)), "execute_code returned a small object");

const live = await client.callTool({
  name: "execute_code",
  arguments: { code: "async () => { const c = await chrome.tabs_context_mcp({}); if (typeof c === 'string') return { failure: c }; return { tabs: (c.availableTabs || []).length, group: c.tabGroupId }; }" },
});
console.log(textOf(live));
if (live.isError || /"failure"/.test(textOf(live))) console.log("note: live browser step failed (is a browser with the extension running?)");

await client.close();
console.log(failed ? "\nsmoke test FAILED" : "\nsmoke test passed");
process.exit(failed ? 1 : 0);
