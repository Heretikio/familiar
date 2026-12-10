// Code mode: pure helpers. TypeScript API generator, result unwrapping, the
// report format, tool filtering and the recording channel payload.

import { ok, section, done } from "../_harness.mjs";
import { generateTsApi, pascalName, schemaToTs } from "../../host/codemode/ts-api.js";
import {
  filterByEnv,
  findJsonEnd,
  formatRunReport,
  leadingJson,
  ownToolVisible,
  unknownToolNames,
  unwrapToolResult,
  executeCodeDescription,
} from "../../host/codemode/common.js";
import { channelParams } from "../../host/codemode/server-hybrid.js";
import { toolsAsJsonSchemaList } from "../../host/tool-definitions.js";

section("pascalName");
ok(pascalName("tabs_context_mcp") === "TabsContextMcp", "snake case to PascalCase");
ok(pascalName("a-b.c d") === "ABCD", "any non-alphanumeric separator splits");
ok(pascalName("computer") === "Computer", "single word");

section("schemaToTs");
ok(schemaToTs({ enum: ["a", 1, true] }) === '"a" | 1 | true', "enum becomes a literal union");
ok(schemaToTs({ const: "x" }) === '"x"', "const becomes its literal");
ok(schemaToTs({ anyOf: [{ type: "string" }, { type: "number" }] }) === "string | number", "anyOf becomes a union");
ok(schemaToTs({ oneOf: [{ type: "integer" }, { type: "boolean" }] }) === "number | boolean", "oneOf too, integer is number");
ok(schemaToTs({ type: "array", items: { type: "number" } }) === "(number)[]", "array of items");
ok(schemaToTs({ type: "array" }) === "(unknown)[]", "array without items");
ok(schemaToTs({}) === "unknown", "no type is unknown");
ok(schemaToTs(undefined) === "unknown", "missing schema is unknown");
const obj = schemaToTs({
  type: "object",
  properties: { a: { type: "string", description: "first\n  line   two" }, "b-c": { type: "number" } },
  required: ["a"],
});
ok(/\/\*\* first line two \*\/\n {2}a: string;/.test(obj), "property description is a one-line JSDoc, required has no ?");
ok(/"b-c"\?: number;/.test(obj), "optional property gets ?, odd key is quoted");

