// The Firefox manifest, derived from the Chromium one.
//
// Firefox and Chromium cannot share a manifest: MV3 wants a service worker on
// Chromium and background scripts on Firefox, and the panel and permissions
// differ. Rather than keep a second copy (which drifts the moment the Chromium
// manifest changes), firefox/build.sh runs this to write one.
//
//   node firefox/manifest.mjs extension/manifest.json dist/firefox/manifest.json

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Under a domain Heretik holds, unlike .local, which nobody owns (it was
// familiar@heretik.local until 2026-12-08; host/install-facts.js keeps the
// old id allowed for a while).
export const GECKO_ID = "familiar@heretik.io";
export const STRICT_MIN_VERSION = "128.0";

/** Permissions Firefox has no use for (and warns about). */
const CHROME_ONLY_PERMISSIONS = new Set(["debugger", "offscreen", "sidePanel", "windows"]);

/** Optional permissions only the Firefox build asks for. */
export const FIREFOX_OPTIONAL_PERMISSIONS = ["userScripts"];

/** Apply the Firefox changes to a Chromium manifest object; the input is not changed. */
export function firefoxManifest(chromium) {
  if (!chromium || typeof chromium !== "object") throw new Error("firefoxManifest needs the Chromium manifest object");
  const m = structuredClone(chromium);

  delete m.minimum_chrome_version;
  // about:addons shows the description: never "this Chromium browser" there.
  if (typeof m.description === "string") m.description = m.description.replace(/\bChromium\s+(?=browser\b)/g, "").replace(/\bChromium\b/g, "browser");
  // The Chromium id key: Firefox has its own fixed id (below) and warns about
  // a key it does not know.
  delete m.key;
  // Firefox runs an extension page, not a service worker, and it is a module so
  // background-entry.js can import background.js unchanged.
  m.background = { scripts: ["background-entry.js"], type: "module" };

  m.permissions = (m.permissions || []).filter((p) => !CHROME_ONLY_PERMISSIONS.has(p));
  // Lets javascript_tool run on pages whose CSP forbids eval (fireshim.js runs
  // the code as a user script). Firefox accepts it only as an optional
  // permission, which the person grants once on the settings page.
  m.optional_permissions = [...new Set([...(m.optional_permissions || []), ...FIREFOX_OPTIONAL_PERMISSIONS])];

  if (m.side_panel) {
    m.sidebar_action = { default_panel: m.side_panel.default_path, default_title: "Familiar" };
    delete m.side_panel;
  }

  // A fixed id: the native messaging manifest allows extensions by id, and it
  // has to survive reloads and a reinstall from the profile.
  m.browser_specific_settings = { gecko: { id: GECKO_ID, strict_min_version: STRICT_MIN_VERSION } };

  // Firefox's own Command+Shift+F is full screen, so the Chromium shortcut for
  // the panel never arrives here. Alt+Shift+O is free, and the user can rebind
  // it in about:addons > gear > Manage Extension Shortcuts.
  if (m.commands && m.commands["open-side-panel"]) {
    m.commands["open-side-panel"].suggested_key = { default: "Alt+Shift+O" };
  }

  return m;
}

/** The generated manifest for a directory holding manifest.json. */
export function firefoxManifestFor(extensionDir) {
  const chromium = JSON.parse(fs.readFileSync(path.join(extensionDir, "manifest.json"), "utf-8"));
  return firefoxManifest(chromium);
}

/** True when this file was run, not imported (realpath, because /tmp is a symlink on macOS). */
function isMain() {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const from = process.argv[2] || "extension/manifest.json";
  const to = process.argv[3];
  const manifest = firefoxManifest(JSON.parse(fs.readFileSync(from, "utf-8")));
  const body = JSON.stringify(manifest, null, 2) + "\n";
  if (to) {
    fs.mkdirSync(path.dirname(path.resolve(to)), { recursive: true });
    fs.writeFileSync(to, body);
  } else {
    process.stdout.write(body);
  }
}
