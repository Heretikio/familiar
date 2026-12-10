#!/usr/bin/env node
//
// Familiar doctor: why do the browser tools not work? Read-only.
//
//   node host/doctor.js          a readable report
//   node host/doctor.js --json   the same as JSON
//   node host/doctor.js --reload reload the extension in every browser on the
//                                bridge (each profile) and wait up to 45 s for each to come
//                                back (operator only; the one thing doctor changes)
//
// Checks, in the order things usually break: node version, the host's npm
// dependencies, the bridge pipe (is anything listening), whether a browser
// answers through it (client_hello, then get_config, 5 s limit), the native
// messaging manifest of every known browser, config.json, and the last lines
// of host-exits.log. Then the agent side, which explains a red "Agent
// connection" row: which MCP clients have Familiar registered and with what,
// whether that command and the server file exist, whether the MCP server
// starts and lists its tools (started against a scratch pipe, so it touches
// no browser), the node the launcher records, the browser profiles that have
// this folder's extension loaded, Firefox, and whether the companion app
// Familiar for Mac is installed, running and granted. Exit code 0 when a browser
// answered, 1 otherwise.
//
// It writes nothing, except the one-time copy of the pre-rename config folder
// (~/.config/open-claude-in-chrome to ~/.config/familiar). FAMILIAR_HOME replaces the home folder for every
// manifest and config path, and FAMILIAR_PIPE the pipe, so tests (and a person
// checking a second install) can point it somewhere else.

import "./legacy-env.js";
import fs from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getPipePath, connectBridge, migrateLegacyConfig, LEGACY_CONFIG_NAME } from "./endpoint.js";
import { localBuild, firefoxBuild, isGecko } from "./build-list.js";
import { macStatus, describeMacStatus } from "./mac-link.js";
import {
  FIREFOX,
  GECKO_ID,
  OLD_GECKO_ID,
  chromiumProfiles,
  extensionIdOf,
  folderIdOf,
  familiarRegistrations,
  checkoutOfEntry,
  isVersionedNode,
  launcherNode,
  firefoxProfilesWithFamiliar,
  firefoxOldIdStep
} from "./install-facts.js";

const HOST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(HOST_DIR, "..");
const HOST_NAME = "io.heretik.familiar";
const ANSWER_MS = 5000;

// Where each browser looks for native messaging manifests, relative to the
// home folder. Keep in step with install.sh (a test compares the two).
export const MANIFEST_DIRS = {
  darwin: [
    ["Google Chrome", "Library/Application Support/Google/Chrome/NativeMessagingHosts"],
    ["Google Chrome Beta", "Library/Application Support/Google/Chrome Beta/NativeMessagingHosts"],
    ["Google Chrome Canary", "Library/Application Support/Google/Chrome Canary/NativeMessagingHosts"],
    ["Chromium", "Library/Application Support/Chromium/NativeMessagingHosts"],
    ["Microsoft Edge", "Library/Application Support/Microsoft Edge/NativeMessagingHosts"],
    ["Brave Browser", "Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"],
    ["Vivaldi", "Library/Application Support/Vivaldi/NativeMessagingHosts"],
    ["Opera", "Library/Application Support/com.operasoftware.Opera/NativeMessagingHosts"],
    ["Arc", "Library/Application Support/Arc/User Data/NativeMessagingHosts"]
  ],
  linux: [
    ["Google Chrome", ".config/google-chrome/NativeMessagingHosts"],
    ["Google Chrome Beta", ".config/google-chrome-beta/NativeMessagingHosts"],
    ["Google Chrome Dev", ".config/google-chrome-unstable/NativeMessagingHosts"],
    ["Google Chrome Canary", ".config/google-chrome-canary/NativeMessagingHosts"],
    ["Microsoft Edge", ".config/microsoft-edge/NativeMessagingHosts"],
    ["Brave Browser", ".config/BraveSoftware/Brave-Browser/NativeMessagingHosts"],
    ["Chromium", ".config/chromium/NativeMessagingHosts"],
    ["Vivaldi", ".config/vivaldi/NativeMessagingHosts"],
    ["Opera", ".config/opera/NativeMessagingHosts"],
    ["Brave Browser (Flatpak)", ".var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser/NativeMessagingHosts"],
    ["Google Chrome (Flatpak)", ".var/app/com.google.Chrome/config/google-chrome/NativeMessagingHosts"],
    ["Microsoft Edge (Flatpak)", ".var/app/com.microsoft.Edge/config/microsoft-edge/NativeMessagingHosts"],
    ["Chromium (Flatpak)", ".var/app/org.chromium.Chromium/config/chromium/NativeMessagingHosts"]
  ]
};

function home() {
  return process.env.FAMILIAR_HOME || os.homedir();
}

function configDirFor(h) {
  if (process.env.FAMILIAR_CONFIG_DIR) return process.env.FAMILIAR_CONFIG_DIR;
  return path.join(h, ".config", "familiar");
}

function readJson(file) {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, "utf-8")) };
  } catch (e) {
    return { ok: false, error: e && e.code === "ENOENT" ? "missing" : String((e && e.message) || e) };
  }
}

export function checkNode() {
  const major = Number(process.versions.node.split(".")[0]);
  return { name: "node", ok: major >= 18, detail: `node ${process.version}`, hint: major >= 18 ? null : "Install Node.js 18 or newer." };
}

