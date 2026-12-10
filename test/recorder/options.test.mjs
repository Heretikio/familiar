// The recorder options page (extension/recorder/options.js) against a small
// fake DOM and an in-memory IndexedDB: every id the script uses exists in
// options.html, recordings are listed with the parts our "Save as shortcut"
// needs, the key is validated before it is saved, and the modal works.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";
import { mockChrome } from "../_mock-chrome.mjs";
import { fakeIndexedDB } from "./_fake-idb.mjs";
import * as idb from "../../extension/recorder/db.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HTML = fs.readFileSync(path.join(ROOT, "extension/recorder/options.html"), "utf-8");
const JS = fs.readFileSync(path.join(ROOT, "extension/recorder/options.js"), "utf-8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

section("markup");
const htmlIds = new Set([...HTML.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
const used = [...new Set([...JS.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]))];
const missing = used.filter((id) => !htmlIds.has(id));
ok(used.length > 10 && missing.length === 0, `every id options.js uses is in options.html (${missing.join(", ") || "all found"})`);
for (const id of ["tBase", "tModel", "tRequireKey", "tWarn", "tSave", "tReset", "tStatus", "tab-audits", "tab-recordings", "pane-audits", "pane-recordings", "auditRefresh", "auditRemove", "auditDetail", "timeline", "segTitle", "segUrl", "segBadge", "player", "transport", "playBtn", "tNow", "scrub", "tTotal", "nowTab", "auditList", "modal", "modalBody", "sessions"])
  ok(htmlIds.has(id), `options.html has #${id}`);
ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(HTML) && !/\son[a-z]+\s*=/.test(HTML), "no inline script or inline handlers");
ok(/<script src="\.\.\/vendor\/rrweb-player\.umd\.min\.js"><\/script>\s*<script type="module" src="options\.js"><\/script>/.test(HTML), "rrweb player loads before options.js");
ok(/href="\.\.\/settings\/index\.html"/.test(HTML), "links to the settings hub");

// ---- fake DOM -----------------------------------------------------------------------
class Node {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.nodeType = 1;
    this.children = [];
    this.parentNode = null;
    this.attrs = {};
    this.dataset = {};
    this.listeners = {};
    this.hidden = false;
    this.className = "";
    this.value = "";
    this.type = "";
    this.title = "";
    this.src = "";
    this.disabled = false;
    this._text = "";
  }
  get firstChild() {
    return this.children[0] || null;
  }
  appendChild(c) {
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  removeChild(c) {
    this.children.splice(this.children.indexOf(c), 1);
    return c;
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v);
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === "id") byId.set(v, this);
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  addEventListener(t, fn) {
    (this.listeners[t] = this.listeners[t] || []).push(fn);
  }
  dispatch(t, ev = {}) {
    for (const fn of this.listeners[t] || []) fn({ preventDefault() {}, stopPropagation() {}, ...ev });
  }
  all() {
    return [this, ...this.children.flatMap((c) => (c.all ? c.all() : []))];
  }
  querySelector(sel) {
    const cls = sel.replace(/^\./, "");
    return this.all().find((n) => n !== this && String(n.className).split(/\s+/).includes(cls)) || null;
  }
  getContext() {
    return new Proxy({}, { get: () => () => {} });
  }
}
const byId = new Map();
for (const id of htmlIds) {
  const n = new Node("div");
  n.attrs.id = id;
  byId.set(id, n);
}
byId.get("tRequireKey").checked = true;
byId.get("modal").hidden = true;
const closers = [new Node("div"), new Node("button")];
const docListeners = {};
globalThis.document = {
  getElementById: (id) => byId.get(id) || null,
  createElement: (t) => new Node(t),
  createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
  querySelectorAll: (sel) => (sel === "#modal [data-close]" ? closers : []),
  addEventListener: (t, fn) => (docListeners[t] = docListeners[t] || []).push(fn)
};
globalThis.Image = class {
  set src(v) {
    setTimeout(() => this.onload && this.onload(), 0);
  }
};
let clip = null;
Object.defineProperty(globalThis, "navigator", {
  value: { permissions: { query: async () => ({ state: "granted" }) }, clipboard: { writeText: async (t) => (clip = t) }, mediaDevices: {} },
  configurable: true
});
const opened = [];
globalThis.window = { open: (u) => opened.push(u) };

const chrome = mockChrome({ local: { openai_api_key: "sk-stored" } });
globalThis.chrome = chrome;
globalThis.indexedDB = fakeIndexedDB();
const calls = [];
globalThis.fetch = async (url, init) => {
  calls.push({ url, init });
  const good = init.headers.Authorization === "Bearer sk-good";
  return { ok: good, status: good ? 200 : 401, json: async () => ({}), text: async () => (good ? "{}" : '{"error":"bad"}') };
};

