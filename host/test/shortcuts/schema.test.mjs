// Host schemas for the shortcuts package. Imports tool-definitions.js in this
// process (it loads host/tools/*.js); no server or native host is started (R5).
import { z } from "zod";
import { toolsAsJsonSchemaList, TOOLS } from "../../tool-definitions.js";
import { timeouts } from "../../tools/shortcuts.js";

let failures = 0;
let passes = 0;
const ok = (cond, message) => {
  cond ? passes++ : failures++;
  console.log((cond ? "  PASS " : "  FAIL ") + message);
};

const list = toolsAsJsonSchemaList();
const byName = Object.fromEntries(list.map((t) => [t.name, t]));

console.log("== shortcuts_list and shortcuts_execute keep their core parameters ==");
const lst = byName.shortcuts_list;
ok(lst && lst.inputSchema.properties.tabId && lst.inputSchema.required.includes("tabId"), "shortcuts_list takes tabId");
const ex = byName.shortcuts_execute;
ok(ex && ["tabId", "shortcutId", "command"].every((k) => ex.inputSchema.properties[k]), "shortcuts_execute keeps tabId, shortcutId, command");
ok(ex.inputSchema.required.join(",") === "tabId", "only tabId is required");

console.log("== shortcuts_execute accepts inputs ==");
const inp = ex.inputSchema.properties.inputs;
ok(inp && inp.type === "object" && inp.additionalProperties && inp.additionalProperties.type === "string", "inputs is a string map");
const shape = z.object(TOOLS.find((t) => t.name === "shortcuts_execute").paramShape);
const parsed = shape.safeParse({ tabId: 1, command: "search", inputs: { term: "shoes" } });
ok(parsed.success && parsed.data.inputs.term === "shoes", "inputs survive validation (not stripped)");
ok(!shape.safeParse({ tabId: 1, command: "x", inputs: { n: 3 } }).success, "a non-string input value is rejected");

console.log("== shortcuts_save is listed ==");
const sv = byName.shortcuts_save;
ok(!!sv, "shortcuts_save is in tools/list");
ok(sv && ["command", "description"].every((k) => sv.inputSchema.required.includes(k)), "command and description are required");
ok(sv && sv.inputSchema.properties.steps.type === "array" && sv.inputSchema.properties.steps.items.properties.name, "steps is an array of { name, input }");
ok(sv && !sv.inputSchema.properties.schedule, "there is no schedule parameter");
const saveShape = z.object(TOOLS.find((t) => t.name === "shortcuts_save").paramShape);
const sp = saveShape.safeParse({ command: "a", description: "b", steps: [{ name: "navigate", input: { url: "https://a.test/", tabId: "{{tabId}}" } }], inputs: [{ name: "q", default: "x" }] });
ok(sp.success && sp.data.steps[0].input.url === "https://a.test/", "a steps payload validates and keeps its input");

console.log("== the shortcuts_execute timeout is registered ==");
ok(timeouts && timeouts.shortcuts_execute === 180000, "timeouts.shortcuts_execute is 180000 ms");

console.log(`\n${passes}/${passes + failures} passed`);
if (failures) process.exitCode = 1;
