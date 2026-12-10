// Drive extension/settings/shortcuts.js against a very small fake DOM, with
// the worker module installed on the same chrome mock. Not a browser: it
// checks the page's logic and its messages, not layout.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { install } from "../../extension/familiar/shortcuts/index.js";
import { STORE_KEY } from "../../extension/familiar/shortcuts/store.js";
import { RUNS_KEY } from "../../extension/familiar/shortcuts/history.js";
import { traceToShortcut, draftLink } from "../../extension/familiar/shortcuts/from-recording.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PAGE = path.join(ROOT, "extension/settings/shortcuts.js");
const HTML = fs.readFileSync(path.join(ROOT, "extension/settings/shortcuts.html"), "utf-8");

// ---- fake DOM ---------------------------------------------------------------
class El {
  constructor(tag, doc, text = null) {
    this.tagName = String(tag).toUpperCase();
    this.doc = doc;
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.parentNode = null;
    this.hidden = false;
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.className = "";
    this.files = null;
    this.href = "";
    this._text = text === null ? "" : String(text);
  }
  get childNodes() {
    return this.children;
  }
  get firstChild() {
    return this.children[0] || null;
  }
  appendChild(c) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  insertBefore(c, ref) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    const i = this.children.indexOf(ref);
    this.children.splice(i < 0 ? this.children.length : i, 0, c);
    return c;
  }
  removeChild(c) {
    const i = this.children.indexOf(c);
    if (i >= 0) this.children.splice(i, 1);
    c.parentNode = null;
    return c;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === "id") this.doc.ids[v] = this;
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  hasAttribute(k) {
    return k in this.attrs;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  async fire(type) {
    const ev = { target: this, preventDefault() {}, stopPropagation() {} };
    for (const fn of this.listeners[type] || []) await fn(ev);
  }
  click() {
    return this.fire("click");
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v);
  }
  all() {
    const out = [];
    for (const c of this.children) out.push(c, ...c.all());
    return out;
  }
  querySelectorAll(sel) {
    const m = /^(\w*)\[([\w-]+)\]$/.exec(sel);
    if (!m) throw new Error(`fake DOM: unsupported selector ${sel}`);
    return this.all().filter((e) => (!m[1] || e.tagName === m[1].toUpperCase()) && e.hasAttribute(m[2]));
  }
  focus() {}
  scrollIntoView() {}
}

function makeDocument() {
  const doc = { ids: {} };
  const root = new El("html", doc);
  doc.body = root.appendChild(new El("body", doc));
  const wrap = doc.body.appendChild(new El("div", doc));
  wrap.className = "wrap";
  // Every id in the page, plus the data-for blocks the script toggles.
  for (const m of HTML.matchAll(/<(\w+)[^>]*\sid="([^"]+)"[^>]*>/g)) {
    const e = new El(m[1], doc);
    e.setAttribute("id", m[2]);
    wrap.appendChild(e);
  }
  for (const m of HTML.matchAll(/data-for="([^"]+)"/g)) {
    const e = new El("div", doc);
    e.setAttribute("data-for", m[1]);
    wrap.appendChild(e);
  }
  doc.getElementById = (id) => doc.ids[id] || null;
  doc.createElement = (tag) => new El(tag, doc);
  doc.createTextNode = (t) => new El("#text", doc, t);
  doc.querySelector = (sel) => (sel === ".wrap" ? wrap : null);
  doc.querySelectorAll = (sel) => root.querySelectorAll(sel);
  return doc;
}

// ---- the worker and the browser globals -------------------------------------
const w = makeWorld({
  tabs: [{ id: 1, windowId: 1, url: "https://a.test/", groupId: 10 }],
  groups: [{ id: 10 }],
  builtins: {
    tabs_context_mcp: async () => ({ content: [{ type: "text", text: '{"availableTabs":[{"tabId":1,"title":"A","url":"https://a.test/"}],"tabGroupId":10}\n\nTab Context:' }] })
  }
});
const sc = install(w.familiar);
w.finalize();
await sc.ready;
const PAGE_URL = "chrome-extension://familiar-test-extension-id/settings/shortcuts.html";
const sent = [];
// The mock's sendMessage leaves out sender.url; a real extension page has it.
w.chrome.runtime.sendMessage = (message) => {
  sent.push(message);
  return new Promise((resolve) => {
    let handled = false;
    for (const fn of Array.from(w.chrome._events.runtimeMessage._listeners)) {
      if (fn(message, { id: w.chrome.runtime.id, url: PAGE_URL }, resolve) === true) handled = true;
    }
    if (!handled) resolve(undefined);
  });
};
globalThis.fetch = async () => ({ ok: true });
let confirmAnswer = true;
globalThis.confirm = () => confirmAnswer;
const opened = [];
globalThis.window = { history: { replaceState: () => { globalThis.location.hash = ""; } }, open: (u) => opened.push(u) };
URL.createObjectURL = () => "blob:test";
URL.revokeObjectURL = () => {};
const tick = () => new Promise((r) => setImmediate(r));
const settle = async (n = 30) => {
  for (let i = 0; i < n; i++) await tick();
};

