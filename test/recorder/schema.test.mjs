// Pure parts of the recorder: trace helpers (recorder/schema.js), the
// viewer's timeline layout (recorder/timeline.js), and the agreement between
// a trace and our shortcut converter.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";
import {
  mintRecordingId,
  newTrace,
  toShared,
  behaviorToShared,
  cursorFromBatches,
  imagesFromRows,
  utterancesFromSegments,
  sortUtterances,
  overallStatus,
  summaryLine,
  referenceText
} from "../../extension/recorder/schema.js";
import { layoutTimeline, groupGestures, nearestFrame, tickStep } from "../../extension/recorder/timeline.js";
import { convertTrace } from "../../extension/familiar/shortcuts/from-recording.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

section("ids and clock");
const ids = new Set(Array.from({ length: 50 }, () => mintRecordingId()));
ok([...ids].every((id) => /^rec_[0-9a-z]{8}$/.test(id)) && ids.size === 50, "rec_ + 8 base-36 characters, distinct");
ok(toShared(10500.4, 10000) === 500, "epoch to shared clock, rounded");
{
  // A secret field's typing is stored as a placeholder even when the event
  // arrives with the real text (a page whose capture script predates the rule).
  const typed = (attrs, text) => behaviorToShared({ __familiar: "behavior_event", t: 10500, action: "type", anchor: { attrs }, command: { tool: "computer", input: { action: "type", text } } }, 10000);
  const pw = typed({ type: "password" }, "hunter2");
  ok(pw.command.input.text === "(typed 7 characters, hidden)" && pw.secret === true && !JSON.stringify(pw).includes("hunter2"), "password field: stored as its length only");
  ok(typed({ type: "text", autocomplete: "one-time-code" }, "123456").command.input.text === "(typed 6 characters, hidden)", "one-time-code field: hidden");
  ok(typed({ autocomplete: "section-a new-password" }, "pa55").command.input.text === "(typed 4 characters, hidden)", "new-password among other tokens: hidden");
  ok(typed({ type: "email", autocomplete: "email" }, "a@b.test").command.input.text === "a@b.test", "an ordinary field keeps its text");
}
const be = behaviorToShared({ __familiar: "behavior_event", t: 12000, t_down: 11000, t_up: 11800, action: "left_click_drag" }, 10000);
ok(be.t === 2000 && be.t_down === 1000 && be.t_up === 1800 && !("__familiar" in be), "behavior times shifted, marker removed");

section("tracks");
ok(JSON.stringify(cursorFromBatches([{ points: [{ t: 900, x: 1, y: 1 }, { t: 1100.6, x: 2.5, y: 3.4 }] }], 1000)) === JSON.stringify([{ t: 101, x: 3, y: 3 }]), "cursor: before zero dropped, rounded");
const imgs = imagesFromRows([{ t: 1500, ref: "images/00002.jpg", dataUrl: "x", w: 384, h: 240, vw: 1280, vh: 800 }, { t: 900, ref: "images/00001.jpg" }], 1000);
ok(imgs.length === 1 && imgs[0].t === 500 && !("dataUrl" in imgs[0]) && imgs[0].vw === 1280, "images: before zero dropped, no pixels in the trace");
const ut = utterancesFromSegments([{ start: 0, end: 1, text: "warm" }, { start: 1.5, end: 3, text: "  hello  " }, { start: 4, end: 5, text: "  " }], 8000, 10000);
ok(ut.length === 1 && ut[0].t === 0 && ut[0].end === 1000 && ut[0].text === "hello", "utterances: warm-up dropped, start clamped, empty skipped, trimmed");
ok(JSON.stringify(sortUtterances([{ t: 5, end: 9 }, { t: 5, end: 7 }, { t: 1, end: 2 }]).map((u) => u.end)) === "[2,7,9]", "sorted by start then end");
const tr = newTrace({ recording_id: "rec_x", started_at: 1, behavior: [{ t: 5 }, { t: 1 }] });
ok(tr.schema === "v0" && tr.ended_at === null && tr.url0 === null && tr.behavior[0].t === 1 && tr.transcript_status === "pending" && Array.isArray(tr.transcript_segments), "newTrace has every field");

section("status");
ok(/^failed: no audio/.test(overallStatus([])), "no segments: failed, no audio");
ok(overallStatus([{ status: "ok" }, { status: "ok" }]) === "ok", "all ok");
ok(overallStatus([{ status: "failed: a" }, { status: "failed: b" }]) === "failed: a", "all failed: the first failure");
ok(/^partial: 1\/2 .*\(first error: b\)$/.test(overallStatus([{ status: "ok" }, { status: "failed: b" }])), "some failed: partial with counts and reason");