export function checkDependencies(hostDir = HOST_DIR) {
  const pkg = readJson(path.join(hostDir, "package.json"));
  const deps = pkg.ok ? Object.keys(pkg.value.dependencies || {}) : [];
  const missing = deps.filter((d) => !fs.existsSync(path.join(hostDir, "node_modules", d, "package.json")));
  return {
    name: "dependencies",
    ok: pkg.ok && missing.length === 0,
    detail: !pkg.ok ? "host/package.json unreadable" : missing.length ? `missing: ${missing.join(", ")}` : `installed (${deps.join(", ")})`,
    hint: missing.length ? `Run: cd ${hostDir} && npm ci --ignore-scripts` : null
  };
}

export function checkManifests(h = home(), platform = process.platform, id = extensionIdOf(REPO_DIR)) {
  const table = MANIFEST_DIRS[platform];
  if (!table) return [{ name: "manifests", ok: null, detail: `not checked on ${platform} (Windows uses registry keys; see install.sh)`, hint: null }];
  const out = [];
  for (const [browser, rel] of table) {
    const dir = path.join(h, rel);
    const installed = fs.existsSync(path.dirname(dir));
    const file = path.join(dir, `${HOST_NAME}.json`);
    const row = { name: `manifest: ${browser}`, browser, file, installed, ok: null, detail: "", hint: null, allowedOrigins: [] };
    if (!fs.existsSync(file)) {
      row.ok = installed ? false : null;
      row.detail = installed ? "browser found, no manifest" : "browser not installed";
      if (installed) row.hint = "Run install.sh with this browser's extension id (see chrome://extensions).";
      out.push(row);
      continue;
    }
    const m = readJson(file);
    if (!m.ok) {
      row.ok = false;
      row.detail = `manifest does not parse: ${m.error}`;
      row.hint = "Run install.sh again.";
      out.push(row);
      continue;
    }
    const target = m.value.path;
    let exec = false;
    try {
      fs.accessSync(target, fs.constants.X_OK);
      exec = fs.statSync(target).isFile();
    } catch {}
    row.allowedOrigins = Array.isArray(m.value.allowed_origins) ? m.value.allowed_origins : [];
    const problems = [];
    if (m.value.name !== HOST_NAME) problems.push(`name is ${JSON.stringify(m.value.name)}`);
    if (!target || !fs.existsSync(target)) problems.push(`path ${target} does not exist`);
    else if (!exec) problems.push(`path ${target} is not executable`);
    if (!row.allowedOrigins.length) problems.push("allowed_origins is empty");
    // A manifest written before the extension had a fixed id lists only the
    // folder's id: the extension, once loaded again, would be refused.
    else if (id && !row.allowedOrigins.includes(`chrome-extension://${id}/`)) problems.push(`allowed_origins does not list Familiar's id ${id}`);
    row.ok = problems.length === 0;
    row.detail = row.ok ? `ok, allowed_origins ${row.allowedOrigins.join(" ")}` : problems.join("; ");
    if (!row.ok) row.hint = "Run ./familiar setup (or install.sh again) from the Familiar folder.";
    out.push(row);
  }
  return out;
}

export function checkConfig(h = home()) {
  const file = path.join(configDirFor(h), "config.json");
  const c = readJson(file);
  if (!c.ok && c.error === "missing") return { name: "config.json", ok: null, detail: `${file} not present (defaults apply)`, hint: null, value: {} };
  if (!c.ok) return { name: "config.json", ok: false, detail: `${file} does not parse: ${c.error}`, hint: "Fix or remove it.", value: {} };
  return { name: "config.json", ok: true, detail: `${file} parses`, hint: null, value: c.value };
}

export function readExitLog(h = home(), lines = 5) {
  const file = path.join(configDirFor(h), "host-exits.log");
  try {
    const all = fs.readFileSync(file, "utf-8").split("\n").filter(Boolean);
    return { name: "host-exits.log", ok: null, detail: all.length ? `last ${Math.min(lines, all.length)} of ${all.length} lines` : "empty", lines: all.slice(-lines), file };
  } catch {
    return { name: "host-exits.log", ok: null, detail: "no host exits recorded", lines: [], file };
  }
}

export function pipePath(config = {}) {
  if (process.env.FAMILIAR_PIPE) return process.env.FAMILIAR_PIPE;
  if (config && typeof config.pipe === "string" && config.pipe) return config.pipe;
  return getPipePath();
}

/** Is anything listening on the pipe? */
export function probePipe(pipe, ms = 1000) {
  return new Promise((resolve) => {
    const s = connectBridge(pipe);
    const done = (v) => {
      clearTimeout(t);
      s.destroy();
      resolve(v);
    };
    const t = setTimeout(() => done({ listening: false, error: "timeout" }), ms);
    s.on("connect", () => done({ listening: true }));
    s.on("error", (e) => done({ listening: false, error: e.code || e.message }));
  });
}

/** Join as a client, call get_config and list_connected_browsers. */
export function askBrowser(pipe, ms = ANSWER_MS) {
  return new Promise((resolve) => {
    const s = connectBridge(pipe);
    let buf = "";
    const out = { answered: false, error: null, browsers: null, build: null };
    const done = () => {
      clearTimeout(t);
      s.destroy();
      resolve(out);
    };
    const t = setTimeout(() => {
      if (!out.answered) out.error = `no answer within ${ms / 1000} s`;
      done();
    }, ms);
    s.on("error", (e) => {
      out.error = e.code || e.message;
      done();
    });
    s.on("connect", () => {
      s.write(JSON.stringify({ type: "client_hello", session: "familiar-doctor", name: "doctor", pid: process.pid }) + "\n");
      s.write(JSON.stringify({ id: "doctor-2", type: "tool_request", tool: "list_connected_browsers", args: {} }) + "\n");
      s.write(JSON.stringify({ id: "doctor-1", type: "tool_request", tool: "get_config", args: {} }) + "\n");
    });
    s.on("data", (c) => {
      buf += c.toString("utf-8");
      let i;
      while ((i = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id === "doctor-2" && m.type === "tool_response") {
          try {
            out.browsers = JSON.parse(m.result.content[0].text.split("\n", 1)[0]).browsers;
          } catch {}
        }
        if (m.id === "doctor-1") {
          if (m.type === "tool_error") out.error = String(m.error || "tool_error");
          else {
            out.answered = true;
            try {
              out.build = JSON.parse(m.result.content[0].text).build || null;
            } catch {}
          }
          done();
        }
      }
    });
  });
}

