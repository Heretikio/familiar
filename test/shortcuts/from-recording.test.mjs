// traceToShortcut on a hand-written trace that follows recorder/SCHEMA_v0.md.
import { ok, section, done } from "../_harness.mjs";
import { traceToShortcut, convertTrace, draftLink, draftFromHash } from "../../extension/familiar/shortcuts/from-recording.js";
import { validateShortcut } from "../../extension/familiar/shortcuts/store.js";

const trace = {
  schema: "v0",
  recording_id: "rec_1",
  started_at: 1000,
  ended_at: 60000,
  url0: "https://www.shop.test/home",
  // Out of order on purpose: the draft must follow t.
  behavior: [
    { t: 900, tab: 42, frame: 0, action: "key", command: { tool: "computer", input: { action: "key", text: "Enter" } } },
    { t: 100, tab: 42, frame: 0, action: "tab_activated", url: "https://www.shop.test/home" },
    { t: 200, tab: 42, frame: 0, action: "navigate", url: "https://www.shop.test/search", command: { tool: "navigate", input: { url: "https://www.shop.test/search" } } },
    { t: 300, tab: 42, frame: 0, action: "left_click", command: { tool: "computer", input: { action: "left_click", coordinate: [120, 80] } }, anchor: { selector: "#q", name: "Search" } },
    { t: 400, tab: 42, frame: 0, action: "type", command: { tool: "computer", input: { action: "type", text: "red" } }, anchor: { selector: "#q", name: "Search" } },
    { t: 500, tab: 42, frame: 0, action: "type", command: { tool: "computer", input: { action: "type", text: "red shoes" } }, anchor: { selector: "#q", name: "Search" } },
    { t: 600, tab: 42, frame: 0, action: "hover", inferred: true, p: { x: 5, y: 5 } },
    { t: 1000, tab: 42, frame: 0, action: "left_click", command: { tool: "computer", input: { action: "left_click", coordinate: [300, 400] } } },
    { t: 1100, tab: 42, frame: 0, action: "double_click", command: { tool: "computer", input: { action: "double_click", coordinate: [300, 400] } } },
    { t: 1200, tab: 42, frame: 0, action: "left_click", suppressed: true, command: { tool: "computer", input: { action: "left_click", coordinate: [1, 1] } } },
    { t: 1300, tab: 43, frame: 0, action: "tab_opened", url: "https://www.shop.test/cart", command: { tool: "tabs_create_mcp", input: {} } },
    { t: 1400, tab: 43, frame: 0, action: "type", command: { tool: "computer", input: { action: "type", text: "1", tabId: 43 } }, anchor: { selector: "#qty", name: "Quantity" } },
    { t: 1500, tab: 43, frame: 0, action: "tab_closed", command: { tool: "tabs_close_mcp", input: { tabId: 43 } } }
  ],
  cursor: [{ t: 300, x: 120, y: 80 }],
  images: [],
  cognitive: [
    { t: 2000, end: 2500, text: "and then I check out" },
    { t: 150, end: 900, text: "Search the shop\nfor red shoes" }
  ],
  transcript_status: "ok",
  transcript_segments: []
};

section("steps");
const d = traceToShortcut(trace);
const names = d.steps.map((s) => `${s.name}:${s.input.action || s.input.url}`);
ok(
  names.join(" | ") === "navigate:https://www.shop.test/search | computer:left_click | computer:type | computer:key | computer:double_click | computer:type",
  `command entries in time order, tab_activated, no-command, suppressed and tab open/close dropped, bursts and typing merged\n      ${names.join(" | ")}`
);
ok(d.steps.every((s) => s.input.tabId === "{{tabId}}"), "every recorded tab id is replaced with {{tabId}}");
ok(d.steps[0].input.url === "https://www.shop.test/search", "navigate keeps its URL");
ok(JSON.stringify(d.steps[1].input.coordinate) === "[120,80]", "coordinates are kept as recorded");
ok(d.steps[4].input.action === "double_click" && JSON.stringify(d.steps[4].input.coordinate) === "[300,400]", "a click burst replays only its last event");

