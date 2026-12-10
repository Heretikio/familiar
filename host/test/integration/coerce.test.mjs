// Integration: schema-guided repair of string booleans and numbers, and the
// per-tool timeouts merged from every package (longest wins).
//
// No server or host process is started; tool-runtime.js is only imported.

import { TOOLS } from "../../tool-definitions.js";
import { coerceBySchema } from "../../tool-runtime.js";
import { timeouts as permTimeouts } from "../../tools/permissions.js";
import { timeouts as agentTimeouts } from "../../tools/agent.js";

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) pass++;
  else fail++;
  console.log(`${cond ? "PASS" : "FAIL"} ${label}`);
}
const shape = (name) => TOOLS.find((t) => t.name === name).paramShape;

const rc = coerceBySchema(shape("read_console_messages"), { tabId: 1, onlyErrors: "true", limit: "25", pattern: "123" });
ok(rc.onlyErrors === true, "read_console_messages onlyErrors \"true\" becomes true");
ok(rc.limit === 25, "read_console_messages limit \"25\" becomes 25");
ok(rc.pattern === "123", "a string parameter is never touched");

const dt = coerceBySchema(shape("debug_timings"), { clear: "FALSE", limit: " 10 " });
ok(dt.clear === false && dt.limit === 10, "case and spaces are tolerated");

const bad = coerceBySchema(shape("debug_timings"), { clear: "yes", limit: "ten" });
ok(bad.clear === "yes" && bad.limit === "ten", "values that do not read as the type are left for zod to refuse");

const unknown = coerceBySchema(shape("tabs_context_mcp"), { createIfEmpty: "true", extra: "1" });
ok(unknown.createIfEmpty === true && unknown.extra === "1", "keys outside the schema are left alone");

ok(coerceBySchema(null, { a: "1" }).a === "1", "no schema: nothing changes");

ok(permTimeouts.navigate === 100000 && permTimeouts.computer === 100000, "permissions sets prompt-aware limits");
ok(agentTimeouts.browser_batch === 180000, "browser_batch keeps its own longer limit");

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
