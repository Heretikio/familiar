// Smoke test of the settings page script (extension/settings/llm.js) on a
// tiny fake DOM: fields load, a bad URL is refused, the key is never shown,
// Remove key, Reset, Test connection and Open side panel work.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";
import { mockChrome } from "../_mock-chrome.mjs";
import { fakeFetch, response, tick } from "./_util.mjs";
import { fakeDocument } from "./_fake-dom.mjs";
import { LLM_KEY } from "../../extension/sidepanel/llm-config.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const KEY = "sk-settings-SECRET-7";
const errors = [];
process.on("unhandledRejection", (e) => errors.push(String(e && e.stack ? e.stack : e)));

const chrome = mockChrome({ tabs: [{ id: 1, windowId: 3, url: "chrome-extension://familiar-test-extension-id/settings/llm.html" }] });
globalThis.chrome = chrome;
let wantsKey = false;
let refuseAll = false;
const fetchFn = fakeFetch((req) => {
  if (refuseAll) return response(401, { error: "bad key" });
  if (wantsKey && !(req.init.headers && req.init.headers.Authorization)) return response(401, { error: "unauthorized" });
  if (req.init.method === "HEAD") return response(200, "");
  if (req.url.endsWith("/models")) return response(200, { data: [{ id: "local-model" }, { id: "llama" }] });
  return response(404, "nope");
});
globalThis.fetch = fetchFn;
globalThis.document = fakeDocument(fs.readFileSync(path.join(ROOT, "extension/settings/llm.html"), "utf-8"));
globalThis.window = {};

const $ = (id) => document.getElementById(id);
async function until(cond, ms = 2000) {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < ms) await tick(5);
  return cond();
}
const stored = () => chrome.storage.local._data[LLM_KEY];

await import("../../extension/settings/llm.js");
await until(() => $("baseUrl").value !== "");

section("defaults load into the form");
ok($("baseUrl").value === "http://127.0.0.1:8080/v1" && $("model").value === "local-model", "base URL and model");
ok($("maxSteps").value === "30" && $("contextTokens").value === "32768" && $("toolMode").value === "auto" && $("saveHistory").checked === true && $("vision").checked === false, "the other fields");
ok($("key-state").textContent === "not set" && $("remove-key").disabled, "key not set");

section("the step limit is a slider that saves itself");
ok($("maxSteps").tagName === "INPUT" && $("maxSteps").type === "range", "a range input");
const markup = fs.readFileSync(path.join(ROOT, "extension/settings/llm.html"), "utf-8");
ok(/id="maxSteps"[^>]*type="range"|type="range"[^>]*id="maxSteps"/.test(markup) && /min="0" max="1000"/.test(markup), "0 to 1000");
ok($("maxSteps-out").textContent === "30 tool calls per message", `the label shows the count (${$("maxSteps-out").textContent})`);
$("maxSteps").value = "0";
$("maxSteps").dispatch("input");
await until(() => stored() && stored().maxSteps === 0);
ok($("maxSteps-out").textContent === "no limit", "0 is labelled no limit");
await until(() => /no step limit/.test($("save-status").textContent));
ok(/no step limit/.test($("save-status").textContent), "and it says it saved that");
$("maxSteps").value = "250";
$("maxSteps").dispatch("input");
await until(() => stored() && stored().maxSteps === 250);
ok($("maxSteps-out").textContent === "250 tool calls per message" && /250 steps/.test($("save-status").textContent), "a drag saves its value and says so");

section("save, and the key is never shown");
$("baseUrl").value = "http://10.0.0.50:8080/v1/";
$("model").value = "local-model-big";
$("apiKey").value = KEY;
$("apiKey").dispatch("input");
ok(!$("key-warning").hidden && $("key-warning").textContent === "The key is sent unencrypted to 10.0.0.50:8080.", "warning for a key over http to a LAN host");
$("llm-form").dispatch("submit");
await until(() => stored() && stored().apiKey === KEY);
ok(stored().baseUrl === "http://10.0.0.50:8080/v1" && stored().model === "local-model-big" && stored().apiKey === KEY, "saved to familiar_llm_v1");
ok($("apiKey").value === "" && $("key-state").textContent === "set", "the key field is emptied and shows 'set'");
ok(!JSON.stringify(document.body.allText()).includes(KEY), "the key appears nowhere on the page");

