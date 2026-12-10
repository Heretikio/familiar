#!/usr/bin/env node
//
// familiar setup | doctor | update
//
//   setup   do everything a script can: the native host launcher and the
//           manifest for every installed browser (Firefox too), the MCP entry
//           for Claude Code and pi, then the extension in each browser
//           profile (the one step that needs a person: setup opens the page,
//           says what to click and, at a terminal, waits until it is done),
//           an end-to-end check, and the offer to set up Familiar for Mac
//           (cloning it first when it is not on this Mac).
//   doctor  the read-only report (host/doctor.js)
//   update  pull this checkout (fast-forward only), reinstall npm packages
//           whose lock changed, rewrite the extension's build list, run setup
//           again when the new code changes it, reload Familiar in every
//           connected browser profile, and offer Familiar for Mac's update
//           (runUpdate)
//
// Safe to run again: each item is checked first and only written when it
// differs. One line per item: ok, fixed, todo (a person must act; the line
// says how), skip. The command line prints only what changed and what is
// left to do, then one summary line. Exit code 0 only when nothing is left to
// do.
//
// Options for both: --yes (answer yes to every question: apply the changes,
// set up or update Familiar for Mac, clone it when missing) and --dry-run
// (say what would change, write nothing). Rarely needed, setup only:
// --profiles "Default,Profile 2" (only these profiles; remembered),
// --no-open (open no extensions page, wait for nothing) and --no-firefox
// (no native host manifest for Firefox; remembered, --firefox undoes it).
// Kept for older scripts: --with-mac (the Mac questions only), --no-wait
// (= --no-open) and --check (the problems only, as a dry run; what update
// runs after a pull).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { MANIFEST_DIRS, askBrowser, pipePath, checkConfig, reloadExtension } from "./doctor.js";
import { configDir } from "./endpoint.js";
import {
  HOST_NAME,
  NODE_MIN,
  GECKO_ID,
  OLD_GECKO_ID,
  FIREFOX,
  readJson,
  unpackedId,
  extensionIdOf,
  folderIdOf,
  profilesFrom,
  profileHas,
  chromiumProfiles,
  stableNode,
  launcherText,
  firefoxHostManifest,
  firefoxProfilesWithFamiliar,
  firefoxOldIdStep,
  findMac,
  macRemoteFrom
} from "./install-facts.js";

export { HOST_NAME, NODE_MIN, unpackedId, profilesFrom, profileHas };

const HOST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_DIR = path.resolve(HOST_DIR, "..");
export const PI_TIMEOUT_S = 190;
export const YES_FLAG = "--yes";

/**
 * Is this the account's real home folder? os.userInfo() reads the account
 * database, not $HOME, so HOME=$(mktemp -d) gives a scratch home that is not.
 */
export function isRealHome(home, realHome = os.userInfo().homedir) {
  try {
    return fs.realpathSync(home) === fs.realpathSync(realHome);
  } catch {
    return path.resolve(home) === path.resolve(realHome);
  }
}

// --- pure helpers ------------------------------------------------------------------

/** The native messaging manifest for a launcher and a set of extension ids. */
export function hostManifest(launcher, ids) {
  return {
    name: HOST_NAME,
    description: "Familiar native messaging host",
    path: launcher,
    type: "stdio",
    allowed_origins: [...new Set(ids)].sort().map((id) => `chrome-extension://${id}/`)
  };
}

/** Extension ids already allowed by an existing manifest (kept: other copies may use them). */
export function allowedIds(manifest) {
  const list = manifest && Array.isArray(manifest.allowed_origins) ? manifest.allowed_origins : [];
  return list.map((o) => (/^chrome-extension:\/\/([a-p]{32})\/$/.exec(String(o)) || [])[1]).filter(Boolean);
}