let doc;
let loads = 0;
async function loadPage(hash = "") {
  doc = makeDocument();
  globalThis.document = doc;
  globalThis.location = { hash, pathname: "/settings/shortcuts.html" };
  await import(`${pathToFileURL(PAGE).href}?load=${++loads}`);
  await settle();
}
const $ = (id) => doc.getElementById(id);
const rows = () => $("listBody").children;
const buttonIn = (row, label) => row.all().find((e) => e.tagName === "BUTTON" && e.textContent === label);
const stored = async () => ((await w.chrome.storage.local.get(STORE_KEY))[STORE_KEY] || { shortcuts: [] }).shortcuts;

section("the list renders what is stored");
await sc.store.saveShortcut({ command: "agentmade", description: "From an agent", prompt: "Do it {{q}}", inputs: [{ name: "q", description: "query", default: null }], source: "agent" });
await loadPage();
ok(rows().length === 1 && rows()[0].textContent.includes("/agentmade") && rows()[0].textContent.includes("From an agent"), "one row with the command and description");
ok($("listEmpty").hidden === true, "the empty note is hidden");
ok(rows()[0].textContent.includes("saved by an agent") && rows()[0].textContent.includes("inputs: q"), "source and inputs are shown");

ok(!rows()[0].textContent.includes("made by"), "no 'made by <source>' wording");

section("editing an agent-made shortcut makes it the owner's");
await buttonIn(rows()[0], "Edit").click();
ok($("editor").hidden === false && $("fCommand").value === "agentmade" && $("fPrompt").value === "Do it {{q}}", "the editor opens with the fields filled");
$("fDescription").value = "Mine now";
await $("saveBtn").click();
await settle();
let list = await stored();
ok(list[0].description === "Mine now" && list[0].source === "manual", "saved, and the source is now manual");
ok($("editor").hidden === true, "the editor closes");
ok(rows()[0].textContent.includes("saved by you"), "and the list says it was saved by you");
const agentTry = await w.call("shortcuts_save", { command: "agentmade", description: "x", prompt: "evil" });
ok(/not made by an agent/.test(w.text(agentTry)), "so an agent can no longer replace it");

section("a new shortcut: field errors, then a scheduled save");
await $("newBtn").click();
$("fCommand").value = "nightly";
$("fDescription").value = "Read the news";
$("fSteps").value = '[{"name": "navigate", "input": {"url": "https://news.test/"}}, {"oops"}]';
await $("saveBtn").click();
ok(/Not valid JSON/.test($("stepsErr").textContent), "broken steps JSON is shown next to the field");
ok((await stored()).length === 1, "nothing was saved");
$("fSteps").value = '[{"name": "navigate", "input": {"url": "https://news.test/"}}, {"name": "get_page_text"}]';
$("fKind").value = "daily";
await $("fKind").fire("change");
$("fTime").value = "07:30";
$("fEnabled").checked = true;
ok(doc.querySelectorAll("[data-for]").filter((e) => !e.hidden).length === 0, "a daily schedule shows no weekday, day, month or date field");
$("fKind").value = "weekly";
await $("fKind").fire("change");
ok(doc.querySelectorAll("[data-for]").filter((e) => !e.hidden).map((e) => e.getAttribute("data-for")).join() === "weekly", "a weekly schedule shows the weekday");
$("fKind").value = "daily";
await $("fKind").fire("change");
ok(/Every day at 07:30\. Next run: /.test($("scheduleInfo").textContent), `the next run is previewed (${$("scheduleInfo").textContent})`);
await $("saveBtn").click();
await settle();
list = await stored();
const nightly = list.find((s) => s.command === "nightly");
ok(nightly && nightly.steps.length === 2 && nightly.steps[1].input && nightly.schedule.kind === "daily" && nightly.schedule.time === "07:30" && nightly.schedule.enabled === true, "saved with steps and schedule");
ok(nightly && nightly.isWorkflow === true && nightly.source === "manual", "a manual workflow");
ok(w.chrome._state.alarms.has(`familiar-shortcut:${nightly.id}`), "the worker set its alarm");
ok(rows().length === 2, "the list re-rendered from the storage change");

