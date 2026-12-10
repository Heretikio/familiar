// The "Scripts on strict pages" card (extension/settings/user-scripts.js):
// hidden on Chromium, on Firefox it says whether the user scripts permission
// is granted and asks for it straight from the click.
import fs from "node:fs";
import path from "node:path";
import { ok, section, done } from "../_harness.mjs";
import { ROOT } from "../_extract.mjs";
import { mountUserScripts, firefoxApi, executeAvailable, FIRST_EXECUTE_VERSION } from "../../extension/settings/user-scripts.js";

function stubDoc() {
  const el = (id) => ({ id, hidden: true, textContent: "", className: "", listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } });
  const byId = { "strict-pages": el("strict-pages"), "user-scripts-toggle": el("user-scripts-toggle"), "user-scripts-status": el("user-scripts-status") };
  return { byId, getElementById: (id) => byId[id] || null };
}

function stubFirefox(granted = false, version = "153.0") {
  const state = { granted, requested: 0, removed: 0, syncCall: false, listeners: [] };
  const api = {
    runtime: { getBrowserInfo: async () => ({ name: "Firefox", version }) },
    permissions: {
      async contains(p) {
        return p.permissions[0] === "userScripts" && state.granted;
      },
      request(p) {
        state.requested++;
        state.lastAsked = p;
        state.granted = true;
        return Promise.resolve(true);
      },
      remove() {
        state.removed++;
        state.granted = false;
        return Promise.resolve(true);
      },
      onAdded: { addListener: (fn) => state.listeners.push(fn) },
      onRemoved: { addListener: (fn) => state.listeners.push(fn) }
    }
  };
  return { api, state };
}

section("R3 and wiring");
{
  const src = fs.readFileSync(path.join(ROOT, "extension/settings/user-scripts.js"), "utf8");
  ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src), "no HTML built from strings");
  const page = fs.readFileSync(path.join(ROOT, "extension/settings/agent.html"), "utf8");
  ok(/id="strict-pages" class="card" hidden/.test(page) && /id="user-scripts-toggle"/.test(page) && /id="user-scripts-status"/.test(page), "agent.html has the card, hidden until Firefox shows it");
  ok(/mountUserScripts\(document\)/.test(fs.readFileSync(path.join(ROOT, "extension/settings/agent.js"), "utf8")), "agent.js mounts it");
  ok(!src.includes("\u2014") && !page.includes("\u2014"), "no em dash");
}

section("Chromium: the card stays hidden");
{
  const doc = stubDoc();
  ok(firefoxApi({ chrome: {} }) === null, "no browser.* namespace: not Firefox");
  ok((await mountUserScripts(doc, null)) === null && doc.byId["strict-pages"].hidden === true, "nothing shown");
}

section("Firefox: state, request from the click, give it back");
{
  const doc = stubDoc();
  const { api, state } = stubFirefox(false);
  ok(firefoxApi({ browser: api }) === api, "Firefox is recognised");
  await mountUserScripts(doc, api);
  const { byId } = doc;
  ok(byId["strict-pages"].hidden === false, "the card is shown");
  ok(/^Not allowed/.test(byId["user-scripts-status"].textContent) && byId["user-scripts-toggle"].textContent === "Allow user scripts", "says it is not allowed yet");
  const pending = byId["user-scripts-toggle"].listeners.click();
  ok(state.requested === 1 && state.lastAsked.permissions[0] === "userScripts", "the request is made in the click handler itself, before any await");
  await pending;
  ok(/^Allowed/.test(byId["user-scripts-status"].textContent) && byId["user-scripts-toggle"].textContent === "Stop allowing user scripts", "then says it is allowed");
  await byId["user-scripts-toggle"].listeners.click();
  ok(state.removed === 1 && /^Not allowed/.test(byId["user-scripts-status"].textContent), "a second click gives it back");
  state.granted = true;
  await Promise.all(state.listeners.map((fn) => fn()));
  ok(/^Allowed/.test(byId["user-scripts-status"].textContent), "a change made in about:addons shows up");
}

section("Firefox without userScripts.execute: the card does not claim it works");
{
  ok(FIRST_EXECUTE_VERSION === 153, "userScripts.execute came in Firefox 153");
  // Firefox 140 (ESR): the permission can be granted, the API has no execute.
  const doc = stubDoc();
  const { api, state } = stubFirefox(true, "140.5.0");
  api.userScripts = { register() {}, configureWorld() {} };
  ok((await executeAvailable(api)) === false, "an API object without execute: not available");
  await mountUserScripts(doc, api);
  const text = doc.byId["user-scripts-status"].textContent;
  ok(/^Allowed, but this Firefox has no userScripts\.execute/.test(text) && /csp_blocks_eval/.test(text) && /Update Firefox/.test(text), `granted but too old: says it still does not work (${text})`);
  ok(doc.byId["user-scripts-status"].className === "status warn", "shown as a warning, not ok");
  ok(!/^Allowed: scripts run/.test(text), "never 'Allowed: scripts run on pages that forbid eval'");

  // Not granted yet: no API object, the version decides.
  const doc2 = stubDoc();
  const old = stubFirefox(false, "140.5.0");
  await mountUserScripts(doc2, old.api);
  ok(/^Not allowed, and allowing it would not help yet/.test(doc2.byId["user-scripts-status"].textContent), "not granted on a Firefox that is too old: says allowing would not help");
  const fresh = stubFirefox(false, "153.0");
  ok((await executeAvailable(fresh.api)) === true, "153 by version: available");
  fresh.api.userScripts = { execute: async () => [] };
  ok((await executeAvailable(fresh.api)) === true, "an API object with execute: available");
  const unknown = stubFirefox(false, "nightly");
  ok((await executeAvailable(unknown.api)) === null, "a version that cannot be read: unknown, and the card keeps its plain wording");
  void state;
}

done();