/**
 * Ask the extension behind the bridge to reload: the browser named by
 * deviceId, or (none given) the one this connection is routed to.
 * Resolves to { ok, ack, error }.
 */
export function requestReload(pipe, ms = ANSWER_MS, deviceId = null) {
  return new Promise((resolve) => {
    const s = connectBridge(pipe);
    let buf = "";
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      s.destroy();
      resolve(v);
    };
    const t = setTimeout(() => done({ ok: false, error: `the extension did not confirm within ${ms / 1000} s` }), ms);
    s.on("error", (e) => done({ ok: false, error: e.code || e.message }));
    s.on("connect", () => {
      s.write(JSON.stringify({ type: "client_hello", session: "familiar-doctor", name: "doctor", pid: process.pid }) + "\n");
      s.write(JSON.stringify({ id: "doctor-reload", type: "reload_request", ...(deviceId ? { deviceId } : {}) }) + "\n");
    });
    s.on("data", (c) => {
      buf += c.toString("utf-8");
      let i;
      while ((i = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id !== "doctor-reload") continue;
        if (m.type === "reload_ack") done({ ok: true, ack: m.result || {} });
        else done({ ok: false, error: String(m.error || m.type || "no confirmation") });
      }
    });
    // The link can drop as the extension goes down: if it already said yes, that is fine.
    s.on("close", () => done({ ok: false, error: "the bridge closed before the extension confirmed" }));
  });
}

/**
 * Ask one browser for its build through the bridge: select it for this
 * connection, then get_config. Works with hosts that predate per-browser
 * builds in the list. select_browser also makes it the default for new
 * sessions, so the caller puts the old default back (restore).
 * Resolves to { version, build } or null.
 */
export function buildOf(pipe, deviceId, ms = 6000) {
  return new Promise((resolve) => {
    const s = connectBridge(pipe);
    let buf = "";
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      s.destroy();
      resolve(v);
    };
    const t = setTimeout(() => finish(null), ms);
    s.on("error", () => finish(null));
    s.on("connect", () => {
      s.write(JSON.stringify({ type: "client_hello", session: "familiar-doctor", name: "doctor", pid: process.pid }) + "\n");
      s.write(JSON.stringify({ id: "doctor-sel", type: "tool_request", tool: "select_browser", args: { deviceId } }) + "\n");
    });
    s.on("data", (c) => {
      buf += c.toString("utf-8");
      let i;
      while ((i = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id === "doctor-sel") {
          if (m.type !== "tool_response" || (m.result && m.result.isError)) return finish(null);
          s.write(JSON.stringify({ id: "doctor-build", type: "tool_request", tool: "get_config", args: {} }) + "\n");
        } else if (m.id === "doctor-build") {
          try {
            return finish(JSON.parse(m.result.content[0].text).build || null);
          } catch {
            return finish(null);
          }
        }
      }
    });
  });
}

/** Make deviceId the default browser again (after buildOf). */
export function restoreDefault(pipe, deviceId) {
  return buildOf(pipe, deviceId, 4000).then(() => {}, () => {});
}

/**
 * Reload the extension in EVERY browser on the bridge (each profile), the one
 * that owns the bridge last (its host goes away with it), and wait until each
 * says hello again. One browser that predates per-browser reload is reloaded
 * the old way and checked with get_config.
 * Returns { ok, browsers: [{ name, deviceId, before, after, ok, error }],
 * expected, matches, error, hint } (before/after: { version, build }).
 */