section("generateTsApi");
const api = generateTsApi(
  [
    {
      name: "do_thing",
      description: "Does */ a thing",
      inputSchema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
    },
    { name: "bare" },
  ],
  "chrome"
);
ok(/type DoThingInput = \{\n {2}n: number;\n\};/.test(api), "Input alias from the schema");
ok(/type DoThingOutput = unknown;/.test(api), "Output alias is unknown");
ok(/type BareInput = \{\};/.test(api), "missing schema is an empty object");
ok(/declare const chrome: \{/.test(api), "namespace constant");
ok(/do_thing: \(input: DoThingInput\) => Promise<DoThingOutput>;/.test(api), "member signature");
ok(!/Does \*\/ a thing/.test(api) && /Does \*\\\/ a thing/.test(api), "*/ in a description is escaped");
ok(/\/\*\* bare \*\/\n {2}bare:/.test(api), "tool name stands in for a missing description");
ok(api === api.trim(), "trimmed");
ok(/declare const codemode:/.test(generateTsApi([])), "default namespace is codemode");

const real = toolsAsJsonSchemaList();
const realApi = generateTsApi(real, "chrome");
ok(real.every((t) => realApi.includes(`  ${t.name}: (input: `)), `every real tool (${real.length}) is declared`);
ok(/type ComputerInput = \{/.test(realApi) && /action: /.test(realApi), "computer has an action field");
ok(!/\$ref/.test(realApi), "no unresolved refs");

const desc = executeCodeDescription("codemode", real);
ok(desc.includes("declare const chrome") && /exposed directly here: execute_code, screenshot and zoom/.test(desc), "codemode description has the API and its note");
ok(/exposed directly as well/.test(executeCodeDescription("hybrid", real)), "hybrid description has its note");
ok(!/\u2014/.test(desc + executeCodeDescription("hybrid", real)), "no em dash in the model-facing text");

section("findJsonEnd / leadingJson");
ok(findJsonEnd('{"a":"}"} tail') === 9, "brackets inside strings are ignored");
ok(findJsonEnd('{"a":"\\"}"} x') === 11, "escaped quote inside a string");
ok(findJsonEnd("[1,[2]]x") === 7, "nested arrays");
ok(findJsonEnd("{ open") === -1, "unbalanced gives -1");
ok(leadingJson("hello") === null, "plain text is not JSON");
const lj = leadingJson('  {"x":1}\nmore text  ');
ok(lj && lj.value.x === 1 && lj.rest === "more text", "leading object and trimmed rest");
ok(leadingJson("{not json}") === null, "a balanced but invalid prefix falls through");

section("unwrapToolResult");
const tx = (text) => ({ content: [{ type: "text", text }] });
ok(unwrapToolResult({ foo: 1 }).foo === 1, "non-envelope unchanged");
ok(unwrapToolResult(tx("just words")) === "just words", "single text block is the string");
const tabs = unwrapToolResult(tx('{"availableTabs":[{"tabId":5}],"tabGroupId":9}\n\nTab Context: ok'));
ok(tabs.availableTabs[0].tabId === 5 && tabs.tabGroupId === 9 && tabs._text === "Tab Context: ok", "leading object plus _text");
ok(!("_text" in unwrapToolResult(tx('{"a":1}'))), "no _text without trailing text");
const arr = unwrapToolResult(tx("[1,2]\ntrailing"));
ok(Array.isArray(arr) && arr.length === 2, "array drops trailing text");
ok(unwrapToolResult(tx("{broken")) === "{broken", "unparseable prefix stays a string");
const multi = unwrapToolResult({
  content: [
    { type: "text", text: '{"k":2}' },
    { type: "image", data: "AAAA", mimeType: "image/png" },
    { type: "resource", resource: { uri: "file:///x" } },
    { type: "audio", data: "zz" },
  ],
});
ok(multi.length === 4 && multi[0].type === "text" && multi[0].value.k === 2, "multi: text parsed");
ok(multi[1].type === "image" && multi[1].mimeType === "image/png" && !("data" in multi[1]) && /not available/.test(multi[1].note), "multi: image is a marker without data");
ok(multi[2].type === "resource" && multi[2].uri === "file:///x", "multi: resource uri");
ok(multi[3].type === "audio" && multi[3].data === "zz", "multi: other blocks unchanged");

section("formatRunReport");
const rep = formatRunReport({
  result: { a: 1 },
  logs: ["one", "two"],
  latencyMs: 12,
  calls: [
    { tool: "navigate", latencyMs: 5 },
    { tool: "find", latencyMs: 3 },
  ],
});
const repText = rep.content[0].text;
ok(!rep.isError, "success has no isError");
const order = ["12 ms", "navigate=5ms | find=3ms", "Console:", "  one", "Returned:", '"a": 1'].map((s) => repText.indexOf(s));
ok(order.every((i) => i >= 0) && order.every((v, i) => i === 0 || v > order[i - 1]), "sections in order: time, calls, logs, result");
ok(/Made 2 browser tool calls:/.test(repText), "call count");
ok(repText.includes('{\n  "a": 1\n}'), "result pretty printed with 2 spaces");
const bad = formatRunReport({ error: "boom", latencyMs: 1, calls: [], result: undefined });
ok(bad.isError === true && /Error: boom/.test(bad.content[0].text), "error sets isError and shows the message");
ok(!/Console:/.test(bad.content[0].text) && !/browser tool call/.test(bad.content[0].text), "empty sections omitted");
ok(/Returned:\nplain/.test(formatRunReport({ result: "plain" }).content[0].text), "string result as is");

section("filtering");
const list = [{ name: "a" }, { name: "b" }, { name: "c" }];
ok(filterByEnv(list, {}).length === 3, "no env: all");
ok(filterByEnv(list, { FAMILIAR_TOOLS: " c , a ," }).map((t) => t.name).join() === "a,c", "keep-only, original order");
ok(filterByEnv(list, { FAMILIAR_TOOLS: "a,b", FAMILIAR_HIDE_TOOLS: "b" }).map((t) => t.name).join() === "a", "hide wins");
ok(ownToolVisible("execute_code", { FAMILIAR_TOOLS: "a" }), "own tools survive FAMILIAR_TOOLS");
ok(!ownToolVisible("execute_code", { FAMILIAR_HIDE_TOOLS: "execute_code" }), "FAMILIAR_HIDE_TOOLS hides own tools");
ok(unknownToolNames(list, { FAMILIAR_TOOLS: "a,zz,execute_code" }).join() === "zz", "unknown names reported, own tools are known");

section("channelParams");
const cp = channelParams({ recording_id: "r1", path: "/tmp/r1", summary: "Recorded a login" });
ok(cp.content === "Recorded a login", "summary is the content");
ok(
  cp.meta.event === "recording_complete" && cp.meta.recording_id === "r1" && cp.meta.path === "/tmp/r1" && cp.meta.schema === "v0" && cp.meta.transcript_status === "ok",
  "meta with defaults"
);
const cp2 = channelParams({ path: "/x", summary: "  ", schema: "v1", transcript_status: "no audio" });
ok(/\/x/.test(cp2.content) && cp2.meta.recording_id === "" && cp2.meta.schema === "v1" && cp2.meta.transcript_status === "no audio", "fallback content, given fields kept");
ok(channelParams(null).meta.path === "", "garbage event still gives strings");

done();
