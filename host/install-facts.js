// What setup and doctor both need to know about this computer: the browsers
// and their profiles, the extension id (fixed by the manifest key), a node path that
// survives an upgrade, Firefox, the MCP clients that have Familiar registered,
// and the companion app Familiar for Mac. Read-only: nothing here writes.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const HOST_NAME = "io.heretik.familiar";
export const NODE_MIN = 18;
// The Firefox build's add-on id (firefox/manifest.mjs sets the same one; a
// test keeps the two equal). Under a domain Heretik holds, unlike .local,
// which nobody owns; addons.mozilla.org reserves an id for the first add-on
// registered with it.
export const GECKO_ID = "familiar@heretik.io";
// The id the Firefox build had until 2026-12-08. Setup still allows it in
// Firefox's native host manifest so a profile that has not loaded the new
// build yet keeps working, and doctor names such a profile. Remove it (here,
// in setup and doctor) once Firefox profiles have moved: after the next
// release, or by 2027-03-01, whichever comes first.
export const OLD_GECKO_ID = "familiar@heretik.local";

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
}

// --- Chromium browsers ----------------------------------------------------------

/** Chrome's id alphabet: 32 hex digits, each mapped 0-f to a-p. */
function idFromHex(hex) {
  return Array.from(hex.slice(0, 32), (c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

/**
 * The id Chrome gives an extension whose manifest has a "key" (the base64 DER
 * public key): SHA-256 over the key's bytes, mapped like any other id. The
 * folder plays no part, so every profile and every folder gets this id.
 */
export function keyId(key) {
  return idFromHex(crypto.createHash("sha256").update(Buffer.from(String(key), "base64")).digest("hex"));
}

/**
 * The id Chrome gives an unpacked extension without a manifest key: SHA-256
 * over the folder's absolute path, mapped the same way. Familiar had this id
 * before its manifest got a key; setup still allows it in the native host
 * manifest, so a profile that has not reloaded Familiar yet keeps working.
 */
export function unpackedId(folder) {
  return idFromHex(crypto.createHash("sha256").update(path.resolve(folder)).digest("hex"));
}

/** The id this checkout's folder had before the manifest key (its real path, as Chrome sees it). */
export function folderIdOf(repoDir) {
  const extDir = path.join(repoDir, "extension");
  return unpackedId(fs.existsSync(extDir) ? fs.realpathSync(extDir) : extDir);
}

/**
 * This checkout's extension id: fixed by the manifest key, so it is the same
 * whatever folder the extension is loaded from. A manifest without a key (an
 * older copy) falls back to the folder's id.
 */
export function extensionIdOf(repoDir) {
  const m = readJson(path.join(repoDir, "extension", "manifest.json"));
  return m && typeof m.key === "string" && m.key ? keyId(m.key) : folderIdOf(repoDir);
}

// Where each browser keeps its profiles (macOS; the manifest folder's parent).
export const PROFILE_ROOTS = {
  "Google Chrome": { app: "Google Chrome", root: "Library/Application Support/Google/Chrome" },
  "Google Chrome Beta": { app: "Google Chrome Beta", root: "Library/Application Support/Google/Chrome Beta" },
  "Google Chrome Canary": { app: "Google Chrome Canary", root: "Library/Application Support/Google/Chrome Canary" },
  Chromium: { app: "Chromium", root: "Library/Application Support/Chromium" },
  "Microsoft Edge": { app: "Microsoft Edge", root: "Library/Application Support/Microsoft Edge" },
  "Brave Browser": { app: "Brave Browser", root: "Library/Application Support/BraveSoftware/Brave-Browser" },
  Vivaldi: { app: "Vivaldi", root: "Library/Application Support/Vivaldi" },
  Arc: { app: "Arc", root: "Library/Application Support/Arc/User Data" }
};

/** Browser profiles from a browser's Local State: [{ dir, name }]. */
export function profilesFrom(localState) {
  const cache = localState && localState.profile && localState.profile.info_cache;
  if (!cache || typeof cache !== "object") return [];
  return Object.entries(cache).map(([dir, info]) => ({ dir, name: (info && (info.name || info.gaia_name)) || dir }));
}

/** Does this profile's Preferences / Secure Preferences list the extension at this folder? */
export function profileHas(prefsList, id) {
  return prefsList.some((p) => {
    const s = p && p.extensions && p.extensions.settings && p.extensions.settings[id];
    return !!s;
  });
}

/**
 * Every profile of every installed Chromium browser (macOS), and whether it
 * has this extension id loaded: [{ label, app, dir, name, loaded, oldId }]
 * (oldId: true when it has only oldId, the id from before the key), plus
 * { label, unreadable } for a browser whose profile list could not be read.
 * Chrome writes Preferences a few seconds after Load unpacked, so a rerun
 * (or doctor) sees a freshly loaded profile almost at once.
 */
export function chromiumProfiles(home, id, only = null, oldId = null) {
  const out = [];
  for (const [label, info] of Object.entries(PROFILE_ROOTS)) {
    const root = path.join(home, info.root);
    const localState = path.join(root, "Local State");
    if (!fs.existsSync(localState)) continue;
    const state = readJson(localState);
    if (!state) {
      out.push({ label, app: info.app, unreadable: localState });
      continue;
    }
    for (const p of profilesFrom(state)) {
      if (only && !only.has(p.dir)) continue;
      const prefs = ["Preferences", "Secure Preferences"].map((f) => readJson(path.join(root, p.dir, f)));
      const row = { label, app: info.app, ...p, loaded: profileHas(prefs, id) };
      // Still on the id from before the manifest key: Familiar was loaded but
      // not reloaded since.
      if (!row.loaded && oldId && oldId !== id && profileHas(prefs, oldId)) row.oldId = true;
      out.push(row);
    }
  }
  return out;
}

// --- a node path that survives upgrades --------------------------------------------

// Folders that hold one node version each: a Homebrew Cellar keg, nvm, volta,
// fnm, asdf, mise and n. A path inside one breaks when that version goes away.
const VERSIONED = [
  /\/Cellar\/[^/]+\/[^/]+\//,
  /\/\.nvm\/versions\/node\/[^/]+\//,
  /\/\.volta\/tools\/image\/node\/[^/]+\//,
  /\/fnm\/node-versions\/[^/]+\//,
  /\/\.asdf\/installs\/nodejs\/[^/]+\//,
  /\/mise\/installs\/node\/[^/]+\//,
  /\/n\/versions\/node\/[^/]+\//
];

/** Is this node inside a folder that belongs to one installed version? */
export function isVersionedNode(p) {
  return VERSIONED.some((re) => re.test(String(p || "")));
}

function isExecutable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function realOr(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * The node to record in the launcher and the MCP entries: a path that still
 * works after the node in use is upgraded.
 *
 *  1. The node running setup, when it is not inside a versioned folder.
 *  2. Homebrew: for <prefix>/Cellar/<formula>/<version>/bin/node, the shim
 *     <prefix>/bin/node when it leads to the same formula, else
 *     <prefix>/opt/<formula>/bin/node (kept across upgrades of that formula).
 *  3. The first node on PATH that is not inside a versioned folder.
 *  4. The running node as it is, with stable false: setup says to run it
 *     again after the next node upgrade.
 *
 * deps (tests): exists(p) -> executable?, realpath(p).
 * Returns { path, stable, why }.
 */
export function stableNode(execPath, pathEnv = process.env.PATH || "", deps = {}) {
  const exists = deps.exists || isExecutable;
  const realpath = deps.realpath || realOr;
  if (!isVersionedNode(execPath)) return { path: execPath, stable: true, why: "the node that runs setup" };
  const cellar = /^(.*)\/Cellar\/([^/]+)\/[^/]+\//.exec(execPath);
  if (cellar) {
    const [, prefix, formula] = cellar;
    const shim = path.join(prefix, "bin", "node");
    if (exists(shim) && realpath(shim).startsWith(path.join(prefix, "Cellar", formula) + "/")) {
      return { path: shim, stable: true, why: `the Homebrew link for ${formula}; setup runs ${execPath}` };
    }
    const opt = path.join(prefix, "opt", formula, "bin", "node");
    if (exists(opt)) return { path: opt, stable: true, why: `the Homebrew opt link for ${formula}; setup runs ${execPath}` };
  }
  for (const dir of String(pathEnv).split(":").filter(Boolean)) {
    const p = path.join(dir, "node");
    if (!isVersionedNode(p) && exists(p)) return { path: p, stable: true, why: `the node on PATH; setup runs ${execPath}` };
  }
  return { path: execPath, stable: false, why: "a folder that belongs to this node version" };
}

/**
 * A word /bin/sh reads back as exactly `s`, whatever it holds ($, backticks,
 * double quotes): single quotes, with each ' written as '\''.
 */
export function shQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

/** The text of a word written by shQuote. */
function shUnquote(word) {
  return word.replace(/'([^']*)'|\\'/g, (_, part) => (part === undefined ? "'" : part));
}

/**
 * The native host launcher. Browsers start it with almost no environment, so
 * it names node by its absolute path; when that node is gone (an upgrade
 * removed it), it looks in the usual places before giving up with a message
 * that says what to run. Both paths are single-quoted, so a folder name can
 * never run as a command.
 */
export function launcherText(node, script) {
  return [
    "#!/bin/sh",
    "# Written by familiar setup. Browsers start this with almost no environment.",
    `recorded=${shQuote(node)}`,
    'node="$recorded"',
    'if [ ! -x "$node" ]; then',
    '  node=$(PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:$PATH" command -v node) || {',
    `    echo "Familiar: node is missing ($recorded was recorded); run familiar setup again" >&2`,
    "    exit 127",
    "  }",
    "fi",
    `exec "$node" ${shQuote(script)}`,
    ""
  ].join("\n");
}

/** The node a launcher written by setup (or an older one) records. */
export function launcherNode(text) {
  const t = String(text || "");
  const quoted = /^recorded=((?:'[^']*'|\\')+)$/m.exec(t);
  if (quoted) return shUnquote(quoted[1]);
  const now = /^recorded="([^"]*)"$/m.exec(t);
  if (now) return now[1];
  // install.sh's launcher: exec '<node>' '<script>'; older ones used double quotes.
  const exec = /^exec ((?:'[^']*'|\\')+) /m.exec(t);
  if (exec) return shUnquote(exec[1]);
  const old = /^exec "([^"]*)" /m.exec(t);
  return old ? old[1] : null;
}