export async function reloadExtension({ pipe = pipePath(checkConfig(home()).value), waitMs = 45000, pollMs = 1000, ask = askBrowser, reload = requestReload, buildOfDevice = buildOf, restore = restoreDefault, firefoxBuildId = firefoxBuild } = {}) {
  const askBrowser = ask;
  const requestReload = reload;
  const expected = await localBuild().catch(() => null);
  // Firefox and LibreWolf run dist/firefox, which has a build id of its own.
  const expectedFirefox = await Promise.resolve().then(firefoxBuildId).catch(() => null);
  const first = await askBrowser(pipe, 3000);
  const listed = Array.isArray(first.browsers) ? first.browsers : [];
  if (!first.answered && !listed.length) {
    return {
      ok: false,
      browsers: [],
      expected,
      error: `reload was not confirmed: ${first.error || "no browser answered"}`,
      hint: "No browser answered through the bridge. Start the browser with the extension enabled, then run node host/doctor.js."
    };
  }
  const OLD_CODE = "this browser runs older Familiar code that cannot be reloaded from here: reload it once by hand on chrome://extensions (the reload arrow on the Familiar card)";
  // Peers first, the bridge owner last (its host restarts with it).
  const order = listed.length ? [...listed].sort((a, b) => (a.ownsBridge === b.ownsBridge ? 0 : a.ownsBridge ? 1 : -1)) : [{ deviceId: null, name: "the browser", build: "unknown" }];
  const results = [];
  for (const b of order) {
    const at = Date.now();
    const ack = await requestReload(pipe, ANSWER_MS, listed.length > 1 ? b.deviceId : null);
    const before = { version: b.extensionVersion || (ack.ack && ack.ack.version) || "?", build: (ack.ack && ack.ack.build) || (b.build !== "unknown" ? b.build : null) || (first.build && first.build.build) || "unknown" };
    // The link to that browser closed before its answer came back: it may
    // well be reloading (its host goes down with it). Wait for it like the rest.
    const lost = !ack.ok && /^The link to the browser closed|closed before the extension confirmed/.test(ack.error || "");
    results.push({
      name: b.name,
      deviceId: b.deviceId,
      browser: b.browser || null,
      expected: isGecko(b.browser) ? expectedFirefox : expected,
      ownsBridge: !!b.ownsBridge,
      helloTimes: !!b.connectedAt,
      at,
      before,
      after: null,
      waiting: ack.ok || lost,
      unsure: lost,
      gone: false,
      ok: ack.ok,
      error: ack.ok || lost ? null : /did not confirm/.test(ack.error || "") ? OLD_CODE : ack.error
    });
    if (ack.ok || lost) await new Promise((r) => setTimeout(r, 300));
  }
  // Wait for each reloaded browser to come back: listed with a hello heard
  // after its reload, or listed again after it was missing (a bridge owner
  // whose host restarted, or an older host that keeps no hello times), or
  // with another build.
  const start = Date.now();
  await new Promise((r) => setTimeout(r, 1500));
  let last = null;
  const pending = () => results.filter((r) => r.waiting && !r.after);
  while (pending().length && Date.now() - start < waitMs) {
    last = await askBrowser(pipe, 3000);
    const now = Array.isArray(last.browsers) ? last.browsers : null;
    for (const r of pending()) {
      // The bridge itself down says nothing about one browser (a peer that
      // did not reload is listed again when the bridge is back).
      if (!now) continue;
      if (results.length === 1 && last.answered && !r.helloTimes) {
        // One browser whose hello carries no time (older host or extension):
        // its get_config answer is the check, as before.
        r.after = last.build || { build: "unknown" };
        continue;
      }
      const entry = r.deviceId ? now.find((x) => x.deviceId === r.deviceId) : null;
      if (r.deviceId && !entry) {
        r.gone = true;
        continue;
      }
      const fresh = entry && entry.connectedAt && entry.connectedAt >= r.at;
      const otherBuild = entry && entry.build && entry.build !== "unknown" && entry.build !== r.before.build;
      if (entry && (fresh || otherBuild || r.gone)) {
        r.after = entry.build && entry.build !== "unknown" ? { version: entry.extensionVersion, build: entry.build } : (results.length === 1 && last.answered && last.build) || { version: entry.extensionVersion, build: "unknown" };
      }
    }
    if (pending().length) await new Promise((r) => setTimeout(r, pollMs));
  }
  // Not seen coming back in the list (a host that keeps no hello times or
  // builds may own the bridge now): ask each such browser itself.
  const unseen = results.filter((r) => r.waiting && !r.after && r.deviceId);
  if (unseen.length) {
    const usual = (listed.find((b) => b.inUse) || {}).deviceId || null;
    for (const r of unseen) {
      const b = await buildOfDevice(pipe, r.deviceId);
      if (b && b.build && b.build !== "unknown" && (b.build !== r.before.build || (r.expected && b.build === r.expected))) r.after = { version: b.version, build: b.build };
    }
    if (usual) await restore(pipe, usual);
  }
  for (const reloaded of results) {
    if (reloaded.waiting && reloaded.after) {
      reloaded.ok = true;
      reloaded.error = null;
      if (reloaded.unsure) reloaded.note = "its answer was lost when it went down, but it came back";
    } else if (reloaded.waiting) {
      reloaded.ok = false;
      reloaded.error = reloaded.unsure
        ? OLD_CODE
        : `it confirmed the reload but did not come back within ${Math.round(waitMs / 1000)} s; check chrome://extensions for errors on the Familiar card, then run node host/doctor.js`;
    }
    const known = reloaded.after && reloaded.after.build && reloaded.after.build !== "unknown";
    reloaded.matches = reloaded.ok && reloaded.expected && known ? reloaded.after.build === reloaded.expected : null;
  }
  const allOk = results.length > 0 && results.every((r) => r.ok);
  const single = results.length === 1 ? results[0] : null;
  return {
    ok: allOk,
    browsers: results,
    expected,
    // The single-browser fields earlier callers read.
    before: single ? single.before : null,
    after: single ? single.after : null,
    matches: expected || expectedFirefox ? (results.some((r) => r.matches === false) ? false : results.every((r) => r.matches === true) ? true : null) : null,
    error: allOk ? null : results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.error}`).join("; "),
    hint: allOk ? null : results.some((r) => r.error === OLD_CODE) ? "A browser runs an extension older than this command: reload it once by hand; from then on --reload reaches it." : null
  };
}

/** For tests: the text --reload prints. */
export const renderReloadForTest = (r) => renderReload(r);

function renderReload(r) {
  const b = (x) => (x && x.build ? `version ${x.version || "?"} build ${x.build}` : "unknown");
  const lines = ["Familiar doctor --reload", ""];
  for (const x of r.browsers || []) {
    if (x.ok) {
      const mark = x.expected && x.matches === false ? "[FAIL]" : "[ok]  ";
      const unknown = !x.after || !x.after.build || x.after.build === "unknown" ? " (the bridge did not report its build: run node host/doctor.js)" : "";
      lines.push(
        `${mark} ${x.name}${x.deviceId ? ` (${x.deviceId})` : ""}: before ${b(x.before)}, now ${b(x.after)}${x.expected && x.matches === false ? `, not this checkout's ${x.expected}` : ""}${unknown}${x.note ? `; ${x.note}` : ""}`
      );
    } else {
      lines.push(`[FAIL] ${x.name}${x.deviceId ? ` (${x.deviceId})` : ""}: ${x.error}`);
    }
  }
  if (!(r.browsers || []).length && r.error) lines.push(`[FAIL] ${r.error}`);
  if (r.ok && r.matches) {
    const ids = [...new Set((r.browsers || []).map((x) => x.expected).filter(Boolean))];
    const each = ids.length > 1 ? (r.browsers || []).map((x) => `${x.name} ${x.expected}`).join(", ") : ids[0] || r.expected;
    lines.push(`[ok]   every browser runs this checkout's build (${each})`);
  }
  if (r.ok && r.matches === false) {
    const gecko = (r.browsers || []).some((x) => x.matches === false && isGecko(x.browser));
    lines.push(`       Next step: that browser may load the extension from another folder (check its path in chrome://extensions${gecko ? " or about:debugging" : ""}), or files changed since; ${gecko ? "for Firefox run ./firefox/build.sh, then " : ""}run --reload again.`);
  }
  if (!r.ok && r.hint) lines.push(`       Next step: ${r.hint}`);
  return lines.join("\n");
}