/** The pi entry, merged into an existing one (its other keys are kept). */
export function piEntry(existing, node, server) {
  const base = existing && typeof existing === "object" ? existing : {};
  return {
    exposure: "direct",
    description: "Familiar: drive the user's own browser (tabs, pages, clicks, forms, screenshots).",
    ...base,
    command: node,
    args: [server],
    timeout: Math.max(Number(base.timeout) || 0, PI_TIMEOUT_S)
  };
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// --- the run ---------------------------------------------------------------------

/**
 * Run setup, then offer Familiar for Mac's setup. deps (tests): home,
 * repoDir, node (the running node; setup records a stable path for it),
 * pathEnv, nodeExists(p), nodeRealpath(p), nodeVersion, platform, run(cmd,
 * args) -> { status, stdout }, has(cmd) -> bool, connected(timeoutMs) ->
 * number of browsers answering, out(line), dryRun, noOpen (noWait is the old
 * name), profiles (array of profile dirs or null), and for the Mac offer:
 * env, interactive, ask, withMac, runShown(cmd, args) -> exit code.
 */
export async function runSetup(deps = {}) {
  const r = await setupSteps(deps);
  // Not after a dry run or a refusal (exit 3): then the offer is only shown.
  const canAct = !deps.dryRun && r.exitCode !== 3;
  const mac = await offerMac(deps, canAct);
  const lines = [...r.lines, ...mac];
  const exitCode = r.exitCode === 3 ? 3 : lines.some((l) => l.state === "todo") ? 1 : 0;
  return { ...r, lines, exitCode };
}

async function setupSteps(deps = {}) {
  const home = deps.home || os.homedir();
  const repoDir = deps.repoDir || REPO_DIR;
  const running = deps.node || process.execPath;
  const picked = stableNode(running, deps.pathEnv !== undefined ? deps.pathEnv : process.env.PATH || "", { exists: deps.nodeExists, realpath: deps.nodeRealpath });
  const node = picked.path;
  const nodeVersion = deps.nodeVersion || process.versions.node;
  const platform = deps.platform || process.platform;
  const out = deps.out || ((l) => process.stdout.write(l + "\n"));

  // The real home folder: list the changes first. A person at a terminal is
  // asked once (Enter means yes); an agent or a script only gets the list
  // unless it passed --yes. Nothing to change: no question. A scratch HOME is
  // never asked.
  if (!deps.dryRun && !deps.allowRealHome && isRealHome(home, deps.realHome || os.userInfo().homedir)) {
    const preview = await setupSteps({ ...deps, dryRun: true, check: true, out: () => {} });
    const changes = preview.lines.filter((l) => l.state === "fixed");
    const interactive = deps.interactive !== undefined ? deps.interactive : !!(process.stdin.isTTY && process.stdout.isTTY);
    // Nothing to write: no question. A script or an agent without --yes still
    // gets no browser window opened and nothing put on the clipboard.
    if (!changes.length) return setupSteps({ ...deps, allowRealHome: true, noOpen: deps.noOpen || !interactive });
    out("Setup will change:");
    for (const c of changes) out(`  - ${c.text.replace(/ \(dry run[^)]*\)$/, "")}`);
    if (!interactive) {
      out(`dry    nothing was changed. Run familiar setup ${YES_FLAG} to apply these changes.`);
      return { ...preview, exitCode: 3, applied: false };
    }
    const yes = await (deps.ask || askYesNo)("Apply these changes? [Y/n] ");
    if (!yes) {
      out("dry    nothing was changed.");
      return { ...preview, exitCode: 3, applied: false };
    }
    return setupSteps({ ...deps, allowRealHome: true, confirmed: true });
  }
  const dry = !!deps.dryRun;
  const quiet = !!deps.quiet;
  const interactive = deps.interactive !== undefined ? deps.interactive : !!(process.stdin.isTTY && process.stdout.isTTY);
  const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const run = deps.run || ((cmd, args) => spawnSync(cmd, args, { encoding: "utf-8" }));
  const has = deps.has || ((cmd) => spawnSync("/bin/sh", ["-c", `command -v ${cmd}`], { encoding: "utf-8" }).status === 0);
  const connected =
    deps.connected ||
    (async (ms) => {
      const a = await askBrowser(pipePath(checkConfig(home).value), ms);
      return a.answered ? Math.max(1, (a.browsers || []).length) : 0;
    });
  const lines = [];
  // quiet (the command line): ok and skip lines are counted, not printed, and
  // after a confirmed change list the changes are not listed a second time.
  // always: printed anyway (the result of something the person just did).
  const say = (state, text, always = false) => {
    lines.push({ state, text });
    if (quiet && !always && (state === "ok" || state === "skip" || (state === "fixed" && deps.confirmed))) return;
    out(`${state.padEnd(6)} ${text}`);
  };
  const write = (file, text, mode) => {
    if (dry) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    if (mode) fs.chmodSync(file, mode);
  };

  if (dry && !deps.check) out("dry    a dry run: these lines show what setup would change; nothing is written.");

  // 1. Node.
  const major = Number(String(nodeVersion).split(".")[0]);
  if (major < NODE_MIN) say("todo", `node ${nodeVersion} at ${running} is older than ${NODE_MIN}: install Node ${NODE_MIN} or newer, then run familiar setup again`);
  else if (picked.stable) say("ok", `node ${nodeVersion}: recording ${node} (${picked.why})`);
  // Still usable now, and the launcher looks for node again if it goes away.
  else say("ok", `node ${nodeVersion}: recording ${node}, which is ${picked.why}: after upgrading node, run familiar setup again`);

  if (platform === "win32") {
    say("todo", "Windows: run ./install.sh <extension-id> from Git Bash (this command covers macOS and Linux)");
    return finish();
  }

  // 1b. The host's dependencies (no package install scripts are run).
  const modules = path.join(repoDir, "host", "node_modules");
  if (fs.existsSync(modules)) say("ok", "host dependencies installed");
  else if (dry) say("fixed", "host dependencies: would run npm ci --ignore-scripts in host/ (dry run)");
  else {
    const npm = run("npm", ["ci", "--ignore-scripts", "--prefix", path.join(repoDir, "host")]);
    if (npm && npm.status === 0) say("fixed", "host dependencies installed (npm ci --ignore-scripts)");
    else say("todo", `host dependencies: npm ci failed; run: cd "${path.join(repoDir, "host")}" && npm ci --ignore-scripts`);
  }

  // 2. Extension id, fixed by the manifest key (the same in every profile and
  // folder). The folder's id from before the key stays allowed, so a profile
  // that has not loaded Familiar again yet keeps working.
  const extDir = path.join(repoDir, "extension");
  const id = extensionIdOf(repoDir);
  const oldId = folderIdOf(repoDir);
  say("ok", `extension id ${id} (fixed by the manifest key, whatever folder it is loaded from)`);

  // 3. The launcher: browsers start native hosts with almost no environment,
  // so it names node by its absolute path (and looks again if that is gone).
  const launcher = path.join(repoDir, "host", "native-host-wrapper.sh");
  const wantLauncher = launcherText(node, path.join(repoDir, "host", "native-host.js"));
  let current = null;
  try {
    current = fs.readFileSync(launcher, "utf-8");
  } catch {}
  if (current === wantLauncher) say("ok", `native host launcher ${launcher} (unchanged)`);
  else {
    write(launcher, wantLauncher, 0o755);
    say("fixed", `native host launcher ${launcher}${dry ? " (dry run: not written)" : ""}`);
  }

  // 4. One manifest per installed browser (per browser, not per profile).
  for (const [label, rel] of MANIFEST_DIRS[platform] || []) {
    const dir = path.join(home, rel);
    if (!fs.existsSync(path.dirname(dir))) {
      say("skip", `${label}: not installed`);
      continue;
    }
    const file = path.join(dir, `${HOST_NAME}.json`);
    const before = readJson(file);
    const want = hostManifest(launcher, [...allowedIds(before), id, oldId]);
    if (before && same(before, want)) say("ok", `native host manifest: ${label} (unchanged)`);
    else {
      write(file, JSON.stringify(want, null, 2) + "\n");
      say("fixed", dry ? `native host manifest: ${label}, would write ${file} (dry run)` : `native host manifest: ${label}, written to ${file}`);
    }
  }

  // 4b. Firefox: its own manifest folder, and add-on ids instead of origins.
  // Written whenever Firefox is installed. Setup cannot tell whether Familiar
  // is used there: a temporary add-on (about:debugging) is often missing from
  // the profile's add-on list, so a manifest is never taken back for that
  // reason. --no-firefox (remembered) leaves Firefox out on purpose and takes
  // Familiar's ids back out of the manifest. The id is familiar@heretik.io
  // (under a domain Heretik holds); OLD_GECKO_ID stays allowed for the
  // transition (install-facts.js says when it goes).
  const ff = FIREFOX[platform];
  if (ff && fs.existsSync(path.join(home, ff.profiles))) {
    const file = path.join(home, ff.manifests, `${HOST_NAME}.json`);
    const before = readJson(file);
    const kept = before && Array.isArray(before.allowed_extensions) ? before.allowed_extensions : [];
    const ours = [GECKO_ID, OLD_GECKO_ID];
    if (!deps.noFirefox) {
      const wantFf = firefoxHostManifest(launcher, [...kept, ...ours]);
      if (before && same(before, wantFf)) say("ok", "native host manifest: Firefox (unchanged)");
      else {
        write(file, JSON.stringify(wantFf, null, 2) + "\n");
        say("fixed", dry ? `native host manifest: Firefox, would write ${file} (dry run)` : `native host manifest: Firefox, written to ${file}`);
      }
      const profilesRoot = path.join(home, ff.profiles);
      const withIt = firefoxProfilesWithFamiliar(profilesRoot);
      const onOld = firefoxProfilesWithFamiliar(profilesRoot, OLD_GECKO_ID).filter((d) => !withIt.includes(d));
      if (withIt.length) say("ok", `Firefox: Familiar is installed in ${withIt.length} profile(s)`);
      for (const dir of onOld) say("todo", `Firefox profile ${path.basename(dir)}: ${firefoxOldIdStep(repoDir)}`);
      if (!withIt.length && !onOld.length)
        say(
          "skip",
          `Firefox: no profile lists Familiar as installed (a temporary add-on from about:debugging does not show there); the native host manifest is written anyway. To add Familiar: ./firefox/build.sh, then in Firefox open about:debugging#/runtime/this-firefox, Load Temporary Add-on, and pick ${path.join(repoDir, "dist", "firefox", "manifest.json")} (docs/guide/firefox.md has the permanent install). To leave Firefox out: familiar setup --no-firefox`
        );
    } else {
      const others = kept.filter((x) => !ours.includes(x));
      if (before && kept.some((x) => ours.includes(x))) {
        if (others.length) write(file, JSON.stringify(firefoxHostManifest(before.path || launcher, others), null, 2) + "\n");
        else if (!dry) {
          try {
            fs.unlinkSync(file);
          } catch {}
        }
        const what = others.length ? `Familiar's ids taken out of ${file} (other add-on ids kept)` : `${file} removed`;
        say("fixed", `native host manifest: Firefox, ${what}${dry ? " (dry run: not changed)" : ""}: left out with --no-firefox`);
      }
      say("skip", "Firefox: left out with --no-firefox (remembered); familiar setup --firefox brings it back");
    }
  } else if (ff) say("skip", "Firefox: not installed");

  // 5. MCP clients.
  const server = path.join(repoDir, "host", "mcp-server.js");
  if (!has("claude")) say("skip", "Claude Code: the claude command is not installed");
  else if (dry) {
    // A dry run must not even start the claude command: it rewrites
    // ~/.claude.json as it starts. Read the user-scope entry from the file.
    const cfg = readJson(path.join(home, ".claude.json"));
    const entry = cfg && cfg.mcpServers && cfg.mcpServers.familiar;
    const args = entry && Array.isArray(entry.args) ? entry.args : [];
    if (args.includes(server) && entry.command === node) say("ok", `Claude Code: "familiar" registered (unchanged)`);
    else say("fixed", `Claude Code: would register "familiar" (user scope): claude mcp add --scope user familiar -- "${node}" "${server}" (dry run)`);
  } else {
    const got = run("claude", ["mcp", "get", "familiar"]);
    const text = String((got && got.stdout) || "");
    const registered = got && got.status === 0;
    if (registered && text.includes(server) && text.includes(node)) say("ok", `Claude Code: "familiar" registered (unchanged)`);
    else {
      if (registered) run("claude", ["mcp", "remove", "familiar", "--scope", "user"]);
      const added = run("claude", ["mcp", "add", "--scope", "user", "familiar", "--", node, server]);
      if (!added || added.status !== 0) say("todo", `Claude Code: registering failed; run: claude mcp add --scope user familiar -- "${node}" "${server}"`);
      else say("fixed", `Claude Code: registered "familiar" (user scope)`);
    }
  }

  const piDir = path.join(home, ".pi", "agent");
  if (fs.existsSync(piDir)) {
    const file = path.join(piDir, "mcp.json");
    const before = readJson(file) || {};
    const servers = before.mcpServers && typeof before.mcpServers === "object" ? before.mcpServers : {};
    const want = piEntry(servers.familiar, node, server);
    if (servers.familiar && same(servers.familiar, want)) say("ok", `pi: ${file} (unchanged)`);
    else {
      if (!dry && fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`);
      write(file, JSON.stringify({ ...before, mcpServers: { ...servers, familiar: want } }, null, 2) + "\n");
      say("fixed", `pi: "familiar" in ${file} (timeout ${PI_TIMEOUT_S} s; the old file was backed up)${dry ? " (dry run)" : ""}`);
    }
  } else say("skip", "pi: ~/.pi/agent does not exist");

  // 6. The extension in each browser profile: the one step a person does.
  // Setup opens the page and says what to click. At a terminal it then waits
  // until Chrome records the extension (a few seconds after Load unpacked),
  // so the person never has to run setup again; Enter stops the wait. Run by
  // a script or an agent, it goes on at once and a rerun (or familiar
  // doctor) sees the result.
  const want = Array.isArray(deps.profiles) && deps.profiles.length ? new Set(deps.profiles) : null;
  const missing = [];
  if (platform === "darwin") {
    for (const p of chromiumProfiles(home, id, want, oldId)) {
      // macOS can refuse to let a terminal read another app's data. Say so
      // rather than skip in silence: the person checks the profiles by hand.
      if (p.unreadable) say("warn", `${p.label}: could not read its profile list (${p.unreadable}); check chrome://extensions in each profile you use with agents, or give the terminal Full Disk Access`);
      else if (p.loaded) say("ok", `${label(p)}: Familiar is loaded from this folder`);
      else missing.push(p);
    }
  }
  const open = !dry && !deps.noOpen && !deps.noWait;
  const waiting = open && missing.length > 0 && interactive && !deps.check;
  if (missing.length && open) run("/bin/sh", ["-c", `printf %s ${JSON.stringify(extDir)} | pbcopy`]);
  for (const m of missing) {
    if (open) run("open", ["-na", m.app, "--args", `--profile-directory=${m.dir}`, "chrome://extensions"]);
    const where = open ? "on the extensions page that just opened" : "in that profile open chrome://extensions and";
    const paste = open ? " (the path is on the clipboard: Cmd+Shift+G, paste, Open)" : "";
    const step = m.oldId
      ? `Familiar still runs under the id it had before the fixed one (${oldId}). To keep its settings, first click Export settings on its Get started page. Then ${where} click Remove on that Familiar card, click Load unpacked and choose ${extDir}${paste}, and click Import settings on the Get started page that opens`
      : `load Familiar: ${where} turn on Developer mode (top right), click Load unpacked and choose ${extDir}${paste}`;
    if (waiting) out(`${"do".padEnd(6)} ${label(m)}: ${step}`);
    else say("todo", `${label(m)}: ${step}. Then run familiar doctor, or familiar setup again`);
  }
  let justLoaded = 0;
  if (waiting) {
    const loaded = await (deps.waitLoaded || waitLoaded)({ home, id, oldId, want, missing, out });
    for (const m of missing) {
      if (loaded.has(profileKey(m))) {
        justLoaded += 1;
        say("ok", `${label(m)}: Familiar is loaded`, true);
      } else say("todo", `${label(m)}: Familiar is not loaded yet; do the step above, then run familiar doctor`);
    }
  }

  // 7. End to end. Not in a check (familiar update reloads the browsers next).
  // A profile that loaded Familiar a moment ago may need a few seconds to
  // start its native host.
  if (deps.check) return finish();
  let answering = await connected(5000);
  for (let i = 0; !answering && justLoaded && i < 3; i++) {
    await sleep(2000);
    answering = await connected(5000);
  }
  if (answering > 0) say("ok", `end to end: ${answering} browser profile(s) answer through the native host`, justLoaded > 0);
  else say("todo", "end to end: no browser answered; open a profile that has Familiar loaded, then run familiar doctor");
  summary();
  // A profile that just loaded Familiar opened the Get started page by itself.
  if (!justLoaded) say("next", `the Get started page shows what is left: chrome-extension://${id}/settings/get-started.html`);
  return finish();

  function label(m) {
    return `${m.label} "${m.name}"`;
  }
  function summary() {
    if (!quiet) return;
    const count = (state) => lines.filter((l) => l.state === state).length;
    const parts = [];
    if (deps.confirmed && count("fixed")) parts.push(`${count("fixed")} change(s) applied`);
    parts.push(`${count("ok")} check(s) passed`);
    out(`${"done".padEnd(6)} ${parts.join(", ")}; familiar doctor shows every check`);
  }
  function finish() {
    const exitCode = lines.some((l) => l.state === "todo") ? 1 : 0;
    return { lines, exitCode, applied: !dry };
  }
}

/** A browser profile's key, the same in every list chromiumProfiles returns. */
function profileKey(p) {
  return `${p.label}/${p.dir}`;
}

/**
 * Waits at a terminal until every profile in missing has Familiar loaded
 * (Chrome writes it to the profile's Preferences a few seconds after Load
 * unpacked), Enter is pressed, or limitMs passes. Returns the keys of the
 * profiles that loaded it.
 */
export async function waitLoaded({ home, id, oldId, want, missing, out, input = process.stdin, limitMs = 15 * 60 * 1000, pollMs = 1500 }) {
  out("       waiting until it is loaded (press Enter to go on without it)");
  const need = new Set(missing.map(profileKey));
  const loaded = new Set();
  let stop = false;
  const rl = readline.createInterface({ input });
  rl.on("line", () => (stop = true));
  rl.on("close", () => (stop = true));
  const t0 = Date.now();
  try {
    while (!stop && Date.now() - t0 < limitMs) {
      for (const p of chromiumProfiles(home, id, want, oldId)) if (p.loaded && need.has(profileKey(p))) loaded.add(profileKey(p));
      if (loaded.size === need.size) break;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  } finally {
    rl.removeAllListeners("close");
    rl.close();
  }
  return loaded;
}

/** This checkout's remote URL (origin, else the first remote), or null. */
function remoteUrl(run, repoDir) {
  const list = run("git", ["-C", repoDir, "remote"]);
  const names = String((list && list.status === 0 && list.stdout) || "").split("\n").map((x) => x.trim()).filter(Boolean);
  const name = names.includes("origin") ? "origin" : names[0];
  if (!name) return null;
  const got = run("git", ["-C", repoDir, "remote", "get-url", name]);
  return got && got.status === 0 ? String(got.stdout || "").trim() || null : null;
}

/**
 * Does the Familiar for Mac repository at `from` answer? git ls-remote with
 * every prompt off (no password, no ssh passphrase or host question) and a
 * time limit.
 */
function macRemoteReachable(run, from, env) {
  const probeEnv = { ...env, GIT_TERMINAL_PROMPT: "0" };
  if (!probeEnv.GIT_SSH_COMMAND) probeEnv.GIT_SSH_COMMAND = "ssh -o BatchMode=yes -o ConnectTimeout=10";
  const got = run("git", ["ls-remote", "--heads", from], { env: probeEnv, timeout: 20000, stdio: ["ignore", "pipe", "pipe"] });
  return !!got && got.status === 0;
}

/**
 * Set by each product when it runs the other one's setup or update, so the
 * other one does not offer this one back (setup or update would loop).
 */
export const CHAINED_ENV = "FAMILIAR_CHAINED";

/** Runs a command on this terminal (the person talks to it), marked as chained. */
function runShownDefault(cmd, args, cwd) {
  return spawnSync(cmd, args, { stdio: "inherit", cwd, env: { ...process.env, [CHAINED_ENV]: "1" } }).status;
}

/**
 * The offer to set up Familiar for Mac, the companion app that lets agents
 * use any Mac app. Installed: one ok line. Found but not installed: asks a
 * person at a terminal (--yes or --with-mac: no question) and runs its own
 * setup, which shows its plan. Not on this Mac: the same question, and the
 * answer yes clones it first, from the same host as this checkout's remote,
 * into ~/git/familiar-mac, when that repository answers (otherwise one skip
 * line: it is optional and may not be published there). No terminal and no --yes, or canAct false (a dry
 * run, or setup was not applied): the one command to run, nothing done.
 * Run by Familiar for Mac's own setup (chained): nothing. Returns the lines
 * it said.
 */
export async function offerMac(deps = {}, canAct = true) {
  const platform = deps.platform || process.platform;
  if (platform !== "darwin") return [];
  const env = deps.env || process.env;
  if (env[CHAINED_ENV]) return [];
  const home = deps.home || os.homedir();
  const repoDir = deps.repoDir || REPO_DIR;
  const out = deps.out || ((l) => process.stdout.write(l + "\n"));
  const run = deps.run || ((cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf-8", ...opts }));
  const runShown = deps.runShown || runShownDefault;
  const lines = [];
  const say = (state, text) => {
    lines.push({ state, text });
    out(`${state.padEnd(6)} ${text}`);
  };
  const what = "Familiar for Mac (lets agents use any Mac app the way Familiar uses the browser)";
  const mac = findMac(home, env);
  if (mac.installed) {
    if (!deps.quiet) say("ok", `Familiar for Mac: installed (${mac.app})${mac.dir ? `; its own check: ${path.join(mac.dir, "familiar-mac")} doctor` : ""}`);
    else lines.push({ state: "ok", text: "Familiar for Mac: installed" });
    return lines;
  }
  const interactive = deps.interactive !== undefined ? deps.interactive : !!(process.stdin.isTTY && process.stdout.isTTY);
  const unasked = !!(deps.withMac || deps.yes);
  const ask = deps.ask || askYesNo;
  let dir = mac.dir;
  if (!dir) {
    const from = macRemoteFrom(remoteUrl(run, repoDir));
    const target = path.join(home, "git", "familiar-mac");
    if (!from) {
      say("next", `${what}: not on this Mac, and this checkout's remote does not say where to clone it from. Clone it into ~/git/familiar-mac, then run familiar setup again`);
      return lines;
    }
    // Offered only when that repository answers: Familiar for Mac is
    // optional and may not be published where this checkout came from. No
    // password or passphrase prompt, and a time limit, so setup never waits.
    if (!macRemoteReachable(run, from, env)) {
      say("skip", `${what}: not on this Mac, and ${from} did not answer (not published there, or no access); setup goes on without it`);
      return lines;
    }
    const oneCommand = `git clone ${from} ~/git/familiar-mac && ~/git/familiar-mac/familiar-mac setup`;
    if (!canAct) {
      say("next", `${what}: not on this Mac. To add it: ${oneCommand}`);
      return lines;
    }
    let go = unasked;
    if (!go && interactive) go = await ask(`Familiar for Mac (lets agents use any Mac app) is not on this Mac. Clone it from ${from} into ~/git/familiar-mac and set it up? It builds and signs the app (a few minutes). [Y/n] `);
    if (!go) {
      say("next", `${what}: not on this Mac. To add it: ${oneCommand}`);
      return lines;
    }
    let busy = false;
    try {
      busy = fs.readdirSync(target).length > 0;
    } catch {}
    if (busy) {
      say("todo", `Familiar for Mac: ${target} exists but is not a Familiar for Mac checkout; move it aside, then run familiar setup again`);
      return lines;
    }
    out(`       cloning ${from} into ${target}`);
    const cloned = runShown("git", ["clone", from, target], home);
    if (cloned !== 0) {
      say("todo", `Familiar for Mac: git clone ended with code ${cloned}; see its lines above, then run: ${oneCommand}`);
      return lines;
    }
    say("fixed", `Familiar for Mac: cloned into ${target}`);
    dir = target;
  } else {
    const later = `${what}: found in ${dir}, not installed yet; set it up with: ${path.join(dir, "familiar-mac")} setup`;
    if (!canAct) {
      say("next", later);
      return lines;
    }
    let go = unasked;
    if (!go && interactive) go = await ask(`Familiar for Mac is in ${dir} but not installed. Set it up now? It builds and signs the app (a few minutes). [Y/n] `);
    if (!go) {
      say("next", later);
      return lines;
    }
  }
  // The person said yes (or passed --yes): its setup shows its plan and does
  // not ask a second time.
  const cmd = path.join(dir, "familiar-mac");
  out(`       running ${cmd} setup`);
  const code = runShown(cmd, ["setup", YES_FLAG], dir);
  if (code === 0) say("ok", "Familiar for Mac: its setup finished");
  else if (code === 3) say("skip", `Familiar for Mac: its setup changed nothing; run ${cmd} setup when you want it`);
  else say("todo", `Familiar for Mac: its setup ended with code ${code}; see its lines above, then run ${cmd} doctor`);
  return lines;
}

/** Ask a yes/no question on the terminal; Enter means yes. */
export function askYesNo(question, input = process.stdin, output = process.stdout) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, output });
    rl.question(question, (answer) => {
      rl.close();
      resolve(/^(y|yes)?$/i.test(String(answer).trim()));
    });
  });
}