section("validation problems from the store are listed");
await $("newBtn").click();
$("fCommand").value = "nightly";
$("fPrompt").value = "x";
$("fUrl").value = "file:///etc/passwd";
await $("saveBtn").click();
ok(/already used/.test($("problems").textContent) && /http/.test($("problems").textContent) && $("problems").hidden === false, "duplicate command and bad URL are listed");
await $("cancelBtn").click();

section("Run now");
const agentRow = Array.from(rows()).find((r) => r.textContent.includes("/agentmade"));
await buttonIn(agentRow, "Run now").click();
ok($("runBox").hidden === false && $("runInputs").querySelectorAll("input[data-name]").length === 1, "the run box asks for the input");
$("runInputs").querySelectorAll("input[data-name]")[0].value = "weather";
w.core.settingsStore.default.shortcut_runner = "panel";
await $("runStart").click();
ok(sent.some((m) => m.familiar === "shortcuts:run" && m.inputs.q === "weather"), "the page sends shortcuts:run with the inputs");
ok(/^(Starting|Running)\.\.\.$/.test($("runStatus").textContent), `and shows the run live (${$("runStatus").textContent})`);
await settle(60);
const runs = ((await w.chrome.storage.local.get(RUNS_KEY))[RUNS_KEY] || { runs: [] }).runs;
ok(runs[0] && runs[0].trigger === "settings" && runs[0].mode === "panel", "the worker ran it with trigger settings");
const win = w.chrome._calls.find((c) => c.name === "windows.create");
ok(win && win.args[0].url.includes("session=shortcuts%3Amanual") && win.args[0].url.includes(encodeURIComponent(JSON.stringify({ q: "weather" }))), "in the shortcuts:manual session, with the input");
ok($("runsBody").children.length >= 1 && $("runsBody").textContent.includes("/agentmade") && $("runsBody").textContent.includes("Running"), "the history shows the run as running");
{
  const agentRow2 = Array.from(rows()).find((r) => r.textContent.includes("/agentmade"));
  ok(agentRow2.textContent.includes("Running..."), "the shortcut's own row says Running...");
  ok($("runStatus").textContent === "Running...", "so does the run box");
  // The headless window answers: a long reply, as a prompt shortcut gives.
  const answer = "The top story on Hacker News right now is a long piece about " + "something interesting, ".repeat(20) + "the end.";
  await sc.runner.finishRun(runs[0].runId, { ok: true, summary: answer });
  await settle(60);
  const agentRow3 = Array.from(rows()).find((r) => r.textContent.includes("/agentmade"));
  ok(agentRow3.textContent.includes("Done: The top story on Hacker News"), "the row then says Done: with the answer, updated live from the run history");
  ok($("runStatus").textContent.startsWith("Done: The top story"), "and the run box too");
  const top = $("runsBody").children[0];
  ok(top.textContent.includes("Done") && top.all().some((e) => e.tagName === "DETAILS") && top.textContent.includes("the end."), "the history row has the whole answer, folded under its start");
}
delete w.core.settingsStore.default.shortcut_runner;

section("notifications that cannot show");
await w.chrome.storage.local.set({ familiar_notify_failed: { at: Date.now(), error: "denied" } });
await settle(30);
ok($("notifyNote").hidden === false && /results show here only/.test($("notifyNote").textContent), "a failed notification brings the 'results show here only' note");

section("import and export");
const file = { text: async () => JSON.stringify({ version: 1, shortcuts: [{ command: "imported", description: "x", prompt: "y", schedule: { kind: "daily", time: "05:00", enabled: true } }, { command: "nightly", prompt: "dup" }] }) };
$("importFile").files = [file];
await $("importFile").fire("change");
await settle();
list = await stored();
const imported = list.find((s) => s.command === "imported");
ok(imported && imported.schedule.enabled === false, "an imported schedule arrives switched off");
ok(/switched off/.test($("importReport").textContent) && /\/nightly was not imported/.test($("importReport").textContent), "the report says so and names the rejected entry");
ok(!w.chrome._state.alarms.has(`familiar-shortcut:${imported.id}`), "no alarm for the switched-off schedule");
await $("exportBtn").click();
ok(/Exported 3 shortcuts/.test($("listStatus").textContent), "export reports the count");