section("inputs");
ok(d.steps[2].input.text === "{{text_1}}" && d.steps[5].input.text === "{{text_2}}", "typed text becomes placeholders");
ok(d.inputs.length === 2 && d.inputs[0].name === "text_1" && d.inputs[0].default === "red shoes", "consecutive typing in one field merges into one input, default the final text");
ok(d.inputs[1].default === "1" && /Quantity/.test(d.inputs[1].description), "each input says where it was typed");

section("the rest of the draft");
ok(d.description.startsWith("Search the shop for red shoes."), `description from the first utterance by time (${d.description.slice(0, 40)})`);
ok(/same window size/.test(d.description), "the description says replay depends on the window size");
ok(/tab open or close/.test(d.description) && /2 tabs/.test(d.description), "and what was left out");
ok(d.isWorkflow === true && d.source === "recording" && d.prompt === "" && d.schedule === null, "workflow from a recording, no prompt, no schedule");
ok(d.url === null, "no start URL when the first step navigates");
ok(d.command === "rec-shop-test", `command from the host (${d.command})`);
ok(validateShortcut(d).length === 0, `the draft passes validation (${validateShortcut(d).join(" ")})`);

section("fallbacks");
const bare = traceToShortcut({ url0: "https://example.org/x", behavior: [{ t: 1, tab: 1, action: "scroll", command: { tool: "computer", input: { action: "scroll", coordinate: [1, 2], scroll_direction: "down", scroll_amount: 3 } } }], cognitive: [] });
ok(bare.description.startsWith("Recorded on https://example.org/x"), "description from the first URL without narration");
ok(bare.url === "https://example.org/x", "the start URL is url0 when the steps do not navigate first");
const empty = convertTrace({});
ok(empty.draft.steps === null && empty.notes.some((n) => /no replayable/.test(n)), "an empty trace gives a draft with no steps and a note");
ok(traceToShortcut(null).steps === null, "null does not throw");

section("text typed into a password field is not kept");
const login = convertTrace({
  url0: "https://bank.test/login",
  behavior: [
    { t: 1, tab: 1, action: "type", command: { tool: "computer", input: { action: "type", text: "alex" } }, anchor: { selector: "#user", name: "User", attrs: { type: "text" } } },
    { t: 2, tab: 1, action: "type", command: { tool: "computer", input: { action: "type", text: "hunter" } }, anchor: { selector: "#pw", name: "Password", attrs: { type: "Password" } } },
    { t: 3, tab: 1, action: "type", command: { tool: "computer", input: { action: "type", text: "hunter2" } }, anchor: { selector: "#pw", name: "Password", attrs: { type: "Password" } } }
  ],
  cognitive: []
});
ok(login.draft.inputs.length === 2 && login.draft.inputs[0].default === "alex", "ordinary typed text is still an input default");
ok(login.draft.inputs[1].default === null && /password field/.test(login.draft.inputs[1].description), "the password input has no default and says why");
ok(login.draft.steps[1].input.text === "{{text_2}}", "its step still takes the value from the input");
ok(!JSON.stringify(login.draft).includes("hunter") && !draftLink(login.draft).includes("hunter"), "the typed password is nowhere in the draft or its link, merged typing included");
ok(login.notes.some((n) => /password field/.test(n)) && /password field/.test(login.draft.description), "the note says so");
ok(validateShortcut(login.draft).length === 0, "the draft still validates");

section("the review link");
const link = draftLink(d);
ok(link.startsWith("../settings/shortcuts.html#new="), "the link opens the settings page");
const back = draftFromHash(link.slice(link.indexOf("#")));
ok(back && JSON.stringify(back) === JSON.stringify(d), "the draft survives the round trip through the hash");
ok(draftFromHash("#new=%7Bbroken") === null && draftFromHash("") === null, "a broken hash is ignored");

done();