/**
 * familiar setup --check: setup's checks as a quiet dry run. Returns only the
 * lines setup would change (fixed) or a person must act on (todo); no
 * end-to-end check and no Familiar for Mac offer. familiar update runs it
 * after a pull.
 */
export async function runSetupCheck(deps = {}) {
  const r = await setupSteps({ ...deps, dryRun: true, check: true, out: () => {} });
  const lines = r.lines.filter((l) => l.state === "fixed" || l.state === "todo");
  return { lines, exitCode: lines.length ? 1 : 0 };
}

/** The line of a command's output worth showing: its first error, else its first line. */
function firstLine(res) {
  const all = `${(res && res.stderr) || ""}\n${(res && res.stdout) || ""}`.split("\n").map((l) => l.trim()).filter(Boolean);
  return all.find((l) => /^(fatal|error):/i.test(l)) || all[0] || (res && res.error ? String(res.error.message || res.error) : `exit code ${res && res.status}`);
}

/**
 * The setup checks of the code just pulled, in a new node process (this one
 * still runs the code from before the pull). Returns { lines } or { error }.
 */
function setupCheckProcess(repoDir, run) {
  const r = run(process.execPath, [path.join(repoDir, "host", "setup.js"), "setup", "--check"], { cwd: repoDir });
  if (!r || (r.status !== 0 && r.status !== 1)) return { error: firstLine(r) };
  const lines = String(r.stdout || "")
    .split("\n")
    .map((l) => /^(fixed|todo)\s+(.*)$/.exec(l))
    .filter(Boolean)
    .map((m) => ({ state: m[1], text: m[2] }));
  return { lines };
}

