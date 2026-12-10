// Tolerant parsing of what a small model sends as tool arguments and calls.
import { ok, section, done } from "../_harness.mjs";
import { blockNetwork } from "./_util.mjs";
import { parseToolArguments, extractToolCalls, repairJson } from "../../extension/sidepanel/json-repair.js";

blockNetwork();

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

section("malformed argument strings");
const cases = [
  ['{"ref": "ref_3"}', { ref: "ref_3" }, "valid JSON"],
  ['```json\n{"ref": "ref_3"}\n```', { ref: "ref_3" }, "code fence with language"],
  ['```\n{"url": "https://a.test"}\n```', { url: "https://a.test" }, "bare code fence"],
  ["{'ref': 'ref_3'}", { ref: "ref_3" }, "single quotes"],
  ["{'text': 'it\\'s fine'}", { text: "it's fine" }, "escaped single quote inside single quotes"],
  ["{'text': 'say \"hi\"'}", { text: 'say "hi"' }, "double quotes inside single quotes"],
  ['{ref: "ref_3", double: true}', { ref: "ref_3", double: true }, "unquoted keys"],
  ['{"ref": "ref_3",}', { ref: "ref_3" }, "trailing comma in object"],
  ['{"keys": ["a", "b",],}', { keys: ["a", "b"] }, "trailing commas in array and object"],
  ['{"submit": True, "x": None, "y": False}', { submit: true, x: null, y: false }, "Python True/None/False"],
  ['{"url": "https://a.test", "new_tab": tr', { url: "https://a.test", new_tab: "tr" }, "truncated bare word"],
  ['{"text": "hello wor', { text: "hello wor" }, "truncated inside a string"],
  ['{"query": "search box", "opts": {"a": 1', { query: "search box", opts: { a: 1 } }, "truncated nested object"],
  ['{"query": "x", "more":', { query: "x", more: null }, "truncated after a colon"],
  ['{"query": "x", "more"', { query: "x" }, "truncated after a key"],
  ['{"query": "x",', { query: "x" }, "truncated after a comma"],
  ['Sure! {"ref": "ref_9"}', { ref: "ref_9" }, "prose before the object"],
  ['"{\\"ref\\": \\"ref_2\\"}"', { ref: "ref_2" }, "double-encoded JSON string"],
  ['{"text": "line one\nline two"}', { text: "line one\nline two" }, "raw newline inside a string"],
  ['{action: list}', { action: "list" }, "bare word value"],
  ['{"x": 10, "y": 20} // click here', { x: 10, y: 20 }, "trailing line comment"],
  ["", {}, "empty string is no arguments"],
  ["   ", {}, "whitespace is no arguments"]
];
for (const [input, want, label] of cases) {
  const r = parseToolArguments(input);
  ok(r.ok && same(r.value, want), `${label}: ${JSON.stringify(input)} -> ${JSON.stringify(r.value)}`);
}
ok(parseToolArguments({ a: 1 }).ok && parseToolArguments({ a: 1 }).value.a === 1, "an object passes through");
ok(parseToolArguments(undefined).ok && same(parseToolArguments(undefined).value, {}), "undefined is no arguments");

section("unparseable or wrong shape gives a readable error");
for (const bad of ["[1, 2, 3]", "42", '"just a string"', "not json at all"]) {
  const r = parseToolArguments(bad);
  ok(!r.ok && typeof r.error === "string" && r.error.length > 10, `${JSON.stringify(bad)} -> ${r.error}`);
}
ok(typeof repairJson("{a:1") === "string" && JSON.parse(repairJson("{a:1")).a === 1, "repairJson closes and quotes");