/** The pre-rename config folder: copied over once if it is the only one. */
export function checkLegacyConfig(h = home()) {
  if (process.env.FAMILIAR_CONFIG_DIR) return null;
  const now = configDirFor(h);
  const old = path.join(h, ".config", LEGACY_CONFIG_NAME);
  const m = migrateLegacyConfig(now, h);
  if (m && !m.error) return { name: "config folder", ok: true, detail: `copied ${m.from} to ${m.to} (one time; the old folder was left as it was)`, hint: null };
  if (m && m.error) return { name: "config folder", ok: false, detail: `could not copy ${m.from} to ${m.to}: ${m.error}`, hint: `Copy it by hand: cp -R "${m.from}" "${m.to}"` };
  if (fs.existsSync(old)) return { name: "config folder", ok: null, detail: `${now} is in use; the old ${old} is no longer read (remove it when you no longer need it)`, hint: null };
  return null;
}

/**
 * The browser that answered askBrowser's get_config: the one this connection
 * is routed to (inUse in the list), or the only one. With no list, a build
 * equal to the Firefox build's id says it was Firefox. Returns its browser
 * name ("Chrome", "Firefox", ...) or null.
 */
export function answeringBrowser(answer, firefox = null) {
  const list = Array.isArray(answer && answer.browsers) ? answer.browsers : [];
  const routed = list.find((b) => b.inUse) || (list.length === 1 ? list[0] : null);
  if (routed) return routed.browser || null;
  const running = answer && answer.build && answer.build.build;
  return firefox && running === firefox ? "Firefox" : null;
}

/**
 * The code the browser runs against the files on disk. running is
 * get_config's build ({ version, build, onDisk, stale }); local is this
 * checkout's build id. Chrome keeps running the worker it loaded, even
 * across a browser restart, so updated files do nothing until the extension
 * is reloaded.
 */
export function checkBuild(running, local, { browser = null } = {}) {
  const name = "build";
  if (!running || !running.build || running.build === "unknown") {
    return { name, ok: null, detail: "the browser did not report a build id (a Familiar from before build ids)", hint: null };
  }
  // Firefox and LibreWolf load dist/firefox, whose build id is its own (its
  // manifest differs): local is then that build's id, not the extension folder's.
  const gecko = isGecko(browser);
  if (gecko && !local && running.stale !== true) {
    return { name, ok: null, detail: `${browser} runs build ${running.build}; this checkout has no Firefox build to compare with (dist/firefox: run ./firefox/build.sh)`, hint: null };
  }
  const files = running.stale === true && running.onDisk && running.onDisk !== "unknown" ? running.onDisk : local;
  const older = running.stale === true || (running.stale === undefined && local && running.build !== local);
  if (older) {
    return {
      name,
      ok: false,
      detail: `the browser is running older Familiar code (build ${running.build}, files are ${files}): run node host/doctor.js --reload, or click the reload arrow on the Familiar card in the extensions page. Restarting the browser is not enough.`,
      hint: null,
      stale: true
    };
  }
  if (local && running.build !== local) {
    if (gecko) {
      return {
        name,
        ok: false,
        detail: `${browser} runs build ${running.build}, this checkout's Firefox build (dist/firefox) is ${local}`,
        hint: `${browser} loads Familiar from dist/firefox: after a change run ./firefox/build.sh, then node host/doctor.js --reload. If it still differs, ${browser} loads another folder (about:debugging shows its path).`
      };
    }
    return {
      name,
      ok: false,
      detail: `the browser runs build ${running.build}, this checkout is ${local}`,
      hint: "The browser loads Familiar from another folder (see the path on the Familiar card in the extensions page), or that folder holds other files. Reload it from this checkout."
    };
  }
  if (gecko) return { name, ok: true, detail: `${browser} runs this checkout's Firefox build (dist/firefox, build ${running.build})`, hint: null };
  return { name, ok: true, detail: `the browser runs this checkout's code (build ${running.build})`, hint: null };
}

function executable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function samePath(a, b) {
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}

/**
 * The agent side, one row per MCP client entry named "familiar" (Claude Code
 * user scope and projects, pi): does its command exist, does its server file
 * exist, is it this checkout, is its node at a path an upgrade removes.
 */