// --- Firefox --------------------------------------------------------------------------

// Where Firefox looks for native messaging manifests, and where it keeps its
// profiles, relative to the home folder.
export const FIREFOX = {
  darwin: { manifests: "Library/Application Support/Mozilla/NativeMessagingHosts", profiles: "Library/Application Support/Firefox" },
  linux: { manifests: ".mozilla/native-messaging-hosts", profiles: ".mozilla/firefox" }
};

/** Firefox's manifest: add-on ids in allowed_extensions, not origins. */
export function firefoxHostManifest(launcher, ids) {
  return {
    name: HOST_NAME,
    description: "Familiar native messaging host",
    path: launcher,
    type: "stdio",
    allowed_extensions: [...new Set(ids)].sort()
  };
}

/**
 * The one step for a Firefox profile still on OLD_GECKO_ID. Firefox keeps an
 * add-on's settings under its id, so they do not follow it to the new one.
 */
export function firefoxOldIdStep(repoDir) {
  return `Familiar still runs under its old add-on id (${OLD_GECKO_ID}); the new build is ${GECKO_ID}. To keep its settings, first click Export settings on its Get started page. Then remove the old add-on (Remove on its card in about:debugging#/runtime/this-firefox, or in about:addons), run ./firefox/build.sh, and load ${path.join(repoDir, "dist", "firefox", "manifest.json")} again (Load Temporary Add-on, or the permanent install in docs/guide/firefox.md). Its settings start empty: click Import settings on the Get started page, or enter them again`;
}

