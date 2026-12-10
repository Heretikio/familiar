// host/native/audit.js: chunked audit saves are reassembled into
// <configDir>/audits/<sessionId>/audit.json, ids stay one path segment, and a
// broken sequence never leaves a corrupt audit.json behind.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handlers, handleChunk, oneSegment, auditFolder, writeAuditPayload, init } from "../../native/audit.js";

let passes = 0;
let failures = 0;
function ok(cond, message) {
  if (cond) passes++;
  else failures++;
  console.log((cond ? "  PASS " : "  FAIL ") + message);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-audit-host-"));
const ctx = { configDir: dir };
const chunk = (session_id, save_id, index, data, last = false) => ({ type: "save_audit_chunk", session_id, save_id, index, data, last });
const fileOf = (sid) => path.join(auditFolder(dir, sid), "audit.json");

console.log("== registration ==");
ok(typeof handlers.save_audit_chunk === "function", "claims save_audit_chunk");
ok(!("save_audit" in handlers), "leaves save_audit to native-host.js");

console.log("== reassembly ==");
{
  const text = JSON.stringify({ session: { sessionId: "S_1" }, segments: [], streams: { a: { events: [1, 2, 3] } } }, null, 2);
  const parts = [text.slice(0, 10), text.slice(10, 40), text.slice(40)];
  ok(handleChunk(chunk("S_1", "v1", 0, parts[0]), ctx) === "started", "first chunk starts a save");
  ok(!fs.existsSync(fileOf("S_1")), "audit.json is not written before the last chunk");
  ok(handleChunk(chunk("S_1", "v1", 1, parts[1]), ctx) === "appended", "middle chunk appends");
  ok(handleChunk(chunk("S_1", "v1", 2, parts[2], true), ctx) === "written", "last chunk writes");
  ok(fs.readFileSync(fileOf("S_1"), "utf8") === text, "file content is the joined text");
  ok(fs.readdirSync(auditFolder(dir, "S_1")).join() === "audit.json", "no partial file left");

  // A later save overwrites the checkpoint.
  handlers.save_audit_chunk(chunk("S_1", "v2", 0, "{}", true), ctx);
  ok(fs.readFileSync(fileOf("S_1"), "utf8") === "{}", "a new checkpoint replaces the old file (via the handler)");
}

console.log("== broken sequences ==");
{
  writeAuditPayload(dir, "S_2", { good: true });
  const before = fs.readFileSync(fileOf("S_2"), "utf8");
  ok(before === JSON.stringify({ good: true }, null, 2), "writeAuditPayload writes pretty JSON like save_audit");
  handleChunk(chunk("S_2", "v1", 0, "{\"bad\":"), ctx);
  ok(handleChunk(chunk("S_2", "v1", 2, "true}", true), ctx) === "out-of-order", "a gap is refused");
  ok(fs.readFileSync(fileOf("S_2"), "utf8") === before, "the previous checkpoint survives");
  ok(fs.readdirSync(auditFolder(dir, "S_2")).join() === "audit.json", "the partial file is removed");
  ok(handleChunk(chunk("S_2", "v9", 3, "x", true), ctx) === "out-of-order", "a chunk without a start is refused");

  handleChunk(chunk("S_3", "old", 0, "AAA"), ctx);
  handleChunk(chunk("S_3", "new", 0, "[1"), ctx);
  ok(handleChunk(chunk("S_3", "old", 1, "BBB", true), ctx) === "out-of-order", "a newer save replaces an unfinished older one");
  ok(handleChunk(chunk("S_3", "new", 1, "]", true), ctx) === "written" && fs.readFileSync(fileOf("S_3"), "utf8") === "[1]", "and completes on its own");
  ok(fs.readdirSync(auditFolder(dir, "S_3")).join() === "audit.json", "the abandoned partial file is gone");

  ok(handleChunk({ type: "save_audit_chunk", session_id: "S_4", save_id: "z", index: 0 }, ctx) === "invalid", "no data: invalid");
  ok(handleChunk({ type: "save_audit_chunk", session_id: "S_4", index: 0, data: "x" }, ctx) === "invalid", "no save id: invalid");
}

console.log("== path safety ==");
{
  ok(oneSegment("../../etc", "unknown") === ".._.._etc", "separators are replaced");
  ok(oneSegment("..", "unknown") === "unknown" && oneSegment(".", "unknown") === "unknown" && oneSegment("", "unknown") === "unknown", "dot names and empty fall back");
  ok(oneSegment("a\0b\\c", "u") === "a_b_c", "NUL and backslash replaced");
  ok(oneSegment("x".repeat(300), "u").length === 200, "cut to 200 characters");
  handleChunk(chunk("../escape", "q", 0, "{}", true), ctx);
  ok(fs.existsSync(path.join(dir, "audits", ".._escape", "audit.json")), "a hostile session id stays inside audits/");
  ok(!fs.existsSync(path.join(dir, "escape")), "nothing written outside");
  handleChunk(chunk("S_5", "../../x", 0, "{}", true), ctx);
  ok(fs.readdirSync(auditFolder(dir, "S_5")).join() === "audit.json", "a hostile save id cannot steer the partial file");
}

console.log("== config dir from init ==");
{
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-audit-init-"));
  init({ configDir: other });
  handleChunk(chunk("S_6", "a", 0, "{}", true), {});
  ok(fs.existsSync(path.join(other, "audits", "S_6", "audit.json")), "without ctx.configDir the init config dir is used");
  fs.rmSync(other, { recursive: true, force: true });
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passes}/${passes + failures} passed`);
if (failures) process.exitCode = 1;