section("texts");
const trace = { started_at: 0, ended_at: 12400, url0: "https://www.shop.test/a", behavior: [{ tab: 1 }, { tab: 2 }, { tab: 1 }], cognitive: [{ t: 0, text: "x" }] };
const s1 = summaryLine(trace, "ok");
ok(/12 s/.test(s1) && /www\.shop\.test/.test(s1) && /2 tabs/.test(s1) && /1 narrated utterance\b/.test(s1), `summary: duration, host, tabs, utterances (${s1})`);
const s2 = summaryLine({ ...trace, url0: null }, "failed: boom");
ok(/no usable narration/.test(s2) && /failed: boom/.test(s2) && /the browser/.test(s2), "summary without narration says so");
const ref = referenceText({ path: "/p/rec_x", transcriptStatus: "ok" });
ok(ref.includes("/p/rec_x") && ref.includes("trace.json") && ref.includes("SCHEMA_v0.md") && ref.includes("images/") && !/Warning/.test(ref), "reference: path, files, no warning");
const bad = referenceText({ path: "/p/rec_x", transcriptStatus: "partial: 1 of 2" });
ok(/Caution/.test(bad) && bad.includes("partial: 1 of 2") && /audio\//.test(bad) && /transcript_segments/.test(bad) && /not silence/.test(bad), "reference warns when narration is incomplete");
ok(/exists only in the browser/.test(referenceText({ path: null, recordingId: "rec_y" })), "no path: says it was not written");

section("timeline layout");
const gs = groupGestures([{ t: 0 }, { t: 100 }, { t: 700 }, { t: 750 }]);
ok(gs.length === 2 && gs[0].points.length === 2 && gs[1].t0 === 700, "gestures split at gaps over 500 ms");
ok(nearestFrame([{ t: 0 }, { t: 1000 }, { t: 400 }], 650).t === 400, "nearest frame");
ok(tickStep(20000) === 1000 && tickStep(20 * 60000) === 60000, "tick step from length");
const L = layoutTimeline(
  {
    started_at: 0,
    ended_at: 60000,
    behavior: [{ t: 1000, action: "a" }, { t: 1001, action: "b" }, { t: 1002, action: "c" }, { t: 30000, action: "d" }],
    cursor: [{ t: 900, x: 1, y: 1 }, { t: 950, x: 2, y: 2 }],
    cognitive: [{ t: 1000, end: 5000, text: "a long sentence ".repeat(12) }]
  },
  [{ t: 900, vw: 100, vh: 100, w: 160, h: 240 }]
);
const lanes = [0, 1, 2].map((l) => L.items.filter((i) => i.lane === l).sort((a, b) => a.top - b.top));
let overlap = false;
for (const lane of lanes) for (let i = 1; i < lane.length; i++) if (lane[i].top < lane[i - 1].top + lane[i - 1].height) overlap = true;
ok(!overlap, "nothing overlaps inside a lane");
const byT = [...L.items].sort((a, b) => a.t - b.t || a.lane - b.lane);
ok(byT.every((it, i) => i === 0 || it.top >= byT[i - 1].top), "positions follow time across lanes");
ok(L.items.find((i) => i.kind === "gesture").height > 20, "a gesture with a frame gets a thumbnail block");
ok(L.ticks.length > 3 && L.ticks.every((t, i) => i === 0 || t.top - L.ticks[i - 1].top >= 12) && L.height >= L.ticks.at(-1).top, "rail ticks spaced and inside the height");
const dItem = L.items.find((i) => i.data.action === "d");
const cItem = L.items.find((i) => i.data.action === "c");
ok(dItem.top - (cItem.top + cItem.height) > 20, "an idle stretch shows as a gap");

section("a recorder trace converts to a shortcut draft");
const sample = {
  schema: "v0",
  url0: "https://shop.test/",
  behavior: [
    { t: 100, tab: 5, frame: 0, action: "tab_activated", url: "https://shop.test/" },
    { t: 200, tab: 5, frame: 0, action: "left_click", vw: 1280, vh: 800, anchor: { selector: "#q", name: "Search", attrs: { type: "text" } }, command: { tool: "computer", input: { action: "left_click", coordinate: [40, 50] } } },
    { t: 300, tab: 5, frame: 0, action: "type", anchor: { selector: "#q", name: "Search", attrs: { type: "text" } }, command: { tool: "computer", input: { action: "type", text: "boots" } } },
    { t: 400, tab: 5, frame: 0, action: "key", command: { tool: "computer", input: { action: "key", text: "Enter" } } },
    { t: 500, tab: 5, frame: 0, action: "left_click", suppressed: true, command: { tool: "computer", input: { action: "left_click", coordinate: [1, 1] } } },
    { t: 600, tab: 5, frame: 0, action: "navigate", url: "https://shop.test/r", command: { tool: "navigate", input: { url: "https://shop.test/r" } } },
    { t: 700, tab: 6, frame: 0, action: "tab_opened", url: "", command: { tool: "tabs_create_mcp", input: {} } }
  ],
  cognitive: [{ t: 150, end: 900, text: "Search for boots" }]
};
const conv = convertTrace(sample);
ok(conv.draft.steps.length === 4 && conv.draft.steps[1].input.text === "{{text_1}}" && conv.draft.inputs[0].default === "boots", "steps, typed text becomes an input");
ok(conv.draft.description.startsWith("Search for boots"), "the first utterance becomes the description");

section("shipped schema document");
const doc = fs.readFileSync(path.join(ROOT, "extension/recorder/SCHEMA_v0.md"), "utf-8");
for (const field of ["recording_id", "started_at", "ended_at", "url0", "behavior", "cursor", "images", "cognitive", "transcript_status", "transcript_segments", "anchor", "effect", "suppressed", "inferred", "t_down", "scroll_amount", "modifiers"])
  ok(doc.includes(field), `SCHEMA_v0.md documents ${field}`);
ok(!/\u2014/.test(doc), "no em dash in the schema document");

done();