/**
 * familiar update: bring this checkout up to date and make everything use it.
 *
 *   1. refuse when tracked files have local changes
 *   2. git pull --ff-only from the branch's upstream (a diverged checkout is
 *      refused, with the way out)
 *   3. npm ci --ignore-scripts in each folder whose package-lock.json changed
 *      (host/ always; an optional folder only when its packages are installed)
 *   4. node host/build-list.js when extension/ changed
 *   5. the setup checks of the new code, quietly: only problems are shown
 *   6. reload Familiar in every connected browser profile
 *   7. offer Familiar for Mac's own update, when it is installed
 *
 * deps (tests): repoDir, home, env, platform, out(line), run(cmd, args, opts)
 * -> { status, stdout, stderr } (git, npm, node), node, reload(), checks() ->
 * { lines } or { error }, dryRun, withMac, yes, interactive, ask(question),
 * runShown(cmd, args, cwd) -> exit code.
 */
export async function runUpdate(deps = {}) {
  const repo = deps.repoDir || REPO_DIR;
  const out = deps.out || ((l) => process.stdout.write(l + "\n"));
  const run = deps.run || ((cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf-8", ...opts }));
  const reload = deps.reload || reloadExtension;
  const checks = deps.checks || (async () => setupCheckProcess(repo, run));
  const dry = !!deps.dryRun;
  const lines = [];
  const say = (state, text) => {
    lines.push({ state, text });
    out(`${state.padEnd(6)} ${text}`);
  };
  const done = () => ({ lines, exitCode: lines.some((l) => l.state === "todo") ? 1 : 0 });
  const git = (...args) => run("git", ["-C", repo, ...args]);
  const head = () => {
    const r = git("rev-parse", "HEAD");
    return r && r.status === 0 ? String(r.stdout || "").trim() : null;
  };
  const short = (sha) => (sha ? sha.slice(0, 7) : "?");
  const localChanges = () => {
    const r = git("status", "--porcelain", "--untracked-files=no");
    if (!r || r.status !== 0) return { error: firstLine(r) };
    return { files: String(r.stdout || "").split("\n").map((l) => l.trim()).filter(Boolean) };
  };

  if (dry) out("dry    a dry run: these lines show what update would do; nothing is pulled, installed or reloaded.");

  // 1. Local changes to tracked files: a pull could mix them with the new
  // code, so nothing is pulled. Untracked files do not count.
  const before = localChanges();
  if (before.error) {
    say("todo", `${repo} is not a git checkout (${before.error}); nothing was pulled`);
    return done();
  }
  if (before.files.length) {
    const shown = before.files.slice(0, 5).join(", ") + (before.files.length > 5 ? ", ..." : "");
    say("todo", `${repo} has local changes (${shown}); nothing was pulled. Commit them, or set them aside with: git -C "${repo}" stash, then run familiar update again`);
    return done();
  }

  // 2. Pull, fast-forward only.
  const up = git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}");
  const upstream = up && up.status === 0 ? String(up.stdout || "").trim() : "";
  if (!upstream) {
    say("todo", `this branch has no upstream to pull from (${firstLine(up)}); nothing was pulled. Set one with: git -C "${repo}" branch --set-upstream-to <remote>/<branch>, then run familiar update again`);
    return done();
  }
  if (dry) {
    say("fixed", `would run git pull --ff-only from ${upstream} (dry run)`);
    say("fixed", "would run npm ci --ignore-scripts in each folder whose package-lock.json changed (dry run)");
    say("fixed", "would run node host/build-list.js if extension/ changed (dry run)");
    say("fixed", "would run the setup checks, and setup itself when the new code changes it (dry run)");
    say("fixed", "would reload Familiar in every connected browser profile (dry run)");
    await updateMac(deps, say, out);
    out("dry    nothing was changed.");
    return done();
  }
  const from = head();
  const pulled = git("pull", "--ff-only");
  if (!pulled || pulled.status !== 0) {
    const why = firstLine(pulled);
    const text = `${(pulled && pulled.stderr) || ""}${(pulled && pulled.stdout) || ""}`;
    if (/fast-forward|diverg/i.test(text)) {
      say("todo", `this checkout has commits of its own, so it cannot fast-forward to ${upstream} (${why}); nothing was changed. Rebase them with: git -C "${repo}" pull --rebase (or move them to a branch), then run familiar update again`);
    } else say("todo", `git pull --ff-only from ${upstream} failed (${why}); nothing was changed. Fix that, then run familiar update again`);
    return done();
  }
  const to = head();
  let files = [];
  if (!to || to === from) say("ok", `git pull --ff-only: already up to date with ${upstream} (${short(to)})`);
  else {
    const diff = git("diff", "--name-only", from, to);
    const count = git("rev-list", "--count", `${from}..${to}`);
    const n = count && count.status === 0 ? String(count.stdout || "").trim() : "?";
    if (!diff || diff.status !== 0) {
      say("ok", `pulled ${n} commit(s) from ${upstream}: ${short(from)}..${short(to)}`);
      say("todo", `could not list the files that changed (${firstLine(diff)}): run npm ci --ignore-scripts in host/ and node host/build-list.js by hand`);
    } else {
      files = String(diff.stdout || "").split("\n").map((l) => l.trim()).filter(Boolean);
      say("ok", `pulled ${n} commit(s) from ${upstream}: ${short(from)}..${short(to)}, ${files.length} file(s) changed`);
    }
  }

  // 3. npm packages, for each package-lock.json that changed (and still exists).
  const lockDirs = [...new Set(files.filter((f) => path.posix.basename(f) === "package-lock.json" && fs.existsSync(path.join(repo, f))).map((f) => path.posix.dirname(f)))].sort();
  if (!lockDirs.length) say("ok", "npm packages: no package-lock.json changed");
  for (const d of lockDirs) {
    const dir = path.join(repo, d);
    const where = d === "." ? "the top folder" : `${d}/`;
    // host/ is needed; any other folder (the code mode worker) is optional
    // and only updated where someone installed it.
    if (d !== "host" && !fs.existsSync(path.join(dir, "node_modules"))) {
      say("skip", `${where}: its package-lock.json changed, but its packages are not installed here (optional)`);
      continue;
    }
    out(`       running npm ci --ignore-scripts in ${where}`);
    const r = run("npm", ["ci", "--ignore-scripts", "--prefix", dir]);
    if (r && r.status === 0) say("ok", `${where}: packages installed from the new package-lock.json (npm ci --ignore-scripts)`);
    else say("todo", `${where}: npm ci failed (${firstLine(r)}); run: cd "${dir}" && npm ci --ignore-scripts`);
  }

  // 4. The extension's build list and stamp.
  if (files.some((f) => f.startsWith("extension/"))) {
    const script = path.join(repo, "host", "build-list.js");
    const r = run(deps.node || process.execPath, [script], { cwd: repo });
    if (!r || r.status !== 0) say("todo", `extension/ changed, but node host/build-list.js failed (${firstLine(r)}); run it by hand: node "${script}"`);
    else {
      say("ok", `extension/ changed: build list and stamp rewritten (${firstLine(r)})`);
      const now = localChanges();
      if (now.files && now.files.length) {
        say("todo", `node host/build-list.js left local changes (${now.files.join(", ")}): the pulled build list was out of date. Commit them or report it; familiar update pulls nothing while they are there`);
      }
    }
  } else say("ok", "extension/: unchanged");

  // 5. The setup checks of the new code. When it would change something,
  // setup itself runs (the new code, in a new process): at a terminal it
  // lists the changes and asks once, with --yes it applies them; otherwise
  // it lists them and says to run familiar setup --yes. Steps only a person
  // can do are listed.
  const c = await checks();
  if (c.error) say("todo", `the setup checks did not run (${c.error}); run familiar setup --dry-run to see them`);
  else if (!c.lines.length) say("ok", "setup checks: nothing to fix");
  else if (c.lines.some((l) => l.state === "fixed")) {
    const n = c.lines.filter((l) => l.state === "fixed").length;
    out(`       the new code changes ${n} setup item(s): running familiar setup`);
    const runShown = deps.runShown || runShownDefault;
    const code = runShown(deps.node || process.execPath, [path.join(repo, "host", "setup.js"), "setup", ...(deps.yes ? [YES_FLAG] : [])], repo);
    if (code === 0) say("ok", "setup: up to date with the new code");
    else if (code === 3) say("todo", "setup: its changes were not applied; run familiar setup");
    else say("todo", "setup: it left steps for you (see its lines above); then run familiar doctor");
  } else {
    for (const l of c.lines) say("todo", `setup: ${l.text}`);
  }

  // 6. Reload every connected profile, one line each.
  const r = await reload({});
  for (const b of r.browsers || []) {
    say(b.ok ? "ok" : "todo", b.ok ? `${b.name}: ${(b.before && b.before.build) || "?"} -> ${(b.after && b.after.build) || "?"} reloaded` : `${b.name}: ${b.error}`);
  }
  if (!(r.browsers || []).length) say("todo", r.error || "no browser answered");
  out("next   a Claude Code session that is already running may need /mcp to reconnect");

  // 7. Familiar for Mac.
  await updateMac(deps, say, out);
  return done();
}

/**
 * The offer to run Familiar for Mac's own update, when it is installed and
 * its checkout is found (as setup finds it). Not found or not installed, or
 * run by Familiar for Mac's own update (chained): nothing is said. A person
 * at a terminal is asked; --yes (or --with-mac) runs it without asking;
 * otherwise the command is shown.
 */
async function updateMac(deps, say, out) {
  if ((deps.platform || process.platform) !== "darwin") return;
  const env = deps.env || process.env;
  if (env[CHAINED_ENV]) return;
  const mac = findMac(deps.home || os.homedir(), env);
  if (!mac.dir || !mac.installed) return;
  const cmd = path.join(mac.dir, "familiar-mac");
  const unasked = !!(deps.withMac || deps.yes);
  if (deps.dryRun) {
    say("fixed", `would ${unasked ? "run" : "offer to run"} Familiar for Mac's update: ${cmd} update (dry run)`);
    return;
  }
  const interactive = deps.interactive !== undefined ? deps.interactive : !!(process.stdin.isTTY && process.stdout.isTTY);
  let go = unasked;
  if (!go && interactive) go = await (deps.ask || askYesNo)(`Familiar for Mac is installed from ${mac.dir}. Run its update too? It pulls, rebuilds and reinstalls the app. [Y/n] `);
  if (!go) {
    say("next", `Familiar for Mac: update it too with: ${cmd} update`);
    return;
  }
  out(`       running ${cmd} update`);
  const runShown = deps.runShown || runShownDefault;
  const code = runShown(cmd, ["update"], mac.dir);
  if (code === 0) say("ok", "Familiar for Mac: its update finished");
  else say("todo", `Familiar for Mac: its update ended with code ${code}; see its lines above, then run ${cmd} doctor`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const USAGE = `Usage:
  familiar setup [${YES_FLAG}] [--dry-run]    set up Familiar on this computer, then offer Familiar for Mac
  familiar update [${YES_FLAG}] [--dry-run]   pull this checkout and bring everything up to date
  familiar doctor                       check everything, change nothing

  ${YES_FLAG}       answer yes to every question (for scripts and agents)
  --dry-run   show what would change, change nothing

Rarely needed: setup --profiles "Default,Profile 2" (only these browser
profiles; remembered), setup --no-open (open no extensions page), setup
--no-firefox (leave Firefox out: no native host manifest for it; remembered,
setup --firefox undoes it).
`;
if (isMain) {
  // Output piped into head and closed early is not an error.
  process.stdout.on("error", (e) => (e && e.code === "EPIPE" ? process.exit(0) : null));
  const args = process.argv.slice(2);
  // An explicit command only: a typo or --help must never start a setup.
  const cmd = args[0] || "help";
  const opt = (name) => args.includes(name);
  const profilesArg = (() => {
    const i = args.indexOf("--profiles");
    return i >= 0 && args[i + 1] ? args[i + 1].split(",").map((s) => s.trim()).filter(Boolean) : null;
  })();
  const yes = opt(YES_FLAG);
  if (cmd === "doctor") {
    const r = spawnSync(process.execPath, [path.join(HOST_DIR, "doctor.js"), ...args.slice(1)], { stdio: "inherit" });
    process.exit(r.status ?? 1);
  } else if (cmd === "update") {
    // --with-mac: kept for older scripts (--yes covers it).
    const known = new Set(["--dry-run", "--with-mac", YES_FLAG]);
    const unknown = args.slice(1).filter((a) => !known.has(a));
    if (unknown.length) {
      process.stdout.write(`Unknown option ${unknown[0]}.\n${USAGE}`);
      process.exit(2);
    }
    const r = await runUpdate({ dryRun: opt("--dry-run"), withMac: opt("--with-mac"), yes });
    process.exit(r.exitCode);
  } else if (cmd === "setup") {
    // --check, --no-wait and --with-mac: kept for update and older scripts.
    const known = new Set(["--dry-run", "--check", "--no-wait", "--no-open", "--with-mac", "--firefox", "--no-firefox", "--profiles", YES_FLAG, ...(profilesArg ? [args[args.indexOf("--profiles") + 1]] : [])]);
    const unknown = args.slice(1).filter((a) => !known.has(a));
    if (unknown.length) {
      process.stdout.write(`Unknown option ${unknown[0]}.\n${USAGE}`);
      process.exit(2);
    }
    // --profiles is remembered (once setup has applied), so profiles not used
    // with agents are never nagged.
    const saved = path.join(configDir(), "setup.json");
    let remembered = {};
    try {
      remembered = JSON.parse(fs.readFileSync(saved, "utf-8")) || {};
    } catch {}
    let profiles = profilesArg;
    if (!profiles) profiles = remembered.profiles || null;
    // --no-firefox: leave Firefox out (no native host manifest for it).
    // Remembered like --profiles; --firefox undoes it. A setup.json from an
    // older build may hold firefox: true, which means the same as nothing.
    const noFirefox = opt("--no-firefox") || (!opt("--firefox") && remembered.firefox === false);
    if (opt("--check")) {
      const c = await runSetupCheck({ profiles, noFirefox });
      for (const l of c.lines) process.stdout.write(`${l.state.padEnd(6)} ${l.text}\n`);
      process.exit(c.exitCode);
    }
    const r = await runSetup({ dryRun: opt("--dry-run"), noOpen: opt("--no-open") || opt("--no-wait"), withMac: opt("--with-mac"), yes, profiles, noFirefox, allowRealHome: yes, quiet: true });
    const firefoxArg = opt("--no-firefox") ? false : opt("--firefox") ? true : null;
    if ((profilesArg || firefoxArg !== null) && r.applied) {
      try {
        fs.mkdirSync(path.dirname(saved), { recursive: true });
        const keep = { ...remembered, ...(profilesArg ? { profiles: profilesArg } : {}), ...(firefoxArg !== null ? { firefox: firefoxArg } : {}) };
        fs.writeFileSync(saved, JSON.stringify(keep, null, 2) + "\n");
      } catch {}
    }
    process.exit(r.exitCode);
  } else {
    process.stdout.write(USAGE);
    process.exit(cmd === "help" || cmd === "--help" || cmd === "-h" ? 0 : 2);
  }
}