/** Firefox profile folders from profiles.ini (relative paths resolved). */
export function firefoxProfileDirs(profilesRoot) {
  let text = "";
  try {
    text = fs.readFileSync(path.join(profilesRoot, "profiles.ini"), "utf-8");
  } catch {
    return [];
  }
  const out = [];
  for (const block of text.split(/^\[/m)) {
    const p = /^Path=(.+)$/m.exec(block);
    if (!p) continue;
    const relative = !/^IsRelative=0$/m.test(block);
    out.push(relative ? path.join(profilesRoot, p[1].trim()) : p[1].trim());
  }
  return [...new Set(out)];
}

/**
 * Firefox profiles whose add-on list has Familiar under this id (GECKO_ID by
 * default; OLD_GECKO_ID for the ones still on the old id): [profile folder].
 * A temporary add-on (about:debugging) may not be in that list.
 */
export function firefoxProfilesWithFamiliar(profilesRoot, id = GECKO_ID) {
  return firefoxProfileDirs(profilesRoot).filter((dir) => {
    const db = readJson(path.join(dir, "extensions.json"));
    return !!(db && Array.isArray(db.addons) && db.addons.some((a) => a && a.id === id && a.active !== false));
  });
}

// --- MCP clients ------------------------------------------------------------------------

/**
 * Every "familiar" MCP entry this computer's clients know: Claude Code's user
 * scope and project entries in ~/.claude.json, and pi's ~/.pi/agent/mcp.json.
 * Read from the files: starting `claude` would rewrite ~/.claude.json.
 * Returns [{ client, where, command, args, file }] and { client, error } rows.
 */
export function familiarRegistrations(home, name = "familiar") {
  const out = [];
  const claudeFile = path.join(home, ".claude.json");
  if (fs.existsSync(claudeFile)) {
    const cfg = readJson(claudeFile);
    if (!cfg) out.push({ client: "Claude Code", error: `${claudeFile} does not parse` });
    else {
      const user = cfg.mcpServers && cfg.mcpServers[name];
      if (user) out.push({ client: "Claude Code", where: "user scope", command: user.command, args: user.args || [], file: claudeFile });
      for (const [dir, p] of Object.entries(cfg.projects || {})) {
        const e = p && p.mcpServers && p.mcpServers[name];
        if (e) out.push({ client: "Claude Code", where: `project ${dir}`, command: e.command, args: e.args || [], file: claudeFile });
      }
    }
  }
  const piFile = path.join(home, ".pi", "agent", "mcp.json");
  if (fs.existsSync(piFile)) {
    const cfg = readJson(piFile);
    if (!cfg) out.push({ client: "pi", error: `${piFile} does not parse` });
    else {
      const e = cfg.mcpServers && cfg.mcpServers[name];
      if (e) out.push({ client: "pi", where: "~/.pi/agent/mcp.json", command: e.command, args: e.args || [], file: piFile });
    }
  }
  return out;
}

/** The checkout an entry runs: <checkout>/host/mcp-server.js -> <checkout>. */
export function checkoutOfEntry(entry) {
  const server = (entry && entry.args || []).find((a) => /[/\\]host[/\\]mcp-server\.js$/.test(String(a)));
  return server ? path.dirname(path.dirname(server)) : null;
}

// --- Familiar for Mac ------------------------------------------------------------------

export const MAC_APP = "Applications/Familiar for Mac.app";

/**
 * The Familiar for Mac checkout: FAMILIAR_MAC_DIR, the checkout its setup
 * recorded (~/.config/familiar/mac/build.json), then ~/git/familiar-mac. One
 * counts when it has the familiar-mac entry script.
 * Returns { dir, installed, app } (dir null when none was found).
 */
export function findMac(home, env = process.env) {
  const recorded = (readJson(path.join(home, ".config", "familiar", "mac", "build.json")) || {}).checkout;
  const candidates = [env.FAMILIAR_MAC_DIR, recorded, path.join(home, "git", "familiar-mac")].filter(Boolean);
  const dir = candidates.find((d) => isExecutable(path.join(d, "familiar-mac"))) || null;
  const app = path.join(home, MAC_APP);
  return { dir, app, installed: fs.existsSync(app) };
}

/**
 * Where Familiar for Mac can be cloned from, guessed from this checkout's
 * remote: ".../familiar.git" -> ".../familiar-mac.git". null when the remote
 * does not end in familiar.
 */
export function macRemoteFrom(url) {
  const u = String(url || "").trim();
  const m = /^(.*[/:])familiar(\.git)?\/?$/.exec(u);
  return m ? `${m[1]}familiar-mac.git` : null;
}
