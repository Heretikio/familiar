#!/usr/bin/env node
// The agent package's MCP schemas: the new tools are listed with the right
// parameters, read_page and get_page_text gained theirs, computer is left
// alone, and the batch timeout is registered. Imports tool-definitions.js
// only; no server or native host is started (review rule R5).

import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { TOOLS, toolsAsJsonSchemaList } from "../../tool-definitions.js";
import { timeouts, parseIfJson, fixBatchItem } from "../../tools/agent.js";

let failures = 0;
let passes = 0;
const ok = (cond, message) => {
  cond ? passes++ : failures++;
  console.log((cond ? "  PASS " : "  FAIL ") + message);
};

const tool = (name) => TOOLS.find((t) => t.name === name);
const parse = (name, args) => z.object(tool(name).paramShape).safeParse(args);
const listed = toolsAsJsonSchemaList();
const schema = (name) => listed.find((t) => t.name === name).inputSchema;

// browser_batch
ok(!!tool("browser_batch"), "browser_batch is listed");
const bb = schema("browser_batch");
ok(bb.required && bb.required.includes("actions") && bb.properties.actions.type === "array" && bb.properties.actions.minItems === 1, "actions: required array, at least one item");
ok(!(bb.properties.actions.items.required || []).includes("name") && bb.properties.actions.items.properties.name.type === "string" && bb.properties.actions.items.properties.input.type === "object", "item: {name?, input}: name is optional (a nameless item with an action is a computer action)");
ok(/single request/.test(tool("browser_batch").description) && /may not contain browser_batch/.test(tool("browser_batch").description) && /limit is 25 items/.test(tool("browser_batch").description), "description says one request, no nesting, and the limit");
ok(bb.properties.continueOnError && bb.properties.continueOnError.type === "boolean" && !(bb.required || []).includes("continueOnError"), "continueOnError: optional boolean");
ok(/continueOnError/.test(tool("browser_batch").description) && /status per step/.test(tool("browser_batch").description), "description names continueOnError and the status list");
ok(parse("browser_batch", { continueOnError: "true", actions: [{ name: "navigate", input: { url: "x", tabId: 1 } }] }).data.continueOnError === true, "continueOnError as a string is repaired");
const p = parse("browser_batch", { actions: [{ name: "navigate", input: { url: "x", tabId: 1 }, extra: 1 }] });
ok(p.success && p.data.actions[0].extra === 1, "extra item fields pass through (forgiving the model)");
ok(!parse("browser_batch", { actions: [] }).success, "an empty list is refused");

// What a small model really sends: nested arguments as JSON strings. The MCP
// server validates before the extension sees the call, so the schema itself
// has to repair these, without changing the JSON schema clients are shown.
const item = bb.properties.actions.items;
ok(
  JSON.stringify(Object.keys(item.properties)) === '["name","input"]' && item.additionalProperties === true && !("anyOf" in item.properties.input) && !("anyOf" in bb.properties.actions),
  "the published schema keeps its plain shape (no anyOf from the repairs)"
);
let q = parse("browser_batch", { actions: [{ name: "navigate", input: '{"url":"x","tabId":1}' }] });
ok(q.success && q.data.actions[0].input.url === "x" && q.data.actions[0].input.tabId === 1, "input given as a JSON string is parsed");
q = parse("browser_batch", { actions: '[{"name":"navigate","input":{"url":"x"}}]' });
ok(q.success && Array.isArray(q.data.actions) && q.data.actions[0].name === "navigate", "the whole list given as a JSON string is parsed");
q = parse("browser_batch", { actions: ['{"name":"find","input":{"query":"x"}}'] });
ok(q.success && q.data.actions[0].input.query === "x", "an item given as a JSON string is parsed");
q = parse("browser_batch", { actions: [{ tool: "navigate", url: "x", tabId: 1 }] });
ok(q.success && q.data.actions[0].name === "navigate" && q.data.actions[0].url === "x", '"tool" is accepted for "name", flat parameters pass through');
ok(!parse("browser_batch", { actions: [{ name: "navigate", input: "not json" }] }).success, "an input string that is not JSON is still refused");
ok(!parse("browser_batch", { actions: "[]" }).success, "an empty list as a string is still refused");
q = parse("browser_batch", { actions: [{ action: "left_click", coordinate: [1, 2], tabId: 1 }, { name: "computer", input: { action: "wait", duration: 0, tabId: 1 } }] });
ok(q.success && q.data.actions[0].action === "left_click", "an item without a name passes the schema (the extension takes it as a computer action, or fails that item alone)");
ok(parseIfJson(5) === 5 && parseIfJson("{bad") === "{bad" && fixBatchItem({ name: "a", tool: "b" }).name === "a", "repair helpers leave everything else alone");