section("a bad URL is refused");
$("baseUrl").value = "ftp://example.test/v1";
$("llm-form").dispatch("submit");
await tick(10);
ok(stored().baseUrl === "http://10.0.0.50:8080/v1" && /http:\/\/ or https:\/\//.test($("save-status").textContent), "refused with a message, nothing saved");
$("baseUrl").value = "http://me:pw@example.test/v1";
$("llm-form").dispatch("submit");
await tick(10);
ok(stored().baseUrl === "http://10.0.0.50:8080/v1" && /user name or password/.test($("save-status").textContent), "credentials in the URL refused");
$("baseUrl").value = "http://10.0.0.50:8080/v1";

section("Test connection");
$("test").dispatch("click");
await until(() => /Reachable/.test($("test-status").textContent));
ok(/Reachable\. 2 model\(s\)/.test($("test-status").textContent) && $("test-models").allText().includes("llama"), "lists the model ids");
const req = fetchFn.requests.find((r) => r.url.endsWith("/models"));
ok(req && req.url === "http://10.0.0.50:8080/v1/models" && req.init.headers.Authorization === `Bearer ${KEY}`, "asks {base}/models with the stored key");
ok(req.init.credentials === "omit", "with credentials omitted, so a 401 cannot raise the browser's login box");

section("Remove key, Reset, Open side panel, Clear history");
$("remove-key").dispatch("click");
await until(() => stored().apiKey === "");
ok(stored().apiKey === "" && $("key-state").textContent === "not set", "Remove key");
$("maxSteps").value = "7";
$("llm-form").dispatch("submit");
await until(() => stored().maxSteps === 7);
$("reset").dispatch("click");
await until(() => stored().maxSteps === 30);
ok(stored().maxSteps === 30 && stored().baseUrl === "http://127.0.0.1:8080/v1" && $("baseUrl").value === "http://127.0.0.1:8080/v1", "Reset restores the defaults");
chrome._reset();
$("open-panel").dispatch("click");
ok(chrome._calls.some((c) => c.name === "sidePanel.open" && c.args[0].windowId !== undefined), "Open side panel calls sidePanel.open with the window");
chrome.storage.local._data.familiar_panel_v1 = { version: 1, conversations: [{ id: "x" }] };
$("clear-history").dispatch("click");
await until(() => chrome.storage.local._data.familiar_panel_v1 === undefined);
ok(chrome.storage.local._data.familiar_panel_v1 === undefined, "Clear saved conversations");

section("Test connection with no key, against an endpoint that wants one");
$("remove-key").dispatch("click");
await until(() => stored().apiKey === "");
wantsKey = true;
$("test-status").textContent = "";
$("test").dispatch("click");
await until(() => /key/i.test($("test-status").textContent));
ok($("test-status").textContent === "Needs a key: the endpoint answered that it wants one. Enter the key above, press Save, then test again.", `reports "needs a key" (${$("test-status").textContent})`);
const last = fetchFn.requests[fetchFn.requests.length - 1];
ok(last.init.credentials === "omit" && !last.init.headers.Authorization, "the probe went out without a key and without browser credentials");
$("apiKey").value = KEY;
$("test").dispatch("click");
await until(() => /Reachable/.test($("test-status").textContent));
ok(/Reachable/.test($("test-status").textContent) && fetchFn.requests[fetchFn.requests.length - 1].init.headers.Authorization === `Bearer ${KEY}`, "a typed key is used for the test before it is saved");
wantsKey = false;

section("a refused key: the one typed, or the saved one");
refuseAll = true;
$("apiKey").value = "sk-typed-only";
$("test").dispatch("click");
await until(() => /did not accept/.test($("test-status").textContent));
ok(/did not accept the key you typed \(HTTP 401\)/.test($("test-status").textContent), `a typed, unsaved key is "the key you typed" (${$("test-status").textContent})`);
$("apiKey").value = KEY;
$("llm-form").dispatch("submit");
await until(() => stored().apiKey === KEY);
$("test-status").textContent = "";
$("test").dispatch("click");
await until(() => /did not accept/.test($("test-status").textContent));
ok(/did not accept the saved key \(HTTP 401\)/.test($("test-status").textContent), `with the field empty it is "the saved key" (${$("test-status").textContent})`);
refuseAll = false;

section("unsaved changes are shown, and a test of them says so");
ok($("unsaved").hidden && $("unsaved-top").hidden, "nothing unsaved after a save");
ok($("save-top") && $("save-top").type === "submit", "a Save button sits next to Test connection");
$("baseUrl").value = "http://127.0.0.1:9999/v1";
$("llm-form").dispatch("input");
ok(!$("unsaved").hidden && !$("unsaved-top").hidden && /Unsaved changes: press Save to use them in the chat\./.test($("unsaved-top").textContent), "editing a field shows the note by Test connection and by Save");
$("test-status").textContent = "";
$("test").dispatch("click");
await until(() => /Reachable/.test($("test-status").textContent));
ok(/^Reachable \(not saved yet: press Save to use this in the chat\)\./.test($("test-status").textContent), `the test result says the tested values are not saved yet (${$("test-status").textContent})`);
ok(stored().baseUrl !== "http://127.0.0.1:9999/v1", "and the chat's saved URL is unchanged");
$("llm-form").dispatch("submit");
await until(() => stored().baseUrl === "http://127.0.0.1:9999/v1");
ok($("unsaved").hidden && $("unsaved-top").hidden, "Save clears the note");
$("test-status").textContent = "";
$("test").dispatch("click");
await until(() => /Reachable/.test($("test-status").textContent));
ok(/^Reachable\. /.test($("test-status").textContent), "after saving, a plain Reachable");
$("apiKey").value = "sk-another";
$("llm-form").dispatch("input");
ok(!$("unsaved").hidden, "a typed key counts as unsaved");
$("apiKey").value = "";
$("llm-form").dispatch("input");

section("no uncaught errors");
await tick(20);
ok(errors.length === 0, `no unhandled rejection${errors.length ? `: ${errors[0]}` : ""}`);

done();
process.exit(process.exitCode || 0);