// One stored recording.
const d = await idb.openDb();
await idb.put(d, "sessions", {
  recording_id: "rec_opt00001",
  started_at: 1000,
  ended_at: 31000,
  url0: "https://shop.test/",
  events: 2,
  utterances: 1,
  transcriptStatus: "partial: 1/2 audio segments could not be transcribed (first error: timeout)",
  clipStarts: [{ index: 0, beganAt: 900 }],
  path: "/cfg/recordings/rec_opt00001",
  audio: new Blob([new Uint8Array(4)], { type: "audio/webm" }),
  images: [{ t: 100, ref: "images/00001.jpg", dataUrl: "data:image/jpeg;base64,AA", w: 384, h: 240, vw: 1280, vh: 800 }],
  trace: {
    schema: "v0",
    recording_id: "rec_opt00001",
    started_at: 1000,
    ended_at: 31000,
    url0: "https://shop.test/",
    behavior: [
      { t: 200, tab: 1, frame: 0, action: "left_click", anchor: { name: "Buy" }, command: { tool: "computer", input: { action: "left_click", coordinate: [10, 10] } } },
      { t: 900, tab: 1, frame: 0, action: "left_click_drag", inferred: true, command: { tool: "computer", input: { action: "left_click_drag", start_coordinate: [1, 1], coordinate: [50, 50] } } }
    ],
    cursor: [{ t: 100, x: 1, y: 1 }, { t: 150, x: 5, y: 5 }],
    images: [{ t: 100, ref: "images/00001.jpg", w: 384, h: 240, vw: 1280, vh: 800 }],
    cognitive: [{ t: 0, end: 800, text: "buying <b>boots</b>" }],
    transcript_status: "partial: 1/2 audio segments could not be transcribed (first error: timeout)",
    transcript_segments: []
  }
});

await import("../../extension/recorder/options.js");
await sleep(60);

section("page start-up");
ok(byId.get("key").value === "sk-stored", "the stored key fills the field");
ok(byId.get("pane-recordings").hidden === false && byId.get("pane-audits").hidden === true && byId.get("tab-recordings").getAttribute("aria-selected") === "true", "Recordings selected by default");
byId.get("tab-audits").dispatch("click");
ok(byId.get("pane-audits").hidden === false && byId.get("pane-recordings").hidden === true, "the Audits tab switches panes");
byId.get("tab-recordings").dispatch("click");
ok(/Allowed/.test(byId.get("micState").textContent), "microphone state shown");

section("recording list");
const sessions = byId.get("sessions");
const sess = sessions.children.find((c) => c.className === "sess");
ok(sess && sess.tagName === "DETAILS", "a .sess element per recording");
const text = sess.textContent;
ok(text.includes("rec_opt00001") && text.includes("shop.test") && text.includes("30s") && text.includes("1 frames"), "summary line: id, host, duration, frames");
ok(text.includes("buying <b>boots</b>"), "narration shown as text, not markup");
ok(/Narration partial: 1\/2/.test(text) && /audio\//.test(text), "warning block for an incomplete transcript");
const row = sess.querySelector(".pathrow");
ok(row && row.textContent.includes("/cfg/recordings/rec_opt00001"), "pathrow holds the path");
const copy = row.children.find((c) => String(c.className).includes("copy-ref"));
const saveSc = row.children.find((c) => c.className === "save-sc");
ok(copy && copy.dataset.id === "rec_opt00001" && copy.dataset.path === "/cfg/recordings/rec_opt00001", "Copy reference carries id and path");
ok(saveSc, "Save as shortcut button added to the pathrow");
copy.dispatch("click");
await sleep(10);
ok(clip && clip.includes("/cfg/recordings/rec_opt00001") && /Caution/.test(clip), "Copy reference writes the reference text, with the warning");
saveSc.dispatch("click");
ok(opened[0] && opened[0].startsWith("../settings/shortcuts.html#new="), "Save as shortcut opens a draft");
ok(sess.all().some((n) => n.tagName === "AUDIO"), "an audio player for the stored audio");

section("timeline and modal");
const items = sess.all().filter((n) => String(n.className).includes("item"));
ok(items.length === 4, `two marks, one gesture, one utterance (${items.length})`);
const mark = items.find((n) => String(n.className).includes("mark") && n.textContent.includes("left_click "));
ok(mark && mark.textContent.startsWith("0.2s left_click") && mark.textContent.includes("Buy"), "mark label: time, action, name");
ok(items.some((n) => String(n.className).includes("inferred")), "inferred marks styled apart");
mark.dispatch("click");
ok(byId.get("modal").hidden === false && byId.get("modalBody").textContent.includes("left_click"), "clicking a mark opens the modal");
for (const fn of docListeners.keydown || []) fn({ key: "Escape" });
ok(byId.get("modal").hidden === true, "Escape closes it");
items.find((n) => String(n.className).includes("utter")).dispatch("click");
ok(byId.get("modalBody").textContent.includes("buying <b>boots</b>"), "utterance modal shows the text");
closers[1].dispatch("click");
ok(byId.get("modal").hidden === true, "the close button closes it");

section("API key save");
byId.get("key").value = "sk-bad";
byId.get("save").dispatch("click");
await sleep(20);
ok(/Not saved/.test(byId.get("keyState").textContent) && (await chrome.storage.local.get("openai_api_key")).openai_api_key === "sk-stored", "an invalid key is not stored");
byId.get("key").value = "sk-good";
byId.get("save").dispatch("click");
await sleep(20);
ok(/Saved/.test(byId.get("keyState").textContent) && (await chrome.storage.local.get("openai_api_key")).openai_api_key === "sk-good", "a valid key is stored after the probe");
ok(calls.some((c) => c.url === "https://api.openai.com/v1/audio/transcriptions"), "the probe used the stored endpoint (default OpenAI)");

done();
process.exit();
