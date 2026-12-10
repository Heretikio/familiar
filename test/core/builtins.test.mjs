// The rebuilt worker core (extension/background.js) through the REAL service
// worker: built-in tools that modules do not replace, the settings store,
// the dispatcher's extras, network capture, and the humanize wiring.
// Chrome mock only. Written for the rebuild (spec 01, 03, 09 section 10.3).
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";
import { familiar } from "../../extension/familiar/registry.js";

const secretField = { on: false };
const w = await bootWorker({
  tabs: [
    { id: 1, windowId: 7, url: "https://a.test/", title: "A", groupId: 10 },
    { id: 2, windowId: 7, url: "https://b.test/", title: "B", groupId: 10 },
    { id: 3, windowId: 8, url: "https://mine.test/", title: "Mine", groupId: -1, active: true }
  ],
  groups: [{ id: 10, title: "MCP", windowId: 7 }],
  cdp: (tabId, method, params) => {
    if (method === "Runtime.evaluate" && /innerWidth/.test(params.expression || "")) return { result: { type: "string", value: "[1000,600,1,0,0]" } };
    if (method === "Page.captureScreenshot") return { data: "/9j/CORE" };
    return {};
  },
  onTabMessage: (tabId, m) => {
    if (m.type === "pointInfo") return { result: { hit: { tag: "body", attrs: {}, cls: "", text: "", ref: null }, bare: true, deadLabel: false, viewport: [1000, 600] } };
    if (m.type === "fieldSecrecy") return { result: { secret: secretField.on, known: true } };
    if (m.type === "getRefCoordinates") return { result: { x: 50, y: 60, reachable: true, covering: '<div#cookie.banner> "Accept"', scrolledFrom: [50, 900] } };
    return undefined;
  }
});
const chrome = w.chrome;
const text = (r) => (r && r.content ? r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n") : JSON.stringify(r));
const calls = (name) => chrome._calls.filter((c) => c.name === name);
const cdpCalls = (method) => calls("debugger.sendCommand").filter((c) => c.args[1] === method).map((c) => c.args[2]);
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

section("the core boots with its own keys in the catalog");
const cfg0 = JSON.parse(text(await w.request("get_config", {})));
ok(cfg0.recognizedKeys.humanize && cfg0.recognizedKeys.humanize_speed && cfg0.recognizedKeys.humanize_seed && cfg0.recognizedKeys.audit_mode, "humanize, humanize_speed, humanize_seed and audit_mode are listed");
ok(cfg0.default.humanize === false && cfg0.default.humanize_speed === "fast" && cfg0.default.audit_mode === "off", "built-in defaults");
ok(cfg0.activeHand === null, "no hand before anything needs one");

section("tabs_create_mcp (built-in): a background tab in the group's window");
chrome._reset();
const create = familiar.original("tabs_create_mcp");
ok(typeof create === "function", "the built-in stays reachable");
await familiar.core.ensureTabGroup(false);
familiar.core.tabGroupId = 10;
let r = await create({});
const made = calls("tabs.create")[0];
ok(made && made.args[0].active === false && made.args[0].windowId === 7, `created inactive in window 7 (${JSON.stringify(made && made.args[0])})`);
ok(/^Created new tab\. Tab ID: \d+/.test(text(r)), "answers with the tab id");
ok(!calls("windows.update").length && !calls("tabs.update").length, "no window raised, no tab selected");

section("set_tab_focus");
chrome._reset();
r = await w.request("set_tab_focus", { tabId: 1 });
const upd = calls("tabs.update");
ok(upd.length === 1 && upd[0].args[1].active === true && !calls("windows.update").length, `selects the tab only (${text(r)})`);
chrome._reset();
r = await w.request("set_tab_focus", { tabId: 1, focus_window: true });
ok(calls("windows.update").length === 1 && calls("windows.update")[0].args[0] === 7 && calls("windows.update")[0].args[1].focused === true, "focus_window raises the tab's own window");
ok(/brought to the front/.test(text(r)), "and says so");
r = await w.request("set_tab_focus", { tabId: 3 });
ok(/is not in the MCP group\.?$/.test(text(r)), "a tab outside the group is refused");

section("settings: layers and storage areas");
await w.request("set_config", { key: "humanize", value: true });
ok(familiar.core.resolvedSettings(1).humanize === true && familiar.core.resolvedSettings(2).humanize === true, "a default applies to every tab");
r = await w.request("set_config", { key: "humanize", value: false, tabId: 2 });
ok(/^Set humanize=false for tab 2/.test(text(r)), "per-tab answer names the tab");
ok(familiar.core.resolvedSettings(2).humanize === false && familiar.core.resolvedSettings(1).humanize === true, "a per-tab value wins for that tab only");
ok(chrome.storage.local._data.familiar_config_v1.humanize === true, "defaults live in storage.local");
ok(chrome.storage.session._data.familiar_tab_config_v1["2"].humanize === false, "overrides live in storage.session");
await w.request("set_config", { key: "humanize", value: null, tabId: 2 });
ok(!chrome.storage.session._data.familiar_tab_config_v1["2"] && familiar.core.resolvedSettings(2).humanize === true, "null removes the override");
r = await w.request("set_config", { key: "no_such_key_xyz", value: 3 });
ok(/^Set no_such_key_xyz=3 for all tabs \(default\)\. Note: .*not in the settings catalog/.test(text(r)), "an unknown key is stored and flagged");
ok(familiar.core.resolvedSettings().no_such_key_xyz === 3, "and stored");
await w.request("set_config", { key: "no_such_key_xyz", value: null });
r = await w.request("set_config", {});
ok(/set_config requires 'key'/.test(text(r)) && familiar.isErrorResult(r), "a missing key is a failure");
for (const [key, bad] of [["humanize", "sometimes"], ["humanize_speed", "warp"], ["audit_mode", "loud"], ["humanize_seed", "abc"]]) {
  const before = familiar.core.resolvedSettings()[key];
  r = await w.request("set_config", { key, value: bad });
  ok(r.isError === true && /invalid_args/.test(text(r)) && familiar.core.resolvedSettings()[key] === before, `${key}=${JSON.stringify(bad)} is refused and nothing changes`);
}
r = await w.request("set_config", { key: "humanize_speed", value: "natural", tabId: 3 });
ok(!r.isError && familiar.core.resolvedSettings(3).humanize_speed === "natural", "a valid built-in value is still stored");
await w.request("set_config", { key: "humanize_speed", value: null, tabId: 3 });

section("the humanize hand");
r = await w.request("set_config", { key: "read_page_max_chars", value: 9000 });
ok(!/Humanize hand/.test(text(r)), "an unrelated key does not build the hand");
r = await w.request("set_config", { key: "humanize_seed", value: 42 });
ok(/Humanize hand: seed 42, persona \{/.test(text(r)), `seed set: the hand is built at once (${text(r).split("\n").pop()})`);
const cfgT = JSON.parse(text(await w.request("get_config", { tabId: 1 })));
ok(cfgT.activeHand && cfgT.activeHand.seed === 42 && Number.isFinite(cfgT.activeHand.steadiness) && Number.isFinite(cfgT.activeHand.typeTempo), "get_config reports the hand");
ok(cfgT.settingsForTab && cfgT.settingsForTab.tabId === 1 && cfgT.settingsForTab.config.humanize === true && cfgT.recognizedKeys.humanize, "settingsForTab and the catalog");

section("humanized click: a path, one press, one release, exact landing");
await w.request("set_config", { key: "humanize_speed", value: "fastest" });
chrome._reset();
r = await w.request("computer", { action: "left_click", tabId: 1, coordinate: [400, 300] });
await tick(20);
const mouse = cdpCalls("Input.dispatchMouseEvent");
const moves = mouse.filter((p) => p.type === "mouseMoved");
const press = mouse.filter((p) => p.type === "mousePressed");
const rel = mouse.filter((p) => p.type === "mouseReleased");
ok(/^Clicked at \(400, 300\)/.test(text(r)), "the same result text as plain input");
ok(moves.length > 5 && press.length === 1 && rel.length === 1, `${moves.length} moves, ${press.length} press, ${rel.length} release`);
ok(press[0].x === 400 && press[0].y === 300 && rel[0].x === 400 && rel[0].y === 300, "pressed and released exactly on target");
ok(familiar.core.pointerPosByTab.get(1).x === 400 && familiar.core.pointerPosByTab.get(1).y === 300, "pointerPosByTab follows");
ok(/page background/.test(text(r)), "the hit note warns about the page background");

section("plain typing sends real key events");
await w.request("set_config", { key: "humanize", value: false });
chrome._reset();
r = await w.request("computer", { action: "type", tabId: 1, text: "Hi!" });
const keys = cdpCalls("Input.dispatchKeyEvent");
const inserts = cdpCalls("Input.insertText").map((p) => p.text).join("");
// No content script answers here, so the field cannot be checked: the keys
// are sent and the result says it is not verified.
ok(/^Sent the keys for "Hi!"; not verified: the page did not say what had focus/.test(text(r)), `result text (${text(r)})`);
ok(keys.filter((k) => k.type === "rawKeyDown").length === 3 && keys.filter((k) => k.type === "keyUp").length === 3, "three key downs and ups");
ok(inserts === "Hi!", "each character inserted once");
ok(keys.some((k) => k.type === "rawKeyDown" && k.modifiers === 8), "shift for H and !");
await w.request("set_config", { key: "humanize_seed", value: null });
await w.request("set_config", { key: "humanize_speed", value: null });
await w.request("set_config", { key: "humanize", value: null });

section("ref actions: scrolled into view, covering reported");
r = await w.request("computer", { action: "left_click", tabId: 1, ref: "ref_9" });
ok(/^Clicked at \(50, 60\) - Note: <div#cookie\.banner>.* lies over the element/.test(text(r)), text(r));

section("screenshot: clip in CSS pixels, viewport in the text");
chrome._reset();
r = await w.request("computer", { action: "screenshot", tabId: 1 });
ok(/^Successfully captured screenshot \(1000x600, jpeg\) - ID: screenshot_\d+$/.test(r.content[0].text), r.content[0].text);
ok(cdpCalls("Page.captureScreenshot")[0].quality === 45, "quality 45");
ok(!cdpCalls("Emulation.setDeviceMetricsOverride").length, "no device-metrics override");

section("debug and debug_timings");
r = await w.request("debug", { kind: "tool", limit: 5 });
ok(/^Familiar debug log: 5 shown of \d+ matching, \d+ in buffer/.test(text(r)) && / tool  computer\.screenshot/.test(text(r)), "debug reports tool events, newest last");
r = await w.request("debug", { filter: "constructor(" });
ok(/^Familiar debug/.test(text(r)), "the filter is plain text: brackets are fine");
{
  // A pattern that would take a regex engine minutes: plain text, so instant.
  const t0 = Date.now();
  r = await w.request("debug", { filter: "(a+)+$|" + "a".repeat(40) + "!" });
  ok(/^Familiar debug/.test(text(r)) && Date.now() - t0 < 2000, `a catastrophic pattern is matched as text, quickly (${Date.now() - t0} ms)`);
  r = await w.request("debug", { kind: "tool", filter: "nothing-like-this|computer.screenshot", limit: 3 });
  ok(/computer\.screenshot/.test(text(r)), "| separates alternatives");
}
r = await w.request("debug_timings", { limit: 3 });
const dt = JSON.parse(text(r));
ok(dt.count >= 3 && dt.timings.length === 3 && Array.isArray(dt.tabs) && Array.isArray(dt.windows) && dt.bootAt > 0, "timings ring and tab snapshot");
ok(Number.isInteger(dt.windowCount) && dt.windowCount >= 1 && Number.isInteger(dt.newTabOnlyWindows), "profile-wide window counts are plain numbers");
{
  // A plain client with no tabs, through the same native tool_request and
  // module wrappers (sessions scoping included) as a live call.
  const plain = JSON.parse(text(await w.request("debug_timings", { limit: 1 }, { session: "plain-client-no-tabs", clientId: "9" })));
  ok(Array.isArray(plain.tabs) && plain.tabs.length === 0 && plain.windows.length === 0, "a plain client still sees none of the other sessions' tabs or windows");
  ok(plain.windowCount === dt.windowCount && Number.isInteger(plain.newTabOnlyWindows), `but gets both profile-wide counts (${plain.windowCount}, ${plain.newTabOnlyWindows})`);
}
{
  const before = dt.windowCount;
  await chrome.windows.create({ url: "chrome://newtab/" });
  const dt2 = JSON.parse(text(await w.request("debug_timings", { limit: 1 })));
  ok(dt2.windowCount === before + 1 && dt2.newTabOnlyWindows === dt.newTabOnlyWindows + 1, "a window with only a new-tab page is counted as one");
  ok(!/newtab/.test(JSON.stringify(dt2)), "no address of the profile's windows is listed");
}

section("debug and get_config: one session never sees another's calls");
{
  await w.request("navigate", { url: "https://private-of-session-a.test/", tabId: 1 }, { session: "session-a", clientId: "21" });
  await w.request("get_page_text", { tabId: 99 }, { session: "session-a", clientId: "21" });
  const other = text(await w.request("debug", { limit: 1000 }, { session: "session-b", clientId: "22" }));
  ok(!other.includes("private-of-session-a") && !/tab=99/.test(other), "session-b sees none of session-a's calls, arguments or tab ids");
  ok(/Other sessions' calls and tabs are not shown/.test(other), "and the header says so");
  const own = text(await w.request("debug", { limit: 1000 }, { session: "session-a", clientId: "21" }));
  ok(own.includes("private-of-session-a"), "session-a sees its own");
  text(await w.request("debug", { clear: true, limit: 1 }, { session: "session-b", clientId: "22" }));
  ok(text(await w.request("debug", { limit: 1000 }, { session: "session-a", clientId: "21" })).includes("private-of-session-a"), "session-b's clear leaves session-a's events");
  text(await w.request("debug", { clear: true, limit: 1 }, { session: "session-a", clientId: "21" }));
  ok(!text(await w.request("debug", { limit: 1000 }, { session: "session-a", clientId: "21" })).includes("private-of-session-a"), "session-a's clear removes its own");
  familiar.core.settingsStore.byTab[99] = { humanize: true };
  const cfgB = JSON.parse(text(await w.request("get_config", {}, { session: "session-b", clientId: "22" })));
  ok(!("99" in cfgB.perTab), "get_config lists no per-tab settings of a tab the caller cannot see");
  delete familiar.core.settingsStore.byTab[99];
}

section("typing into a secret field: the debug log keeps only the length");
secretField.on = true;
await w.request("computer", { action: "type", tabId: 1, text: "hunter2" });
secretField.on = false;
await w.request("computer", { action: "type", tabId: 1, text: "Ada" });
{
  const log = text(await w.request("debug", { kind: "tool", limit: 50 }));
  ok(!log.includes("hunter2") && log.includes("(typed 7 characters, hidden)"), "the password is in no log line, its length is");
  ok(log.includes('"Ada"'), "ordinary typing is logged as before");
}

section("network capture: one record per request id");
await w.request("read_network_requests", { tabId: 1 });
chrome._events.debuggerEvent._emit({ tabId: 1 }, "Network.requestWillBeSent", { requestId: "r1", request: { url: "https://a.test/api", method: "POST" }, type: "Fetch" });
chrome._events.debuggerEvent._emit({ tabId: 1 }, "Network.responseReceived", { requestId: "r1", type: "Fetch", response: { url: "https://a.test/api", status: 201, statusText: "Created", mimeType: "application/json" } });
chrome._events.debuggerEvent._emit({ tabId: 1 }, "Network.responseReceived", { requestId: "r2", response: { url: "https://a.test/img", status: 200, mimeType: "image/png" } });
const recs = familiar.core.networkRequests.get(1);
ok(recs.length === 2, `two records for three events (${recs.length})`);
ok(recs[0].method === "POST" && recs[0].status === 201 && recs[0].mimeType === "application/json", "request and response merged");

section("the dispatcher");
r = await w.request("recording_ack", { recording_id: "rec_abc" });
ok(familiar.core.recorder.deliveredIds.has("rec_abc") && /rec_abc/.test(text(r)), "recording_ack marks delivery");
r = await w.request("valueOf", {});
ok(r.error === "Unknown tool: valueOf", "inherited names are unknown");

section("tabs_close_mcp (built-in)");
const close = familiar.original("tabs_close_mcp");
r = await close({});
ok(/^No tab to close:/.test(text(r)), "no id given");
r = await close({ tabId: 3 });
ok(/^No tab was closed: \[3\] not in the MCP group, so skipped/.test(text(r)) && chrome._state.tabs.has(3), "a tab outside the group is not closed");

done();
process.exit(process.exitCode || 0);