section("tool calls written into the text");
const known = ["click", "find", "open_url", "read_page"];
{
  const c = extractToolCalls('Let me click it.\n<tool_call>{"name": "click", "arguments": {"ref": "ref_1"}}</tool_call>', known);
  ok(c.length === 1 && c[0].name === "click" && JSON.parse(c[0].arguments).ref === "ref_1", "<tool_call> with name/arguments");
}
{
  const c = extractToolCalls('<tool_call>\n{"name": "find", "arguments": {"query": "x"}}\n', known);
  ok(c.length === 1 && c[0].name === "find", "<tool_call> without its closing tag (truncated)");
}
{
  const c = extractToolCalls('<tool_call>{"name": "click", "arguments": {"ref": "ref_1"}}</tool_call>\n<tool_call>{"name": "find", "arguments": {"query": "y"}}</tool_call>', known);
  ok(c.length === 2 && c[1].name === "find", "two tagged calls");
}
{
  const c = extractToolCalls('I will open it:\n```json\n{"tool": "open_url", "args": {"url": "https://a.test"}}\n```', known);
  ok(c.length === 1 && c[0].name === "open_url" && JSON.parse(c[0].arguments).url === "https://a.test", "fenced block with tool/args");
}
{
  const c = extractToolCalls('{"tool": "find", "parameters": {"query": "login"}}', known);
  ok(c.length === 1 && JSON.parse(c[0].arguments).query === "login", "bare object with tool/parameters");
}
{
  const c = extractToolCalls("Calling: {'name': 'read_page', 'arguments': {'interactive_only': True}}", known);
  ok(c.length === 1 && JSON.parse(c[0].arguments).interactive_only === true, "bare almost-JSON object");
}
{
  const c = extractToolCalls('{"name": "find", "arguments": "{\\"query\\": \\"q\\"}"}', known);
  ok(c.length === 1 && JSON.parse(c[0].arguments).query === "q", "arguments given as a JSON string");
}
{
  const c = extractToolCalls("<tool_call>\n<function=click>\n<parameter=ref>\nref_7\n</parameter>\n</function>\n</tool_call>", known);
  ok(c.length === 1 && c[0].name === "click" && JSON.parse(c[0].arguments).ref === "ref_7", "Qwen XML function form");
}
{
  const c = extractToolCalls('[{"name": "click", "arguments": {"ref": "ref_1"}}, {"name": "find", "arguments": {"query": "z"}}]', known);
  ok(c.length === 2, "an array of calls");
}
{
  const c = extractToolCalls('{"name": "find", "arguments": {}}');
  ok(c.length === 1 && c[0].arguments === "{}", "without a known-name list any name is accepted");
}

section("plain prose yields no calls");
for (const prose of [
  "The page shows three results. The first is the cheapest.",
  "Done. I clicked the Save button and the form was submitted.",
  'The JSON looked like {"name": "Sam", "age": 3} in the response.',
  "Use the {braces} carefully.",
  ""
]) {
  ok(extractToolCalls(prose, known).length === 0, `no call in: ${JSON.stringify(prose).slice(0, 60)}`);
}
ok(extractToolCalls('{"name": "delete_everything", "arguments": {}}', known).length === 0, "a call to an unknown name is ignored when names are given");

section("truncation is reported, flat calls are accepted");
{
  const t = parseToolArguments('{"text": "hello wor');
  ok(t.ok && t.value.text === "hello wor" && t.truncated === true, "an open string at the end is closed and flagged truncated");
  const t2 = parseToolArguments('{"url": "https://a.test/", "new_tab": true');
  ok(t2.ok && t2.truncated === true, "an open object at the end is flagged truncated");
  ok(t2.value.new_tab === true && parseToolArguments('{"double": false').value.double === false, "a tail ending in true or false keeps its value");
  ok(parseToolArguments('{"x": 12.').value.x === 12 && parseToolArguments('{"x": 3e-').value.x === 3 && parseToolArguments('{"x": 5, "y": -').value.y === null, "a number cut off after its dot, exponent or sign is repaired");
  ok(parseToolArguments("{'x': 1e3, 'y': -2.5,}").value.x === 1000 && parseToolArguments("{'x': 1e3, 'y': -2.5,}").value.y === -2.5, "exponents and negative numbers survive a repair");
  const full = parseToolArguments("{'ref': 'ref_1',}");
  ok(full.ok && full.truncated === undefined, "a repaired but complete object is not flagged");
  ok(parseToolArguments('{"a": 1}').truncated === undefined, "valid JSON is not flagged");
  const cut = extractToolCalls('<tool_call>{"name": "type_text", "arguments": {"text": "dear sir, I wri');
  ok(cut.length === 1 && cut[0].truncated === true, "a call cut off in the text is flagged");
  const whole = extractToolCalls('<tool_call>{"name": "find", "arguments": {"query": "x"}}</tool_call>');
  ok(whole.length === 1 && whole[0].truncated === undefined, "a complete call in the text is not flagged");
  const xml = extractToolCalls("<function=type_text><parameter=text>dear sir");
  ok(xml.length === 1 && xml[0].truncated === true, "an unclosed function block is flagged");
  const flat = extractToolCalls('{"tool": "click", "ref": "ref_3"}', ["click"]);
  ok(flat.length === 1 && flat[0].name === "click" && JSON.parse(flat[0].arguments).ref === "ref_3", "a flattened call (arguments next to the name) is accepted");
  const flat2 = extractToolCalls('```json\n{"name": "fill", "ref": "ref_2", "value": "Paris"}\n```', ["fill"]);
  ok(flat2.length === 1 && JSON.parse(flat2[0].arguments).value === "Paris" && JSON.parse(flat2[0].arguments).name === undefined, "the name key is not passed on as an argument");
  ok(extractToolCalls('The record is {"name": "John", "age": 3}.', ["click", "find"]).length === 0, "a flat object naming no tool is still not a call");
}

done();