export function checkAgents(h = home(), repoDir = REPO_DIR) {
  const regs = familiarRegistrations(h);
  const setupHint = `Run ./familiar setup in ${repoDir}.`;
  if (!regs.length) {
    return [
      {
        name: "agents",
        ok: false,
        detail: "no MCP client has Familiar registered (no \"familiar\" entry in ~/.claude.json or ~/.pi/agent/mcp.json), so no agent can connect",
        hint: setupHint
      }
    ];
  }
  return regs.map((r) => {
    const name = `agent: ${r.client}${r.where ? ` (${r.where})` : ""}`;
    if (r.error) return { name, ok: false, detail: r.error, hint: "Fix the file, then run ./familiar setup." };
    const problems = [];
    const command = String(r.command || "");
    const resolved = command && !command.includes("/") ? null : command;
    if (!command) problems.push("no command");
    else if (resolved && !executable(resolved)) problems.push(`its command ${command} does not exist (node moved or was upgraded?)`);
    const server = (r.args || []).find((a) => /mcp-server\.js$/.test(String(a)));
    if (!server) problems.push(`its arguments ${JSON.stringify(r.args)} name no mcp-server.js`);
    else if (!fs.existsSync(server)) problems.push(`its server ${server} does not exist (the folder moved?)`);
    const checkout = checkoutOfEntry(r);
    const other = checkout && !samePath(checkout, repoDir);
    const row = {
      name,
      ok: problems.length === 0,
      detail: problems.length ? problems.join("; ") : `runs ${command} ${server}${other ? ` (another copy: ${checkout})` : ""}`,
      hint: problems.length ? setupHint : null,
      command,
      server: server || null
    };
    if (row.ok && isVersionedNode(command)) row.detail += `; that node is in a versioned folder, so the next node upgrade breaks it: run ./familiar setup again to record a stable path`;
    return row;
  });
}

/**
 * Start an MCP server the way a client does and ask for its tools. It gets a
 * scratch pipe and config folder, so it reaches no browser and writes to no
 * real log. Resolves to { ok, tools, error }.
 */
export function probeServer(command, args, ms = 15000) {
  return new Promise((resolve) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-doctor-"));
    const env = { ...process.env, FAMILIAR_PIPE: path.join(scratch, "no-bridge.sock"), FAMILIAR_CONFIG_DIR: scratch };
    let child;
    let buf = "";
    let err = "";
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      // The server logs its exit into the scratch folder: remove it after.
      const finish = () => {
        fs.rmSync(scratch, { recursive: true, force: true });
        resolve(v);
      };
      if (child && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.once("exit", () => setTimeout(finish, 50));
        try {
          child.kill();
        } catch {
          finish();
        }
      } else finish();
    };
    const t = setTimeout(() => done({ ok: false, error: `no tools list within ${ms / 1000} s${err ? `; stderr: ${err.trim().split("\n").pop()}` : ""}` }), ms);
    try {
      child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      return done({ ok: false, error: String((e && e.message) || e) });
    }
    child.on("error", (e) => done({ ok: false, error: e.code === "ENOENT" ? `${command} not found` : String(e.message || e) }));
    child.on("exit", (code) => done({ ok: false, error: `it exited with code ${code} before listing its tools${err ? `: ${err.trim().split("\n").pop()}` : ""}` }));
    child.stderr.on("data", (c) => (err = (err + c).slice(-2000)));
    child.stdout.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id === 1) {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
        } else if (m.id === 2) {
          const tools = (m.result && Array.isArray(m.result.tools) && m.result.tools.length) || 0;
          done(tools ? { ok: true, tools } : { ok: false, error: "it answered tools/list with no tools" });
        }
      }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "familiar-doctor", version: "1" } } }) + "\n");
  });
}

/** Does the MCP server start? Uses the first registered command, else this node and checkout. */
export async function checkServerStarts(agentRows, repoDir = REPO_DIR, probe = probeServer) {
  const usable = agentRows.find((r) => r.ok && r.command && r.server);
  const command = usable ? usable.command : process.execPath;
  const server = usable ? usable.server : path.join(repoDir, "host", "mcp-server.js");
  const r = await probe(command, [server]);
  return {
    name: "mcp-server",
    ok: r.ok,
    detail: r.ok ? `${command} ${server} starts and lists ${r.tools} tools (the Get started page's Agent connection row is green only while an agent session that uses Familiar is running)` : `${command} ${server} did not start: ${r.error}`,
    hint: r.ok ? null : `Run it by hand to see the error: ${command} ${server} (Ctrl+C to stop); then ./familiar setup.`
  };
}

/** The node the native host launcher records (written by setup or install.sh). */
export function checkLauncher(repoDir = REPO_DIR) {
  const file = path.join(repoDir, "host", "native-host-wrapper.sh");
  let text = null;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch {
    return { name: "launcher", ok: false, detail: `${file} is missing`, hint: "Run ./familiar setup." };
  }
  const node = launcherNode(text);
  if (!node) return { name: "launcher", ok: null, detail: `${file}: no node path found in it`, hint: null };
  const falls = /command -v node/.test(text);
  if (!executable(node)) return { name: "launcher", ok: falls ? null : false, detail: `${file} records ${node}, which does not exist${falls ? " (it looks for node elsewhere at start)" : ""}`, hint: "Run ./familiar setup to record a node that exists." };
  return { name: "launcher", ok: true, detail: `${file} runs ${node}${isVersionedNode(node) ? " (a versioned folder: run ./familiar setup again after a node upgrade)" : ""}`, hint: null };
}

