// Settings page (extension/settings/agent.*): no HTML built from strings (R3),
// no runtime message listeners in the package (R2), and the page itself run
// against a stub document: it shows stored values, saves, applies the local
// model profile and refuses an out-of-range number.
import fs from "node:fs";
import path from "node:path";
import { ok, section, done } from "../_harness.mjs";
import { ROOT } from "../_extract.mjs";
import { mockChrome } from "../_mock-chrome.mjs";
import { SETTINGS, LOCAL_MODEL_PROFILE } from "../../extension/familiar/agent/settings.js";

const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const pageFiles = ["extension/settings/agent.js", "extension/settings/agent.html"];

section("R3: page scripts never build HTML from strings");
for (const f of pageFiles) {
  const src = read(f);
  const bad = ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "DOMParser", "createContextualFragment"].filter((n) => src.includes(n));
  ok(bad.length === 0, `${f}: none of the forbidden names (${bad.join(", ") || "clean"})`);
}
ok(!/<script>[^<]/.test(read("extension/settings/agent.html")) && !/\son[a-z]+=/.test(read("extension/settings/agent.html")), "no inline script or inline handler");
ok(/href="settings\.css"/.test(read("extension/settings/agent.html")) && /mountNav\("agent\.html"\)/.test(read("extension/settings/agent.js")), "links settings.css and calls mountNav");

section("R2: the package adds no runtime message or port listeners");
{
  const dir = path.join(ROOT, "extension/familiar/agent");
  const hits = fs.readdirSync(dir).filter((f) => /chrome\.runtime\.on(Message|Connect)/.test(fs.readFileSync(path.join(dir, f), "utf8")));
  ok(hits.length === 0, `no onMessage/onConnect listener in extension/familiar/agent (${hits.join(", ") || "none"})`);
}

section("no em dash in the package's files");
{
  const files = [
    ...fs.readdirSync(path.join(ROOT, "extension/familiar/agent")).map((f) => `extension/familiar/agent/${f}`),
    ...pageFiles,
    "host/tools/agent.js"
  ];
  const bad = files.filter((f) => read(f).includes("\u2014"));
  ok(bad.length === 0, `clean (${bad.join(", ") || "none"})`);
}

// --- a stub document, enough for agent.js and common.js -----------------------
class Node {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.listeners = {};
    this.attrs = {};
    this.className = "";
    this.textContent = "";
    this.value = "";
    this.checked = false;
    this.classList = { add: (c) => (this.className += ` ${c}`) };
  }
  appendChild(c) {
    this.children.push(c);
    return c;
  }
  insertBefore(c) {
    this.children.unshift(c);
    return c;
  }
  get firstChild() {
    return this.children[0] || null;
  }
  setAttribute(k, v) {
    this.attrs[k] = v;
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
  fire(type) {
    return this.listeners[type]({ preventDefault() {} });
  }
}
const byId = {};
for (const id of ["fields", "status", "form", "profile", "defaults", "save"]) byId[id] = new Node(id === "fields" ? "div" : "x");
const wrap = new Node("div");
globalThis.document = {
  getElementById: (id) => byId[id] || null,
  createElement: (tag) => {
    const n = new Node(tag);
    // remember every control by id once one is set
    return new Proxy(n, {
      set(t, k, v) {
        t[k] = v;
        if (k === "id") byId[v] = t;
        return true;
      }
    });
  },
  querySelector: (s) => (s === ".wrap" ? wrap : null),
  body: wrap
};
globalThis.fetch = async () => ({ ok: true });
const chrome = mockChrome({ local: { familiar_config_v1: { humanize: true, read_page_max_chars: 20000, js_dialogs: "bogus" } } });
globalThis.chrome = chrome;

await import("../../extension/settings/agent.js");

section("the page shows stored values and defaults");
ok(byId.f_read_page_max_chars.value === "20000", "stored value shown");
ok(byId.f_js_dialogs.value === "manual", "an invalid stored value shows the default");
ok(byId.f_page_text_include_hidden.checked === false, "boolean default");
ok(SETTINGS.every((s) => byId[`f_${s.key}`]), "a control for every setting");

section("save, profile, out of range, defaults");
byId.f_batch_max_images.value = "7";
await byId.form.fire("submit");
let stored = chrome.storage.local._data.familiar_config_v1;
ok(stored.batch_max_images === 7 && stored.read_page_max_chars === 20000 && stored.humanize === true, "saved as numbers, other keys kept");
ok(!("js_dialogs" in stored), "a value equal to the default is not stored");
await byId.profile.fire("click");
stored = chrome.storage.local._data.familiar_config_v1;
ok(Object.entries(LOCAL_MODEL_PROFILE).every(([k, v]) => stored[k] === v), "local model profile values stored");
byId.f_read_page_max_chars.value = "5";
await byId.form.fire("submit");
ok(chrome.storage.local._data.familiar_config_v1.read_page_max_chars === 12000 && /Not saved: read_page_max_chars/.test(byId.status.textContent), "out of range refused with a message");
await byId.defaults.fire("click");
stored = chrome.storage.local._data.familiar_config_v1;
ok(SETTINGS.every((s) => !(s.key in stored)) && stored.humanize === true, "defaults: only the package's keys removed");

done();
