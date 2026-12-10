// The Firefox manifest is generated from the Chromium one, so it cannot drift.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";
import { firefoxManifest, firefoxManifestFor, GECKO_ID, STRICT_MIN_VERSION, FIREFOX_OPTIONAL_PERMISSIONS } from "../../firefox/manifest.mjs";

const EXT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "extension");
const chromium = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf-8"));
const ff = firefoxManifestFor(EXT);

section("background and ids");
ok(ff.manifest_version === chromium.manifest_version, "manifest version is copied");
ok(ff.name === chromium.name && ff.version === chromium.version, "name and version are copied");
ok(Array.isArray(ff.background.scripts) && ff.background.scripts[0] === "background-entry.js", "background is background-entry.js");
ok(ff.background.service_worker === undefined, "no service worker");
ok(ff.background.type === "module", "the entry point is loaded as a module");
ok(ff.browser_specific_settings.gecko.id === GECKO_ID, "fixed gecko id, so the native host can allow it");
ok(ff.browser_specific_settings.gecko.strict_min_version === STRICT_MIN_VERSION, "Firefox 128 is the floor");
ok(ff.minimum_chrome_version === undefined, "no Chromium version floor");
ok(typeof chromium.key === "string" && chromium.key.length > 0, "the Chromium manifest has a key (its fixed id)");
ok(ff.key === undefined, "the Firefox build has no key: it uses its gecko id");

section("the description does not call Firefox a Chromium browser");
ok(/Chromium/.test(chromium.description), `the Chromium manifest names Chromium (${chromium.description})`);
ok(!/Chromium/i.test(ff.description), `the Firefox one never does (${ff.description})`);
ok(/drive this browser\./.test(ff.description) && ff.description.startsWith("Familiar by Heretik"), "it says this browser, the rest unchanged");
ok(firefoxManifest({ ...chromium, description: undefined }).description === undefined, "no description: none added");

section("panel and permissions");
ok(ff.sidebar_action && ff.sidebar_action.default_panel === chromium.side_panel.default_path, "the side panel becomes the sidebar");
ok(ff.side_bar === undefined && ff.side_panel === undefined, "Chromium keys are gone");
for (const p of ["debugger", "offscreen", "sidePanel", "windows"]) ok(!ff.permissions.includes(p), `no ${p} permission`);
for (const p of chromium.permissions) {
  if (["debugger", "offscreen", "sidePanel", "windows"].includes(p)) continue;
  ok(ff.permissions.includes(p), `keeps the ${p} permission`);
}

section("user scripts: optional, for pages whose CSP forbids eval");
ok(Array.isArray(ff.optional_permissions) && ff.optional_permissions.includes("userScripts"), "userScripts is an optional permission");
ok(!ff.permissions.includes("userScripts"), "never a required one (Firefox refuses it there)");
ok(!(chromium.optional_permissions || []).includes("userScripts") && !chromium.permissions.includes("userScripts"), "the Chromium manifest does not ask for it");

section("shortcuts Firefox can actually deliver");
{
  ok(ff.commands["open-side-panel"].suggested_key.default === "Alt+Shift+O", "the panel shortcut avoids Command+Shift+F (full screen in Firefox)");
  ok(ff.commands["toggle-recording"] && ff.commands["toggle-recording"].description, "the recording command is kept");
}

section("nothing else is rewritten");
{
  const copy = structuredClone(chromium);
  delete copy.minimum_chrome_version;
  delete copy.key;
  copy.background = ff.background;
  copy.permissions = copy.permissions.filter((p) => ff.permissions.includes(p));
  copy.sidebar_action = ff.sidebar_action;
  delete copy.side_panel;
  copy.browser_specific_settings = ff.browser_specific_settings;
  copy.commands = ff.commands;
  copy.optional_permissions = FIREFOX_OPTIONAL_PERMISSIONS;
  copy.description = ff.description;
  const sameKeys = Object.keys(copy).sort().join() === Object.keys(ff).sort().join();
  const inFfOrder = Object.fromEntries(Object.keys(ff).map((k) => [k, copy[k]]));
  ok(sameKeys && JSON.stringify(inFfOrder) === JSON.stringify(ff), "every other key is exactly the Chromium one");
}

section("the generator does not change its input");
{
  const before = JSON.stringify(chromium);
  firefoxManifest(chromium);
  ok(JSON.stringify(chromium) === before, "source manifest untouched");
}

section("the checkout does not keep a second manifest");
ok(!fs.existsSync(path.join(EXT, "manifest.firefox.json")), "no manifest.firefox.json to drift from");
ok(ff.content_scripts.every((cs) => !cs.js.includes("firefox-dialog-main.js")), "no always-on MAIN-world dialog script");

done();