/** Which Chromium profiles have Familiar loaded under its fixed id (macOS). */
export function checkProfiles(h = home(), repoDir = REPO_DIR, platform = process.platform) {
  if (platform !== "darwin") return [];
  const id = extensionIdOf(repoDir);
  const rows = chromiumProfiles(h, id, null, folderIdOf(repoDir));
  if (!rows.length) return [{ name: "profiles", ok: null, detail: "no Chromium browser profiles found", hint: null }];
  const name = (r) => `${r.label} "${r.name}"`;
  const loaded = rows.filter((r) => r.loaded).map(name);
  const old = rows.filter((r) => r.oldId).map(name);
  const missing = rows.filter((r) => r.loaded === false && !r.oldId).map(name);
  const unreadable = rows.filter((r) => r.unreadable).map((r) => r.label);
  const hints = [];
  if (old.length) hints.push(`${old.join(", ")} still ${old.length > 1 ? "run" : "runs"} Familiar under the id it had before the fixed one: on chrome://extensions click Remove on the Familiar card, then Load unpacked ${path.join(repoDir, "extension")} again (the README, Moving to the fixed extension id, shows how to copy its settings first).`);
  if (!loaded.length && !old.length) hints.push(`In each profile you use with agents: chrome://extensions, Developer mode, Load unpacked, choose ${path.join(repoDir, "extension")}.`);
  return [
    {
      name: "profiles",
      ok: loaded.length > 0 ? true : old.length ? null : false,
      detail: `extension id ${id}: loaded in ${loaded.length ? loaded.join(", ") : "no profile"}${old.length ? `; old id in ${old.join(", ")}` : ""}${missing.length ? `; not in ${missing.join(", ")}` : ""}${unreadable.length ? `; could not read ${unreadable.join(", ")}` : ""}`,
      hint: hints.length ? hints.join(" ") : null
    }
  ];
}

/**
 * Firefox: the manifest (allowed_extensions) and whether a profile has the
 * add-on, under the current id or the old one (OLD_GECKO_ID).
 */
export function checkFirefox(h = home(), platform = process.platform, repoDir = REPO_DIR) {
  const ff = FIREFOX[platform];
  if (!ff || !fs.existsSync(path.join(h, ff.profiles))) return [];
  const file = path.join(h, ff.manifests, `${HOST_NAME}.json`);
  const m = readJson(file);
  const rows = [];
  const profilesRoot = path.join(h, ff.profiles);
  const withIt = firefoxProfilesWithFamiliar(profilesRoot);
  const onOld = firefoxProfilesWithFamiliar(profilesRoot, OLD_GECKO_ID).filter((d) => !withIt.includes(d));
  // Setup writes Firefox's manifest whenever Firefox is installed, unless it
  // was told to leave Firefox out (setup --no-firefox, remembered).
  const saved = readJson(path.join(configDirFor(h), "setup.json"));
  const leftOut = saved.ok && saved.value && saved.value.firefox === false;
  if (leftOut) {
    rows.push({ name: "Firefox add-on", ok: null, detail: "left out with familiar setup --no-firefox (familiar setup --firefox brings it back)", hint: null });
    return rows;
  }
  if (!m.ok) rows.push({ name: "manifest: Firefox", ok: false, detail: m.error === "missing" ? "Firefox found, no manifest" : `does not parse: ${m.error}`, hint: "Run ./familiar setup." });
  else {
    const ids = Array.isArray(m.value.allowed_extensions) ? m.value.allowed_extensions : [];
    const target = m.value.path;
    const problems = [];
    if (!ids.includes(GECKO_ID)) problems.push(`allowed_extensions lacks ${GECKO_ID}`);
    if (onOld.length && !ids.includes(OLD_GECKO_ID)) problems.push(`allowed_extensions lacks ${OLD_GECKO_ID}, the id a profile still runs`);
    if (!target || !executable(target)) problems.push(`path ${target} is not an executable file`);
    rows.push({ name: "manifest: Firefox", ok: problems.length === 0, detail: problems.length ? problems.join("; ") : `ok, allowed_extensions ${ids.join(" ")}`, hint: problems.length ? "Run ./familiar setup." : null });
  }
  const parts = [];
  if (withIt.length) parts.push(`installed in ${withIt.length} profile(s)`);
  if (onOld.length) parts.push(`old id ${OLD_GECKO_ID} in ${onOld.map((d) => path.basename(d)).join(", ")}`);
  if (!parts.length) parts.push("no profile lists it as installed (a temporary add-on from about:debugging does not show there; see docs/guide/firefox.md)");
  rows.push({
    name: "Firefox add-on",
    // The old id still works while setup allows it, so it is a step to take,
    // not a failure (like a Chromium profile on the id from before the key).
    ok: withIt.length ? true : null,
    detail: parts.join("; "),
    hint: onOld.length ? `${firefoxOldIdStep(repoDir)}.` : null
  });
  return rows;
}

/**
 * Familiar for Mac, the optional companion app: installed, running, granted.
 * Never starts it (familiar-mac status). status() is macStatus (tests).
 */
export async function checkMac(h = home(), status = macStatus) {
  let s;
  try {
    s = await status({ env: { ...process.env, HOME: h } });
  } catch (e) {
    return { name: "Familiar for Mac", ok: null, detail: `could not be checked: ${(e && e.message) || e}`, hint: null };
  }
  const detail = describeMacStatus(s).replace(/^Familiar for Mac: /, "");
  if (!s.installed) return { name: "Familiar for Mac", ok: null, detail, hint: null };
  if (!s.running) return { name: "Familiar for Mac", ok: null, detail: `${detail} (helper ${s.helper})`, hint: null };
  const granted = !!(s.grants && s.grants.accessibility);
  return {
    name: "Familiar for Mac",
    ok: granted,
    detail,
    hint: granted ? null : "Grant Accessibility to Familiar for Mac: its menu bar item walks you through it; familiar-mac doctor says more."
  };
}

