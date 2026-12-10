// action_summary survives schema validation on computer and form_input, and
// computer keeps its other parameters. Imports tool-definitions.js only: no
// server is started (R5).
import { z } from "zod";
import { TOOLS, toolInputJsonSchema } from "../../tool-definitions.js";

let fails = 0;
let passes = 0;
const ok = (c, m) => {
  if (c) passes++;
  else fails++;
  console.log((c ? "  PASS " : "  FAIL ") + m);
};
const tool = (n) => TOOLS.find((t) => t.name === n);

const computer = tool("computer");
ok(!!computer.paramShape.action_summary, "computer has action_summary");
for (const k of ["action", "tabId", "coordinate", "text", "ref", "start_coordinate", "duration", "modifiers"]) {
  ok(!!computer.paramShape[k], `computer keeps ${k}`);
}
const parsed = z.object(computer.paramShape).parse({ action: "left_click", tabId: 1, coordinate: [3, 4], action_summary: "Opens the Filters menu" });
ok(parsed.action_summary === "Opens the Filters menu" && parsed.coordinate[0] === 3, "computer: action_summary survives parsing");
const without = z.object(computer.paramShape).safeParse({ action: "screenshot", tabId: 1 });
ok(without.success, "computer: action_summary is optional");
const js = toolInputJsonSchema(computer);
ok(js.properties.action_summary && !(js.required || []).includes("action_summary"), "computer JSON schema lists it as optional");
ok(/Describe only the outcome, truthfully/.test(computer.paramShape.action_summary.description), "description asks for the effect only");

const form = tool("form_input");
const fp = z.object(form.paramShape).parse({ ref: "ref_1", value: "29 September", tabId: 2, action_summary: "Sets the delivery date to 29 September" });
ok(fp.action_summary === "Sets the delivery date to 29 September", "form_input: action_summary survives parsing");
ok(z.object(form.paramShape).safeParse({ ref: "ref_1", value: "x", tabId: 2 }).success, "form_input: optional");

const plan = tool("update_plan");
ok(/"skip" mode/.test(plan.description) && /"ask" and "plan" mode/.test(plan.description), "update_plan description says what it does in each mode");
ok(!!plan.paramShape.domains && !!plan.paramShape.approach && Object.keys(plan.paramShape).length === 2, "update_plan schema unchanged");

console.log(`\n${passes}/${passes + fails} passed`);
if (fails) process.exitCode = 1;