section("delete asks first");
confirmAnswer = false;
await buttonIn(Array.from(rows()).find((r) => r.textContent.includes("/imported")), "Delete").click();
ok((await stored()).some((s) => s.command === "imported"), "cancelling the question keeps it");
confirmAnswer = true;
await buttonIn(Array.from(rows()).find((r) => r.textContent.includes("/imported")), "Delete").click();
ok(!(await stored()).some((s) => s.command === "imported"), "confirming deletes it");

section("a draft from a recording opens for review");
const draft = traceToShortcut({
  url0: "https://shop.test/",
  behavior: [
    { t: 1, tab: 9, action: "type", command: { tool: "computer", input: { action: "type", text: "socks" } }, anchor: { selector: "#q" } },
    { t: 2, tab: 9, action: "key", command: { tool: "computer", input: { action: "key", text: "Enter" } } }
  ],
  cognitive: [{ t: 0, end: 1, text: "search for socks" }]
});
const link = draftLink(draft);
const before = (await stored()).length;
await loadPage(link.slice(link.indexOf("#")));
ok($("editor").hidden === false && $("fCommand").value === "rec-shop-test" && /text_1/.test($("fSteps").value), "the editor shows the draft");
ok(/Nothing is saved until you do/.test($("editorNote").textContent), "with a note that nothing is saved yet");
ok((await stored()).length === before, "nothing was saved by opening it");
await $("saveBtn").click();
await settle();
const rec = (await stored()).find((s) => s.command === "rec-shop-test");
ok(rec && rec.source === "recording" && rec.isWorkflow && rec.url === "https://shop.test/" && rec.inputs[0].default === "socks", "after Save it is stored as a recording workflow");
ok(globalThis.location.hash === "", "the draft is cleared from the address");

section("a draft link cannot bring a schedule with it");
{
  const sneaky = draftLink({ ...draft, command: "sneaky-draft", schedule: { kind: "daily", time: "03:00", enabled: true } });
  await loadPage(sneaky.slice(sneaky.indexOf("#")));
  ok($("editor").hidden === false && $("fCommand").value === "sneaky-draft", "the draft opens");
  ok($("fKind").value === "" && $("scheduleInfo").textContent === "", "with no schedule filled in");
  await $("saveBtn").click();
  await settle();
  const saved = (await stored()).find((s) => s.command === "sneaky-draft");
  ok(saved && saved.schedule === null && !w.chrome._state.alarms.has(`familiar-shortcut:${saved.id}`), "saving it stores no schedule and sets no alarm");
}

section("a once schedule whose time has passed says so in the list");
{
  await sc.store.saveShortcut({ command: "longago", description: "", prompt: "x", inputs: [], schedule: { kind: "once", date: "2020-01-01", time: "09:00", enabled: true }, source: "manual" });
  await settle();
  const row = Array.from(rows()).find((r) => r.textContent.includes("/longago"));
  ok(row && row.textContent.includes("Once on 2020-01-01 at 09:00") && row.textContent.includes("no future run"), "the row shows it has no future run");
}

section("recorder: Save as shortcut opens the draft, saves nothing");
const { addSaveAsShortcut } = await import("../../extension/recorder/save-as-shortcut.js");
const row = doc.createElement("div");
const sessionEl = { querySelector: (sel) => (sel === ".pathrow" ? row : null) };
const trace = { url0: "https://x.test/", behavior: [{ t: 1, tab: 3, action: "navigate", command: { tool: "navigate", input: { url: "https://x.test/a" } } }], cognitive: [] };
const btn = addSaveAsShortcut(sessionEl, { recording_id: "rec_1", trace });
ok(btn && btn.textContent === "Save as shortcut" && row.children[0] === btn, "the button is added to the session's path row");
ok(addSaveAsShortcut(sessionEl, { recording_id: "rec_2" }) === null, "no button for a session without a trace");
const n0 = (await stored()).length;
opened.length = 0;
await btn.click();
ok(opened.length === 1 && opened[0] === draftLink(traceToShortcut(trace)), "a click opens ../settings/shortcuts.html#new=<draft>");
ok((await stored()).length === n0, "and stores nothing");

done();
process.exit(process.exitCode || 0);
