// Input and captures on a background tab, through the REAL worker: the tab is
// selected in its own window when that hides none of the person's tabs, and
// left alone when the person's tab is showing (with a note naming the fix on
// Firefox; Chromium's focus emulation keeps such a tab's input working).
// Its window is never raised. After type and key, a page without the keyboard
// focus gets a note.
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";
import { bringTabForward } from "../../extension/familiar/agent-window.js";
import { forwardNote, focusNote, textLanded } from "../../extension/familiar/agent/tab-front.js";

const focus = { hasFocus: true };
// focusInfo answers, in order; empty: the page does not say (an older script).
const focusReplies = [];
const w = await bootWorker({
  tabs: [
    // window 7: the agent group's own tabs, tab 2 showing
    { id: 1, windowId: 7, url: "https://a.test/", groupId: 10 },
    { id: 2, windowId: 7, url: "https://b.test/", groupId: 10, active: true },
    // window 8: the person's tab showing, an agent tab behind it
    { id: 3, windowId: 8, url: "https://mine.test/", groupId: -1, active: true },
    { id: 4, windowId: 8, url: "https://c.test/", groupId: 10 },
    // window 9: the shared agent window, another group's tab showing
    { id: 5, windowId: 9, url: "https://d.test/", groupId: 10 },
    { id: 6, windowId: 9, url: "https://e.test/", groupId: 11, active: true },
    // window 12: minimized
    { id: 13, windowId: 12, url: "https://f.test/", groupId: 10, active: true }
  ],
  groups: [
    { id: 10, title: "MCP", windowId: 7 },
    { id: 11, title: "Other session", windowId: 9 }
  ],
  cdp: (tabId, method, params) => {
    if (method === "Runtime.evaluate" && /innerWidth/.test(params.expression || "")) return { result: { type: "string", value: "[1000,600,1,0,0]" } };
    if (method === "Page.captureScreenshot") return { data: "/9j/SHOT" };
    return {};
  },
  onTabMessage: (tabId, m) => {
    if (m.type === "pointInfo") return { result: { hit: { tag: "button", attrs: {}, cls: "", text: "Go", ref: null }, bare: false, deadLabel: false, viewport: [1000, 600] } };
    if (m.type === "fieldSecrecy") return { result: { secret: false, known: true } };
    if (m.type === "familiarFocusState") return { result: { visibility: "visible", hasFocus: focus.hasFocus } };
    if (m.type === "focusInfo" && focusReplies.length) return { result: focusReplies.shift() };
    return undefined;
  }
});
const chrome = w.chrome;
await chrome.storage.session.set({ familiar_agent_window: 9 });
await chrome.windows.update(12, { state: "minimized" });
const text = (r) => (r && r.content ? r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n") : JSON.stringify(r));
const calls = (name) => chrome._calls.filter((c) => c.name === name);
const selected = () => calls("tabs.update").filter((c) => c.args[1] && c.args[1].active === true).map((c) => c.args[0]);

section("bringTabForward on its own");
{
  ok((await bringTabForward(chrome, 2)).state === "shown", "the selected tab: shown, nothing done");
  chrome._reset();
  const r = await bringTabForward(chrome, 4);
  ok(r.state === "left" && selected().length === 0, "the person's tab showing: left alone");
  const m = await bringTabForward(chrome, 13);
  ok(m.state === "shown" && m.minimized === true, "a minimized window is reported");
  ok((await bringTabForward(chrome, 999)).state === "unknown", "a tab that is gone: unknown");
}

section("a click on a background tab whose window shows the same group: selected first");
chrome._reset();
let r = await w.request("computer", { action: "left_click", tabId: 1, coordinate: [100, 100] });
ok(selected().join() === "1", `tab 1 selected (${selected().join()})`);
ok(calls("windows.update").length === 0, "the window was not raised");
ok(/^Clicked at \(100, 100\)/.test(text(r)) && /Tab 1 was in the background; Familiar made it the selected tab of its window first/.test(text(r)), text(r));

section("Chromium, the person's tab is showing (the default session window): left alone, no advice");
chrome._reset();
r = await w.request("computer", { action: "left_click", tabId: 4, coordinate: [100, 100] });
ok(selected().length === 0 && calls("windows.update").length === 0, "nothing selected, nothing raised");
ok(/^Clicked at \(100, 100\)/.test(text(r)) && !/set_tab_focus/.test(text(r)) && !/background/.test(text(r)), `an ordinary click gets no set_tab_focus advice (${text(r)})`);
chrome._reset();
r = await w.request("computer", { action: "screenshot", tabId: 4 });
ok(selected().length === 0 && !/set_tab_focus|old frame/.test(text(r)) && r.content.some((c) => c.type === "image"), `a screenshot there: no advice either (${text(r)})`);
chrome._reset();
r = await w.request("computer", { action: "type", tabId: 4, text: "hi" });
ok(!/set_tab_focus/.test(text(r)), "typing there: no advice");

section("Firefox, the person's tab is showing: left alone, the fix in the result");
{
  const left = { state: "left" };
  const click = forwardNote(4, "left_click", left, { firefox: true });
  ok(/another tab, not one of this agent group, is showing, so Familiar left it there/.test(click) && /call set_tab_focus for tab 4/.test(click), click);
  ok(/captured from an old frame/.test(forwardNote(4, "screenshot", left, { firefox: true })), "a screenshot there says the image may be old");
  ok(forwardNote(4, "left_click", left) === "" && forwardNote(4, "screenshot", left, { firefox: false }) === "", "the same on Chromium: no note");
}

section("the shared agent window: selected even over another session's tab");
chrome._reset();
r = await w.request("computer", { action: "screenshot", tabId: 5 });
ok(selected().join() === "5" && calls("windows.update").length === 0, "tab 5 selected, window not raised");

section("type into a page without the keyboard focus: a note");
focus.hasFocus = false;
chrome._reset();
r = await w.request("computer", { action: "type", tabId: 2, text: "hello" });
// The page does not say what has focus, so the text is not verified and the
// note stays.
ok(/^Sent the keys for "hello"; not verified/.test(text(r)) && /did not have the keyboard focus/.test(text(r)) && /focus_window: true/.test(text(r)), text(r));
focus.hasFocus = true;
r = await w.request("computer", { action: "key", tabId: 2, text: "Return" });
ok(!/keyboard focus/.test(text(r)), "with focus: no note");

section("text that verifiably landed: no advice about the tab or the keyboard focus");
{
  // Firefox, the person's tab showing in front of tab 4, and the window without
  // the keyboard focus: the field read back holds the text, so "if it had no
  // effect" does not apply.
  chrome.debugger.firefox = true;
  focus.hasFocus = false;
  const field = { known: true, none: false, editable: true, desc: "<input#q>", secret: false, selected: 0 };
  focusReplies.push({ ...field, length: 0, count: 0 }, { ...field, length: 2, count: 1 });
  chrome._reset();
  r = await w.request("computer", { action: "type", tabId: 4, text: "hi" });
  ok(/^Typed "hi" into <input#q>/.test(text(r)) && !/set_tab_focus|keyboard focus/.test(text(r)), `landed: no advice (${text(r)})`);
  // insert_text goes through the same check.
  focusReplies.push({ ...field, length: 0, count: 0 }, { ...field, length: 2, count: 1 });
  r = await w.request("computer", { action: "insert_text", tabId: 4, text: "hi" });
  ok(/^Inserted 2 characters into <input#q>/.test(text(r)) && !/set_tab_focus|keyboard focus/.test(text(r)), `insert_text landed: no advice (${text(r)})`);

  section("type refused or not landing on a background tab: the error keeps the tab note");
  // Nothing takes text: type refuses, sends nothing, and the result still
  // names the hidden tab and the window without focus, the likely causes.
  focusReplies.push({ known: true, none: true, editable: false, desc: "" });
  r = await w.request("computer", { action: "type", tabId: 4, text: "hi" });
  ok(r.isError === true || /^Error: nothing was entered/.test(text(r)), `still an error (${text(r).split("\n")[0]})`);
  ok(/^Error: nothing was entered/.test(text(r)) && /call set_tab_focus for tab 4/.test(text(r)) && /did not have the keyboard focus/.test(text(r)), `refusal keeps both notes (${text(r)})`);
  // The field stays as it was: an error, with the same notes.
  focusReplies.push({ ...field, length: 3, count: 0 }, { ...field, length: 3, count: 0 });
  r = await w.request("computer", { action: "insert_text", tabId: 4, text: "hi" });
  ok(/^Error: the text did not land/.test(text(r)) && /call set_tab_focus for tab 4/.test(text(r)), `did not land: the note names the fix (${text(r)})`);
  // A refused click is not about the tab's place: no note there.
  ok(!/set_tab_focus/.test(forwardNote(4, "type", { state: "shown" }, { firefox: true })), "shown: nothing to fix");
  chrome.debugger.firefox = false;
  // Chromium: focus emulation keeps input working, so even a refusal gets no
  // set_tab_focus advice from the tab's place.
  focus.hasFocus = true;
  focusReplies.push({ known: true, none: true, editable: false, desc: "" });
  r = await w.request("computer", { action: "type", tabId: 4, text: "hi" });
  ok(/^Error: nothing was entered/.test(text(r)) && !/call set_tab_focus for tab 4/.test(text(r)), `Chromium refusal: no tab note (${text(r)})`);
  focusReplies.length = 0;
}

section("textLanded, pure");
ok(textLanded('Typed "hi" into <input#q>') && textLanded("Inserted 2 characters into <input#q>, without the system clipboard."), "landed");
ok(!textLanded('Sent the keys for "hi"; not verified: the page did not say what had focus.') && !textLanded('Typed "x" to <select>. It holds no text, so what the keys did cannot be read back: check it.'), "unverified and keys-only are not");
ok(!textLanded('Typed "x" into <div>. Note: the field grew from 0 to 3 characters, but does not hold the text exactly as sent'), "reworded is not");

section("actions that send no input are left alone");
chrome._reset();
r = await w.request("computer", { action: "wait", tabId: 4, duration: 0 });
ok(selected().length === 0 && !/background/.test(text(r)), "wait: nothing");

section("a tab outside the group is never touched");
chrome._reset();
r = await w.request("computer", { action: "left_click", tabId: 3, coordinate: [1, 1] });
ok(selected().length === 0 && /not in the MCP group/.test(text(r)), "refused as before, nothing selected");

section("notes, pure");
ok(forwardNote(1, "left_click", { state: "shown" }) === "", "shown: no note");
ok(/minimized/.test(forwardNote(1, "type", { state: "shown", minimized: true })), "minimized: a note");
ok(focusNote(1, { hasFocus: null }) === "" && focusNote(1, null) === "", "unknown focus: no note");

done();
process.exit(process.exitCode || 0);