export async function runDoctor() {
  const h = home();
  const checks = [];
  const legacy = checkLegacyConfig(h);
  if (legacy) checks.push(legacy);
  checks.push(checkNode());
  checks.push(checkDependencies());
  const config = checkConfig(h);
  const pipe = pipePath(config.value);
  const probe = await probePipe(pipe);
  checks.push({
    name: "pipe",
    ok: probe.listening,
    detail: probe.listening ? `${pipe}: a native host is listening` : `${pipe}: nothing is listening (${probe.error})`,
    hint: probe.listening ? null : "Start the browser with the Familiar extension enabled. If it is running, check the manifests below and chrome://extensions for errors."
  });
  let answer = { answered: false, error: "pipe not listening", browsers: null };
  if (probe.listening) answer = await askBrowser(pipe);
  checks.push({
    name: "browser",
    ok: answer.answered,
    detail: answer.answered
      ? `a browser answered get_config${answer.browsers ? `; ${answer.browsers.length} browser(s): ${answer.browsers.map((b) => `${b.name} (${b.deviceId})`).join(", ")}` : ""}`
      : `no browser answered: ${answer.error}`,
    hint: answer.answered ? null : probe.listening ? "The host is up but the extension did not answer: reload the extension in chrome://extensions." : null,
    browsers: answer.browsers
  });
  let buildCheck = null;
  if (answer.answered) {
    let local = null;
    let firefox = null;
    try {
      local = await localBuild();
      firefox = await firefoxBuild();
    } catch {}
    const browser = answeringBrowser(answer, firefox);
    buildCheck = checkBuild(answer.build, isGecko(browser) ? firefox : local, { browser });
    checks.push(buildCheck);
  }
  checks.push(...checkManifests(h));
  checks.push(...checkFirefox(h));
  checks.push(...checkProfiles(h));
  checks.push(checkLauncher());
  const agents = checkAgents(h);
  checks.push(...agents);
  checks.push(await checkServerStarts(agents));
  checks.push(await checkMac(h));
  // The report names config.json's keys, never its values: the file belongs
  // to every package, and a report gets pasted into chats and issues.
  const { value: configValue, ...configCheck } = config;
  checks.push({ ...configCheck, keys: Object.keys(configValue || {}).sort() });
  const log = readExitLog(h);
  checks.push(log);
  return { ok: answer.answered && !(buildCheck && buildCheck.stale), home: h, pipe, checks };
}

function render(report) {
  const mark = (ok) => (ok === true ? "[ok]  " : ok === false ? "[FAIL]" : "[--]  ");
  const lines = ["Familiar doctor (read-only)", ""];
  for (const c of report.checks) {
    lines.push(`${mark(c.ok)} ${c.name}: ${c.detail}`);
    if (c.hint) lines.push(`       Next step: ${c.hint}`);
    if (c.lines && c.lines.length) for (const l of c.lines) lines.push(`       ${l}`);
  }
  lines.push("");
  const stale = report.checks.some((c) => c.name === "build" && c.stale);
  lines.push(
    report.ok
      ? "Result: a browser answered through the bridge."
      : stale
        ? "Result: the browser answered, but runs older code. Reload the extension (see the build line above)."
        : "Result: no browser answered. Fix the first [FAIL] line above."
  );
  return lines.join("\n");
}

/** Ask the extension to tidy ended and leftover session groups. Resolves to { ok, result, error }. */
export function requestTidy(pipe, ms = ANSWER_MS) {
  return new Promise((resolve) => {
    const s = connectBridge(pipe);
    let buf = "";
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      s.destroy();
      resolve(v);
    };
    const t = setTimeout(() => done({ ok: false, error: `the extension did not answer within ${ms / 1000} s` }), ms);
    s.on("error", (e) => done({ ok: false, error: e.code || e.message }));
    s.on("connect", () => {
      s.write(JSON.stringify({ type: "client_hello", session: "familiar-doctor", name: "doctor", pid: process.pid }) + "\n");
      s.write(JSON.stringify({ id: "doctor-tidy", type: "tidy_request" }) + "\n");
    });
    s.on("data", (c) => {
      buf += c.toString("utf-8");
      let i;
      while ((i = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id !== "doctor-tidy") continue;
        if (m.type === "tidy_ack" && m.result && m.result.ok) done({ ok: true, result: m.result });
        else done({ ok: false, error: String((m.result && m.result.error) || m.error || m.type || "no answer") });
      }
    });
    s.on("close", () => done({ ok: false, error: "the bridge closed before the extension answered" }));
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain && process.argv.includes("--reload")) {
  const r = await reloadExtension();
  if (process.argv.includes("--json")) process.stdout.write(JSON.stringify(r, null, 2) + "\n");
  else process.stdout.write(renderReload(r) + "\n");
  process.exit(r.ok && r.matches !== false ? 0 : 1);
} else if (isMain && process.argv.includes("--tidy")) {
  const r = await requestTidy(pipePath(checkConfig(home()).value));
  if (process.argv.includes("--json")) process.stdout.write(JSON.stringify(r, null, 2) + "\n");
  else if (r.ok) {
    const x = r.result;
    process.stdout.write(`Familiar doctor --tidy\n\n[ok]   closed ${x.closed || 0} tab(s); took ${x.ungrouped || 0} tab(s) of yours out of leftover groups and kept them open` + (x.skipped ? `; skipped ${x.skipped} group(s) you are looking at` : "") + "\n");
  } else process.stdout.write(`Familiar doctor --tidy\n\n[FAIL] ${r.error}\n       Next step: reload the extension (node host/doctor.js --reload) and try again, or use Tidy on the Sessions settings page.\n`);
  process.exit(r.ok ? 0 : 1);
} else if (isMain) {
  const report = await runDoctor();
  if (process.argv.includes("--json")) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  else process.stdout.write(render(report) + "\n");
  process.exit(report.ok ? 0 : 1);
}