// The same through the real MCP SDK objects, in memory: this is the code path
// of host/mcp-server.js (server.tool with the paramShape), with no process, no
// pipe and no browser.
{
  const def = tool("browser_batch");
  const server = new McpServer({ name: "familiar-schema-test", version: "0.0.0" });
  let received = null;
  server.tool(def.name, def.description, def.paramShape, async (args) => {
    received = args;
    return { content: [{ type: "text", text: "ok" }] };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "familiar-schema-test-client", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const shown = (await client.listTools()).tools.find((t) => t.name === "browser_batch").inputSchema;
  ok(
    shown.properties.actions.type === "array" && shown.properties.actions.items.properties.input.type === "object" && !(shown.properties.actions.items.required || []).includes("name"),
    "tools/list from the SDK shows actions as an array of {name, input: object}"
  );
  const res = await client.callTool({ name: "browser_batch", arguments: { actions: [{ name: "computer", input: '{"action":"screenshot","tabId":1}' }] } });
  ok(!res.isError && received && received.actions[0].input.action === "screenshot", "a call with a JSON-string input passes the SDK's validation and arrives as an object");
  received = null;
  let refused = false;
  try {
    const bad = await client.callTool({ name: "browser_batch", arguments: { actions: [] } });
    refused = bad.isError === true;
  } catch {
    refused = true;
  }
  ok(refused && received === null, "an empty batch is refused by the SDK before the handler runs");
  await client.close();
  await server.close();
}

// handle_dialog
const hd = schema("handle_dialog");
ok(hd && hd.required.includes("tabId") && hd.required.includes("accept") && hd.properties.accept.type === "boolean" && hd.properties.prompt_text.type === "string", "handle_dialog {tabId, accept, prompt_text?}");

ok(parse("handle_dialog", { tabId: 1, accept: "false" }).data.accept === false && !parse("handle_dialog", { tabId: 1, accept: "maybe" }).success, 'accept "false" as a string is repaired, anything else refused');

// wait_for
const wf = schema("wait_for");
ok(wf && wf.required.join(",") === "tabId" && ["text", "text_gone", "url_contains", "timeout_s"].every((k) => wf.properties[k]), "wait_for {tabId, text?, text_gone?, url_contains?, timeout_s?}");

ok(wf.properties.timeout_s.type === "number" && parse("wait_for", { tabId: 1, text: "x", timeout_s: "20" }).data.timeout_s === 20, "timeout_s: number in the schema, a numeric string repaired");

// wait_for_selector
const ws = schema("wait_for_selector");
ok(ws && ws.required.sort().join(",") === "selector,tabId" && ["text", "visible", "gone", "timeout_s"].every((k) => ws.properties[k] && !ws.required.includes(k)), "wait_for_selector {tabId, selector, text?, visible?, gone?, timeout_s?}");
ok(ws.properties.visible.type === "boolean" && parse("wait_for_selector", { tabId: 1, selector: "p", visible: "false", timeout_s: "5" }).data.visible === false, "visible: boolean, a string repaired");

// extended built-ins
ok(schema("get_page_text").properties.max_chars && schema("get_page_text").properties.max_chars.type === "number", "get_page_text has max_chars");
const rp = schema("read_page").properties;
ok(rp.viewport_only && rp.diff && rp.max_chars && rp.ref_id && rp.filter && rp.depth, "read_page keeps its params and gains viewport_only and diff");
ok(rp.viewport_only.type === "boolean" && rp.diff.type === "boolean" && !schema("read_page").required.includes("diff") && !schema("read_page").required.includes("viewport_only"), "viewport_only and diff are optional booleans");
const rpParsed = parse("read_page", { tabId: 1, diff: "true", viewport_only: false });
ok(rpParsed.success && rpParsed.data.diff === true && rpParsed.data.viewport_only === false, 'diff "true" as a string is repaired');
ok(parse("get_page_text", { tabId: 1, max_chars: "8000" }).data.max_chars === 8000 && !schema("get_page_text").required.includes("max_chars"), "max_chars optional, a numeric string repaired");
ok(schema("javascript_tool").required.includes("action") && /Top-level await works in Chrome\./.test(tool("javascript_tool").description), "javascript_tool keeps the required action and says where await works");
ok(/On Firefox it is a SyntaxError: put the await inside an async function and end with its promise/.test(tool("javascript_tool").description), "and that on Firefox it must be wrapped (both Firefox routes run the code as a classic script)");
ok(/current site only/.test(tool("read_console_messages").description), "console description says current site only");
ok(/REDACTED/.test(tool("read_network_requests").description), "network description mentions redaction");
ok(!/viewport_only|browser_batch/.test(JSON.stringify(schema("computer"))), "computer left alone (R7)");

// javascript_tool: a longer wait per call, said plainly what a timeout means
const js = schema("javascript_tool");
ok(js.properties.timeout_s && js.properties.timeout_s.type === "number" && !js.required.includes("timeout_s"), "javascript_tool has an optional number timeout_s");
ok(parse("javascript_tool", { action: "javascript_exec", text: "1", tabId: 1, timeout_s: "60" }).data.timeout_s === 60, "timeout_s as a numeric string is repaired");
ok(/at most 120/.test(js.properties.timeout_s.description) && /not stopped/.test(js.properties.timeout_s.description), "timeout_s says its bound and that the script is not stopped");
ok(/keeps running in the page/.test(tool("javascript_tool").description) && /csp_blocks_eval/.test(tool("javascript_tool").description), "the description warns about a script still running and names the CSP error");

// timeouts
ok(timeouts && timeouts.browser_batch === 180000, "browser_batch timeout 180000 ms");
// 120 s of script plus a permission prompt (up to 40 s) has to fit.
ok(timeouts.javascript_tool >= 170000, `javascript_tool timeout leaves room for timeout_s 120 (${timeouts.javascript_tool})`);

// no em dash in anything the package added to the schemas
const mine = ["browser_batch", "handle_dialog", "wait_for", "wait_for_selector", "read_page", "get_page_text", "javascript_tool", "read_console_messages", "read_network_requests"];
ok(!mine.some((n) => JSON.stringify(schema(n)).includes("\u2014") || tool(n).description.includes("\u2014")), "no em dash in the descriptions");

console.log(`\n${passes}/${passes + failures} passed`);
if (failures) process.exit(1);
