#!/usr/bin/env node
// familiar setup against a scratch home folder: never the real one. Covers
// the fixed extension id (from the manifest key) and the folder id it
// replaced, the launcher, one manifest per
// installed browser (others skipped and said so), Claude Code and pi
// registration, the profile check (no waiting for Load unpacked), a node path
// that survives upgrades, Firefox, the Familiar for Mac offer, idempotence,
// --dry-run, and the CLI never starting a setup on --help or an unknown option.
// familiar update has its own file, update.test.mjs.
//
// Run: node host/test/setup.test.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ok, section, finish } from "./sessions/_bridge.mjs";
import { runSetup, offerMac, waitLoaded, isRealHome, askYesNo, YES_FLAG, unpackedId, hostManifest, allowedIds, piEntry, profilesFrom, profileHas, HOST_NAME } from "../setup.js";
import { stableNode, isVersionedNode, launcherText, launcherNode, shQuote, firefoxProfilesWithFamiliar, macRemoteFrom, findMac, GECKO_ID, OLD_GECKO_ID, keyId, extensionIdOf, folderIdOf } from "../install-facts.js";
import { GECKO_ID as BUILD_GECKO_ID } from "../../firefox/manifest.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-setup-"));

section("the extension id is fixed by the manifest key");
// Chrome's rule with a key: SHA-256 of the key's DER bytes, first 32 hex
// digits, 0-f mapped to a-p. The folder plays no part.
const FIXED_ID = "kelihhhoojpjjjjkbijimbpieakdkble";
const REAL_REPO = path.resolve(HERE, "..", "..");
const realKey = JSON.parse(fs.readFileSync(path.join(REAL_REPO, "extension", "manifest.json"), "utf-8")).key;
ok(keyId(realKey) === FIXED_ID, "the manifest key gives the fixed id");
ok(extensionIdOf(REAL_REPO) === FIXED_ID, "this checkout's id is the fixed one, wherever it is");

section("the folder id it replaced (still allowed during the move)");
// Chrome's rule without a key: SHA-256 of the folder path, mapped the same way.
// (Checked once against the id Chrome gave a real unpacked install.)
ok(unpackedId("/Users/someone/git/familiar/extension") === "jhlncnnnifdfpfnejdjhfffpmmjnnmfc", "the id Chrome gives an unpacked install of that folder");
ok(/^[a-p]{32}$/.test(unpackedId("/some/where")), "32 letters a to p");
{
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-nokey-"));
  fs.mkdirSync(path.join(bare, "extension"));
  fs.writeFileSync(path.join(bare, "extension", "manifest.json"), JSON.stringify({ manifest_version: 3, name: "x" }));
  ok(extensionIdOf(bare) === folderIdOf(bare) && folderIdOf(bare) !== FIXED_ID, "a manifest without a key falls back to the folder id");
  fs.rmSync(bare, { recursive: true, force: true });
}

section("pure parts");
ok(JSON.stringify(allowedIds({ allowed_origins: ["chrome-extension://abcdefghijklmnopabcdefghijklmnop/", "https://x/"] })) === '["abcdefghijklmnopabcdefghijklmnop"]', "ids already allowed are read back");
const m = hostManifest("/l.sh", ["b".repeat(32), "a".repeat(32), "a".repeat(32)]);
ok(m.name === HOST_NAME && m.allowed_origins.length === 2 && m.type === "stdio", "one origin per id, no duplicates");
const pe = piEntry({ exposure: "codemode", timeout: 300, extra: 1 }, "/n", "/s.js");
ok(pe.command === "/n" && pe.args[0] === "/s.js" && pe.timeout === 300 && pe.exposure === "codemode" && pe.extra === 1, "pi: other keys kept, a longer timeout kept");
ok(piEntry(null, "/n", "/s.js").timeout === 190, "pi: 190 s by default");
ok(JSON.stringify(profilesFrom({ profile: { info_cache: { Default: { name: "Personal" }, "Profile 2": { name: "Work" } } } })) === '[{"dir":"Default","name":"Personal"},{"dir":"Profile 2","name":"Work"}]', "profiles from Local State");
ok(profileHas([null, { extensions: { settings: { abc: {} } } }], "abc") && !profileHas([{}], "abc"), "a profile that has the extension");

section("a first run in a scratch home");
const home = path.join(tmp, "home");
const repo = path.join(tmp, "repo");
fs.mkdirSync(path.join(repo, "extension"), { recursive: true });
fs.mkdirSync(path.join(repo, "host"), { recursive: true });
fs.copyFileSync(path.join(REAL_REPO, "extension", "manifest.json"), path.join(repo, "extension", "manifest.json"));
// Chrome and Brave are installed; Chrome already has a manifest from an older copy.
const chromeNm = path.join(home, "Library/Application Support/Google/Chrome/NativeMessagingHosts");
const braveRoot = path.join(home, "Library/Application Support/BraveSoftware/Brave-Browser");
fs.mkdirSync(chromeNm, { recursive: true });
fs.mkdirSync(braveRoot, { recursive: true });
fs.writeFileSync(path.join(chromeNm, `${HOST_NAME}.json`), JSON.stringify({ allowed_origins: ["chrome-extension://abcdefghijklmnopabcdefghijklmnop/"] }));
// Chrome profiles: one has the extension under its fixed id, one does not,
// and one still has it under the folder id from before the manifest key.
const chromeRoot = path.join(home, "Library/Application Support/Google/Chrome");
const id = FIXED_ID;
const oldId = unpackedId(fs.realpathSync(path.join(repo, "extension")));
fs.writeFileSync(path.join(chromeRoot, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Personal" }, "Profile 2": { name: "Work" }, "Profile 3": { name: "Old" } } } }));
fs.mkdirSync(path.join(chromeRoot, "Default"), { recursive: true });
fs.mkdirSync(path.join(chromeRoot, "Profile 2"), { recursive: true });
fs.mkdirSync(path.join(chromeRoot, "Profile 3"), { recursive: true });
fs.writeFileSync(path.join(chromeRoot, "Default", "Secure Preferences"), JSON.stringify({ extensions: { settings: { [id]: { path: "x" } } } }));
fs.writeFileSync(path.join(chromeRoot, "Profile 3", "Secure Preferences"), JSON.stringify({ extensions: { settings: { [oldId]: { path: "x" } } } }));
fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
fs.writeFileSync(path.join(home, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));

const calls = [];
let claudeHas = false;
const run = (cmd, args) => {
  calls.push([cmd, ...args]);
  if (cmd === "claude" && args[1] === "get") return { status: claudeHas ? 0 : 1, stdout: claudeHas ? `Command: /opt/node/bin/node\nArgs: ${path.join(repo, "host", "mcp-server.js")}` : "" };
  if (cmd === "claude" && args[1] === "add") claudeHas = true;
  if (cmd === "npm") fs.mkdirSync(path.join(args[args.indexOf("--prefix") + 1], "node_modules"), { recursive: true });
  return { status: 0, stdout: "" };
};
const lines = [];
const deps = { home, repoDir: repo, node: "/opt/node/bin/node", nodeVersion: "22.1.0", platform: "darwin", run, has: (c) => c === "claude", connected: async () => 1, sleep: async () => {}, out: (l) => lines.push(l), noWait: true, interactive: false };
let r = await runSetup(deps);
const text = lines.join("\n");
ok(/^ok\s+node 22\.1\.0/m.test(text), "node checked");
ok(calls.some((c) => c[0] === "npm" && c.includes("--ignore-scripts")) && /^fixed\s+host dependencies installed/m.test(text), "host dependencies installed without package scripts");
ok(new RegExp(`^ok\\s+extension id ${id} \\(fixed by the manifest key`, "m").test(text), "the fixed extension id reported");
const launcher = path.join(repo, "host", "native-host-wrapper.sh");
ok(fs.readFileSync(launcher, "utf-8") === launcherText("/opt/node/bin/node", path.join(repo, "host", "native-host.js")), "the launcher names node by absolute path");
ok(/^ok\s+node 22\.1\.0: recording \/opt\/node\/bin\/node \(the node that runs setup\)/m.test(text), "the recorded node is named");
const chromeM = JSON.parse(fs.readFileSync(path.join(chromeNm, `${HOST_NAME}.json`), "utf-8"));
ok(chromeM.path === launcher && chromeM.allowed_origins.includes(`chrome-extension://${id}/`) && chromeM.allowed_origins.includes("chrome-extension://abcdefghijklmnopabcdefghijklmnop/"), "Chrome's manifest: this launcher, this id, the older id kept");
ok(chromeM.allowed_origins.includes(`chrome-extension://${oldId}/`), "and the folder id from before the key, so a profile not yet moved keeps working");
ok(fs.existsSync(path.join(braveRoot, "NativeMessagingHosts", `${HOST_NAME}.json`)) && /^fixed\s+native host manifest: Brave Browser, written to /m.test(text), "Brave's manifest written, and the line says where");
ok(/^skip\s+Microsoft Edge: not installed/m.test(text) && !fs.existsSync(path.join(home, "Library/Application Support/Microsoft Edge")), "a browser that is not installed is skipped, said so, and nothing is created for it");
ok(calls.some((c) => c.join(" ") === `claude mcp add --scope user familiar -- /opt/node/bin/node ${path.join(repo, "host", "mcp-server.js")}`) && /^fixed\s+Claude Code: registered "familiar" \(user scope\)/m.test(text), "Claude Code: user scope, name familiar");
const pi = JSON.parse(fs.readFileSync(path.join(home, ".pi", "agent", "mcp.json"), "utf-8"));
ok(pi.mcpServers.other && pi.mcpServers.familiar.timeout === 190 && pi.mcpServers.familiar.args[0] === path.join(repo, "host", "mcp-server.js"), "pi: merged, other servers kept, timeout 190");
ok(fs.readdirSync(path.join(home, ".pi", "agent")).some((f) => f.startsWith("mcp.json.bak-")), "pi: the old file was backed up");
ok(/^ok\s+Google Chrome "Personal": Familiar is loaded/m.test(text) && /^todo\s+Google Chrome "Work": load Familiar.*Then run familiar doctor, or familiar setup again/m.test(text), "profiles: loaded, and one with the exact step to load it and what to run after");
ok(new RegExp(`^todo\\s+Google Chrome "Old": Familiar still runs under the id it had before the fixed one \\(${oldId}\\)\\. To keep its settings, first click Export settings.*Remove.*Load unpacked.*Import settings`, "m").test(text), "a profile on the old id: export, remove and load again, import");
ok(!calls.some((c) => c[0] === "open"), "--no-open: no extensions page opened");
ok(/^next\s+the Get started page shows what is left: chrome-extension:\/\//m.test(text), "points at the Get started page");
ok(r.exitCode === 1, "exit 1 while a profile still needs a person");

section("a second run changes nothing");
lines.length = 0;
calls.length = 0;
const piBefore = fs.readFileSync(path.join(home, ".pi", "agent", "mcp.json"), "utf-8");
r = await runSetup({ ...deps, profiles: ["Default"] });
const again = lines.join("\n");
ok(!/^fixed/m.test(again), `nothing fixed the second time (${lines.filter((l) => l.startsWith("fixed")).join(" | ")})`);
ok(/native host launcher .*\(unchanged\)/.test(again) && /Claude Code: "familiar" registered \(unchanged\)/.test(again) && /pi: .*\(unchanged\)/.test(again), "each item says unchanged");
ok(fs.readFileSync(path.join(home, ".pi", "agent", "mcp.json"), "utf-8") === piBefore, "pi file untouched");
ok(r.exitCode === 0 && !/Work/.test(again), "--profiles Default: the other profile is not nagged, exit 0");

section("--dry-run writes nothing");
const home2 = path.join(tmp, "home2");
fs.mkdirSync(path.join(home2, "Library/Application Support/Google/Chrome"), { recursive: true });
const repo2 = path.join(tmp, "repo2");
fs.mkdirSync(path.join(repo2, "extension"), { recursive: true });
fs.mkdirSync(path.join(repo2, "host"), { recursive: true });
lines.length = 0;
await runSetup({ ...deps, home: home2, repoDir: repo2, dryRun: true, has: () => false });
ok(!fs.existsSync(path.join(home2, "Library/Application Support/Google/Chrome/NativeMessagingHosts")) && !fs.existsSync(path.join(repo2, "host", "native-host-wrapper.sh")), "no file written");
ok(lines.some((l) => /dry run/.test(l)), "and says so");

section("a profile list that cannot be read is reported, not skipped in silence");
const home3 = path.join(tmp, "home3");
const vivaldi = path.join(home3, "Library/Application Support/Vivaldi");
fs.mkdirSync(vivaldi, { recursive: true });
fs.writeFileSync(path.join(vivaldi, "Local State"), "{not json");
lines.length = 0;
await runSetup({ ...deps, home: home3, has: () => false });
ok(/^warn\s+Vivaldi: could not read its profile list/m.test(lines.join("\n")), "unreadable Local State: a warn line that says what to do");

section("the real home folder: changes shown first; a person is asked, a script needs --yes");
const freshHome = (name) => {
  const h = path.join(tmp, name);
  fs.mkdirSync(path.join(h, "Library/Application Support/Google/Chrome"), { recursive: true });
  fs.mkdirSync(path.join(h, ".pi", "agent"), { recursive: true });
  return h;
};
const repo4 = path.join(tmp, "repo4");
fs.mkdirSync(path.join(repo4, "extension"), { recursive: true });
fs.mkdirSync(path.join(repo4, "host", "node_modules"), { recursive: true });
const manifestIn = (h) => path.join(h, "Library/Application Support/Google/Chrome/NativeMessagingHosts", `${HOST_NAME}.json`);
const written = (h) => fs.existsSync(manifestIn(h)) || fs.existsSync(path.join(h, ".pi", "agent", "mcp.json"));
ok(isRealHome(repo4, repo4) && !isRealHome(repo4, home), "isRealHome compares against the account's home, not $HOME");

// Not a terminal (an agent or a script): a dry run, nothing started or written.
let h = freshHome("home-script");
lines.length = 0;
calls.length = 0;
let asked = 0;
const ask = (answer) => async () => ((asked += 1), answer);
// realHome = the scratch home stands in for the account's real home.
r = await runSetup({ ...deps, home: h, repoDir: repo4, realHome: h, interactive: false, ask: ask(true), noWait: false });
let g = lines.join("\n");
ok(!written(h) && !fs.existsSync(path.join(repo4, "host", "native-host-wrapper.sh")), "not a terminal: nothing written");
ok(!calls.some((c) => c[0] === "npm" || c[0] === "claude" || c[0] === "open" || c[0] === "/bin/sh"), "no npm, the claude command not even started, no browser opened, no clipboard");
ok(/^Setup will change:$/m.test(g) && /^  - native host manifest: Google Chrome, would write /m.test(g) && /^  - Claude Code: would register "familiar"/m.test(g) && /^  - pi: "familiar" in /m.test(g) && !/\(dry run/.test(g), "the change list is shown, one item each");
ok(!/^(ok|skip|todo)\s/m.test(g.slice(0, g.indexOf("dry    nothing was changed"))), "and nothing else: no ok, skip or todo lines before it");
ok(new RegExp(`^dry\\s+nothing was changed\\. Run familiar setup ${YES_FLAG}`, "m").test(g) && asked === 0 && r.exitCode === 3, "it names --yes, asks nobody, exit 3");

// --yes: applied without a question.
h = freshHome("home-yes");
asked = 0;
r = await runSetup({ ...deps, home: h, repoDir: repo4, realHome: h, interactive: false, allowRealHome: true, ask: ask(false), has: () => false });
ok(fs.existsSync(manifestIn(h)) && asked === 0 && r.applied === true, "--yes: written, no question");

// A terminal, answer yes (Enter).
h = freshHome("home-tty-yes");
lines.length = 0;
asked = 0;
r = await runSetup({ ...deps, home: h, repoDir: repo4, realHome: h, interactive: true, ask: ask(true), has: () => false });
g = lines.join("\n");
ok(asked === 1 && fs.existsSync(manifestIn(h)) && /would write/.test(g) && /written to /.test(g) && r.applied === true, "a terminal: the list, one question, then applied");

// A terminal, answer no.
h = freshHome("home-tty-no");
lines.length = 0;
asked = 0;
r = await runSetup({ ...deps, home: h, repoDir: repo4, realHome: h, interactive: true, ask: ask(false), has: () => false });
ok(asked === 1 && !written(h) && /^dry\s+nothing was changed\.$/m.test(lines.join("\n")) && r.exitCode === 3, "a terminal, answered no: nothing written");

// Nothing to change: no question at all.
asked = 0;
lines.length = 0;
const homeDone = path.join(tmp, "home-yes");
r = await runSetup({ ...deps, home: homeDone, repoDir: repo4, realHome: homeDone, interactive: true, ask: ask(true), has: () => false });
ok(asked === 0 && !lines.some((l) => /^fixed/.test(l)), `already set up: nothing to ask (${lines.filter((l) => /^fixed/.test(l)).join(" | ")})`);

// Nothing to change, a profile still without Familiar: a terminal gets the
// page opened; a script or an agent without --yes gets the step only.
{
  const hn = path.join(tmp, "home-yes");
  const rootN = path.join(hn, "Library/Application Support/Google/Chrome");
  fs.mkdirSync(path.join(rootN, "Default"), { recursive: true });
  fs.writeFileSync(path.join(rootN, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Personal" } } } }));
  calls.length = 0;
  lines.length = 0;
  r = await runSetup({ ...deps, home: hn, repoDir: repo4, realHome: hn, interactive: false, noWait: false, has: () => false });
  ok(!calls.some((c) => c[0] === "open" || c[0] === "/bin/sh") && /^todo\s+Google Chrome "Personal": load Familiar: in that profile open chrome:\/\/extensions/m.test(lines.join("\n")), "no terminal, nothing to write: no page opened, no clipboard, the step");
  calls.length = 0;
  r = await runSetup({ ...deps, home: hn, repoDir: repo4, realHome: hn, interactive: true, noWait: false, has: () => false, waitLoaded: async () => new Set() });
  ok(calls.some((c) => c[0] === "open") && asked === 0, "a terminal, nothing to write: no question, the page opened");
  fs.rmSync(path.join(rootN, "Local State"));
}

// The question itself: Enter and y mean yes, n means no.
const { PassThrough } = await import("node:stream");
for (const [typed, want] of [["\n", true], ["y\n", true], ["YES\n", true], ["n\n", false], ["no\n", false]]) {
  const input = new PassThrough();
  const output = new PassThrough();
  const p = askYesNo("Apply these changes? [Y/n] ", input, output);
  input.end(typed);
  ok((await p) === want, `answer ${JSON.stringify(typed)} -> ${want}`);
}

section("a profile that still needs Familiar: setup opens the page and finishes; a rerun sees it");
{
  const h5 = path.join(tmp, "home-open");
  const root5 = path.join(h5, "Library/Application Support/Google/Chrome");
  fs.mkdirSync(path.join(root5, "Default"), { recursive: true });
  fs.writeFileSync(path.join(root5, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Personal" } } } }));
  lines.length = 0;
  calls.length = 0;
  let asked = 0;
  const t0 = Date.now();
  r = await runSetup({ ...deps, home: h5, noWait: false, noOpen: false, has: () => false, connected: async () => { asked += 1; return 0; } });
  const g5 = lines.join("\n");
  ok(Date.now() - t0 < 5000 && asked === 1, `no waiting: one end-to-end check, done in ${Date.now() - t0} ms`);
  ok(calls.filter((c) => c[0] === "open" && c.includes("--profile-directory=Default") && c.includes("chrome://extensions")).length === 1 && calls.some((c) => c[0] === "/bin/sh" && /pbcopy/.test(c[2])), "the extensions page of that profile opened, the folder on the clipboard");
  ok(/^todo\s+Google Chrome "Personal": load Familiar: on the extensions page that just opened/m.test(g5) && r.exitCode === 1, "not a terminal: a todo with the step; exit 1");
  // The person clicks Load unpacked; Chrome records it in the profile.
  fs.writeFileSync(path.join(root5, "Default", "Secure Preferences"), JSON.stringify({ extensions: { settings: { [id]: { path: "x" } } } }));
  lines.length = 0;
  calls.length = 0;
  r = await runSetup({ ...deps, home: h5, noWait: false, noOpen: false, has: () => false, connected: async () => 1 });
  ok(/^ok\s+Google Chrome "Personal": Familiar is loaded/m.test(lines.join("\n")) && !calls.some((c) => c[0] === "open") && r.exitCode === 0, "the rerun sees it at once and opens nothing");
}

section("a node path that survives upgrades");
{
  const files = new Set(["/opt/homebrew/bin/node", "/opt/homebrew/opt/node@20/bin/node", "/usr/local/bin/node"]);
  const exists = (p) => files.has(p);
  const realpath = (p) => (p === "/opt/homebrew/bin/node" ? "/opt/homebrew/Cellar/node/26.12.1/bin/node" : p);
  let s = stableNode("/opt/homebrew/Cellar/node/26.12.1/bin/node", "/usr/bin", { exists, realpath });
  ok(s.path === "/opt/homebrew/bin/node" && s.stable, "Homebrew Cellar: the /opt/homebrew/bin shim of the same formula");
  s = stableNode("/opt/homebrew/Cellar/node@20/20.19.0/bin/node", "/usr/bin", { exists, realpath });
  ok(s.path === "/opt/homebrew/opt/node@20/bin/node" && s.stable, "a keg-only formula: its opt link, not the shim of another formula");
  s = stableNode("/Users/x/.nvm/versions/node/v22.1.0/bin/node", "/Users/x/.nvm/versions/node/v22.1.0/bin:/usr/local/bin", { exists, realpath });
  ok(s.path === "/usr/local/bin/node" && s.stable, "nvm: the first node on PATH outside a versioned folder");
  s = stableNode("/Users/x/.nvm/versions/node/v22.1.0/bin/node", "/Users/x/.nvm/versions/node/v22.1.0/bin", { exists: () => false, realpath });
  ok(s.path === "/Users/x/.nvm/versions/node/v22.1.0/bin/node" && !s.stable, "nothing better: the running node, marked not stable");
  ok(stableNode("/usr/local/bin/node", "", { exists, realpath }).path === "/usr/local/bin/node", "a node outside versioned folders is kept");
  ok(isVersionedNode("/usr/local/Cellar/node/23.1.0/bin/node") && isVersionedNode("/Users/x/.volta/tools/image/node/22.0.0/bin/node") && !isVersionedNode("/opt/homebrew/bin/node"), "versioned folders recognised");

  // setup records the stable path everywhere.
  const h6 = path.join(tmp, "home-cellar");
  fs.mkdirSync(path.join(h6, ".pi", "agent"), { recursive: true });
  fs.mkdirSync(path.join(h6, "Library/Application Support/Google/Chrome"), { recursive: true });
  const added = [];
  lines.length = 0;
  await runSetup({
    ...deps,
    home: h6,
    node: "/opt/homebrew/Cellar/node/26.12.1/bin/node",
    pathEnv: "/usr/bin",
    nodeExists: exists,
    nodeRealpath: realpath,
    has: (c) => c === "claude",
    run: (cmd, args) => {
      if (cmd === "claude" && args[1] === "add") added.push(args);
      return { status: cmd === "claude" && args[1] === "get" ? 1 : 0, stdout: "" };
    }
  });
  const pi6 = JSON.parse(fs.readFileSync(path.join(h6, ".pi", "agent", "mcp.json"), "utf-8"));
  ok(pi6.mcpServers.familiar.command === "/opt/homebrew/bin/node" && added[0] && added[0].includes("/opt/homebrew/bin/node"), "pi and Claude Code get /opt/homebrew/bin/node, not the Cellar path");
  ok(launcherNode(fs.readFileSync(path.join(repo, "host", "native-host-wrapper.sh"), "utf-8")) === "/opt/homebrew/bin/node", "so does the launcher");
  ok(/^ok\s+node 22\.1\.0: recording \/opt\/homebrew\/bin\/node \(the Homebrew link for node/m.test(lines.join("\n")), "and the line says what is recorded and why");
}

section("the launcher finds node again when the recorded one is gone");
{
  const dir = path.join(tmp, "launcher");
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "hello.js");
  fs.writeFileSync(script, "process.stdout.write('hello from ' + process.version);\n");
  const sh = path.join(dir, "wrapper.sh");
  fs.writeFileSync(sh, launcherText(path.join(dir, "gone", "node"), script), { mode: 0o755 });
  const res = spawnSync(sh, [], { encoding: "utf-8", env: { PATH: path.dirname(process.execPath) } });
  ok(res.status === 0 && /^hello from v/.test(res.stdout), `the recorded node is missing: it uses the node it finds (${res.stdout}${res.stderr})`);
  const none = spawnSync(sh, [], { encoding: "utf-8", env: { PATH: "/nonexistent" } });
  ok(none.status === 127 || /hello from/.test(none.stdout), "no node anywhere: exit 127 with a message (or a system node was found)");
  ok(launcherNode(`#!/bin/sh\nexec "/old/node" "/x/native-host.js"\n`) === "/old/node", "the node of an older launcher is read too");
}

section("the launcher runs nothing a folder name holds");
{
  const dir = path.join(tmp, "launcher-q", "it's $(echo INJECTED >&2) `echo TICK >&2` \"q\" $HOME");
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "hello.js");
  fs.writeFileSync(script, "process.stdout.write('hello from ' + process.version);\n");
  const sh = path.join(tmp, "launcher-q", "wrapper.sh");
  const text = launcherText(process.execPath, script);
  fs.writeFileSync(sh, text, { mode: 0o755 });
  const res = spawnSync(sh, [], { encoding: "utf-8", env: { PATH: "/usr/bin:/bin" } });
  ok(res.status === 0 && /^hello from v/.test(res.stdout), `the script in that folder runs (${res.stdout}${res.stderr})`);
  ok(!/INJECTED|TICK/.test(res.stderr), "no $(...) or backtick in the path runs");
  ok(launcherNode(text) === process.execPath, "the recorded node is read back");
  const odd = "/opt/it's $(x)/node";
  ok(launcherNode(launcherText(odd, "/x.js")) === odd, "a recorded node with a quote and $(...) is read back exactly");
  ok(shQuote("a'b") === "'a'\\''b'", "a single quote is written as '\\''");
  ok(launcherNode("#!/bin/sh\nexec '/opt/it'\\''s/node' '/x/native-host.js'\n") === "/opt/it's/node", "install.sh's single-quoted launcher is read too");
}

section("Firefox: the manifest with allowed_extensions, and the add-on in a profile");
{
  ok(GECKO_ID === BUILD_GECKO_ID, "the add-on id setup allows is the one firefox/build.sh builds");
  const h7 = path.join(tmp, "home-firefox");
  const ffRoot = path.join(h7, "Library/Application Support/Firefox");
  fs.mkdirSync(path.join(ffRoot, "Profiles", "abc.default"), { recursive: true });
  fs.writeFileSync(path.join(ffRoot, "profiles.ini"), "[General]\nStartWithLastProfile=1\n\n[Profile0]\nName=default\nIsRelative=1\nPath=Profiles/abc.default\nDefault=1\n");
  const nm = path.join(h7, "Library/Application Support/Mozilla/NativeMessagingHosts");
  const ffFile = path.join(nm, `${HOST_NAME}.json`);
  fs.mkdirSync(nm, { recursive: true });
  fs.writeFileSync(ffFile, JSON.stringify({ allowed_extensions: ["other@example.org"] }));
  ok(GECKO_ID === "familiar@heretik.io" && OLD_GECKO_ID === "familiar@heretik.local", "the add-on id is familiar@heretik.io; the old one is kept for the transition");
  // Firefox is installed and no profile lists the add-on: a temporary add-on
  // (about:debugging) is often missing from that list, so the manifest is
  // written, with the new and the old id, and never taken back.
  lines.length = 0;
  await runSetup({ ...deps, home: h7, has: () => false });
  let ffm = JSON.parse(fs.readFileSync(ffFile, "utf-8"));
  ok(ffm.name === HOST_NAME && ffm.type === "stdio" && ffm.path === path.join(repo, "host", "native-host-wrapper.sh") && JSON.stringify(ffm.allowed_extensions) === JSON.stringify([GECKO_ID, OLD_GECKO_ID, "other@example.org"].sort()) && !ffm.allowed_origins, "no profile lists the add-on (a temporary add-on): the manifest is written with both ids, another id kept");
  ok(/^skip\s+Firefox: no profile lists Familiar as installed \(a temporary add-on from about:debugging does not show there\); the native host manifest is written anyway\..*familiar setup --no-firefox/m.test(lines.join("\n")), "no profile lists the add-on: said so, and how to leave Firefox out");
  // A manifest an older setup wrote with only the old id: the new one added,
  // nothing removed.
  fs.writeFileSync(ffFile, JSON.stringify({ name: HOST_NAME, path: "/old/launcher", allowed_extensions: [OLD_GECKO_ID] }));
  lines.length = 0;
  await runSetup({ ...deps, home: h7, has: () => false });
  ffm = JSON.parse(fs.readFileSync(ffFile, "utf-8"));
  ok(JSON.stringify(ffm.allowed_extensions) === JSON.stringify([GECKO_ID, OLD_GECKO_ID].sort()) && ffm.path === path.join(repo, "host", "native-host-wrapper.sh") && !/removed|taken out/.test(lines.join("\n")), "a manifest with the old id and no profile listing the add-on: rewritten with both ids, not removed");
  // --no-firefox: Familiar's ids are taken out, other ids kept.
  fs.writeFileSync(ffFile, JSON.stringify({ name: HOST_NAME, path: "/old/launcher", allowed_extensions: [GECKO_ID, OLD_GECKO_ID, "other@example.org"] }));
  lines.length = 0;
  await runSetup({ ...deps, home: h7, has: () => false, noFirefox: true });
  ffm = JSON.parse(fs.readFileSync(ffFile, "utf-8"));
  ok(JSON.stringify(ffm.allowed_extensions) === JSON.stringify(["other@example.org"]) && /^fixed\s+native host manifest: Firefox, Familiar's ids taken out of .*left out with --no-firefox/m.test(lines.join("\n")) && /^skip\s+Firefox: left out with --no-firefox/m.test(lines.join("\n")), "--no-firefox with other ids: Familiar's ids taken out, the others kept");
  fs.writeFileSync(ffFile, JSON.stringify({ name: HOST_NAME, path: "/old/launcher", allowed_extensions: [GECKO_ID, OLD_GECKO_ID] }));
  await runSetup({ ...deps, home: h7, has: () => false, noFirefox: true });
  ok(!fs.existsSync(ffFile), "--no-firefox with only Familiar's ids: removed");
  await runSetup({ ...deps, home: h7, has: () => false, noFirefox: true });
  ok(!fs.existsSync(ffFile), "--no-firefox again: nothing written");
  // A profile still on the old id: the manifest allows it, and setup says
  // the one step to move it.
  fs.writeFileSync(path.join(ffRoot, "Profiles", "abc.default", "extensions.json"), JSON.stringify({ addons: [{ id: OLD_GECKO_ID, active: true }] }));
  ok(firefoxProfilesWithFamiliar(ffRoot).length === 0 && firefoxProfilesWithFamiliar(ffRoot, OLD_GECKO_ID).length === 1, "a profile on the old id is found under the old id only");
  lines.length = 0;
  await runSetup({ ...deps, home: h7, has: () => false });
  ffm = JSON.parse(fs.readFileSync(ffFile, "utf-8"));
  const oldStep = lines.join("\n");
  ok(ffm.allowed_extensions.includes(OLD_GECKO_ID) && /^todo\s+Firefox profile abc\.default: Familiar still runs under its old add-on id \(familiar@heretik\.local\).*Export settings.*about:debugging.*\.\/firefox\/build\.sh.*dist\/firefox\/manifest\.json.*Import settings/m.test(oldStep), "a profile on the old id: still allowed, and the one step to move it");
  fs.rmSync(ffFile);
  fs.writeFileSync(path.join(ffRoot, "Profiles", "abc.default", "extensions.json"), JSON.stringify({ addons: [{ id: GECKO_ID, active: true }] }));
  ok(firefoxProfilesWithFamiliar(ffRoot).length === 1, "a profile with the add-on is found from profiles.ini");
  lines.length = 0;
  await runSetup({ ...deps, home: h7, has: () => false });
  ffm = JSON.parse(fs.readFileSync(ffFile, "utf-8"));
  ok(JSON.stringify(ffm.allowed_extensions) === JSON.stringify([GECKO_ID, OLD_GECKO_ID].sort()), "the add-on in a profile: the manifest is written with both ids");
  lines.length = 0;
  await runSetup({ ...deps, home: h7, has: () => false });
  ok(/^ok\s+native host manifest: Firefox \(unchanged\)/m.test(lines.join("\n")) && /^ok\s+Firefox: Familiar is installed in 1 profile/m.test(lines.join("\n")), "a rerun: unchanged, and the add-on seen");
  lines.length = 0;
  await runSetup({ ...deps, home: path.join(tmp, "home3"), has: () => false });
  ok(/^skip\s+Firefox: not installed/m.test(lines.join("\n")), "no Firefox: skipped, said so");
}

section("Familiar for Mac: found, installed or missing");
{
  ok(macRemoteFrom("ssh://git@git.example.com/someone/familiar.git") === "ssh://git@git.example.com/someone/familiar-mac.git" && macRemoteFrom("git@host:me/familiar") === "git@host:me/familiar-mac.git" && macRemoteFrom("https://x/y/other.git") === null, "where to clone it from, guessed from this checkout's remote");
  const h8 = path.join(tmp, "home-mac");
  fs.mkdirSync(h8, { recursive: true });
  const say = [];
  const fakeRun = (cmd, args) => (cmd === "git" && args[3] === "get-url" ? { status: 0, stdout: "ssh://git@git.example.com/someone/familiar.git\n" } : cmd === "git" ? { status: 0, stdout: "origin\n" } : { status: 0, stdout: "" });
  const FROM = "ssh://git@git.example.com/someone/familiar-mac.git";
  const macDir = path.join(h8, "git", "familiar-mac");
  const ran = [];
  // A fake git clone that makes the checkout, and a fake setup.
  const runShown = (c, a, cwd) => {
    ran.push({ line: [c, ...a].join(" "), cwd });
    if (c === "git" && a[0] === "clone") {
      fs.mkdirSync(a[2], { recursive: true });
      fs.writeFileSync(path.join(a[2], "familiar-mac"), "#!/bin/sh\n", { mode: 0o755 });
    }
    return 0;
  };
  const base = { home: h8, platform: "darwin", env: {}, run: fakeRun, out: (l) => say.push(l), runShown };

  // Not on this Mac, no terminal: the one command, nothing run.
  let m = await offerMac({ ...base, interactive: false });
  ok(m[0].state === "next" && m[0].text.includes(`To add it: git clone ${FROM} ~/git/familiar-mac && ~/git/familiar-mac/familiar-mac setup`) && !ran.length, "missing, no terminal: the one command to run, nothing cloned");
  m = await offerMac({ ...base, interactive: true, ask: async () => true }, false);
  ok(m[0].state === "next" && !ran.length, "a dry run: the command only, nobody asked");
  let q = null;
  m = await offerMac({ ...base, interactive: true, ask: async (x) => ((q = x), false) });
  ok(/Clone it from ssh:\/\/git@git\.example\.com\/someone\/familiar-mac\.git into ~\/git\/familiar-mac and set it up\?/.test(q) && m[0].state === "next" && !ran.length, "a terminal: asked once; no: the command, nothing cloned");
  ok((await offerMac({ ...base, interactive: true, ask: async () => true, run: () => ({ status: 0, stdout: "" }) }))[0].state === "next" && !ran.length, "no remote to guess from: a line that says where to put it");
  // The guessed repository does not answer (not published there): one skip line, nobody asked, nothing cloned.
  let probe = null;
  const deadRun = (cmd, args, opts) => (cmd === "git" && args[0] === "ls-remote" ? ((probe = { args, opts }), { status: 128, stdout: "" }) : fakeRun(cmd, args));
  q = null;
  m = await offerMac({ ...base, interactive: true, yes: true, ask: async (x) => ((q = x), true), run: deadRun });
  ok(m.length === 1 && m[0].state === "skip" && /did not answer/.test(m[0].text) && q === null && !ran.length, "an unreachable repository: skipped, not asked, nothing cloned");
  ok(probe && probe.args[2] === FROM && probe.opts.env.GIT_TERMINAL_PROMPT === "0" && /BatchMode=yes/.test(probe.opts.env.GIT_SSH_COMMAND) && probe.opts.timeout > 0, "the probe never prompts and has a time limit");

  // Yes: cloned from the same host, then its setup runs with --yes (no second question).
  m = await offerMac({ ...base, interactive: true, ask: async () => true });
  ok(ran.length === 2 && ran[0].line === `git clone ${FROM} ${macDir}` && ran[1].line === `${path.join(macDir, "familiar-mac")} setup ${YES_FLAG}` && ran[1].cwd === macDir, "yes: git clone into ~/git/familiar-mac, then its setup with --yes in its checkout");
  ok(m.some((l) => l.state === "fixed" && /cloned into/.test(l.text)) && m[m.length - 1].state === "ok", "the clone and the setup each get a line");
  ok(findMac(h8, {}).dir === macDir, "found in ~/git/familiar-mac from then on");

  // --yes without a terminal: the same, unasked.
  const h9 = path.join(tmp, "home-mac-yes");
  fs.mkdirSync(h9, { recursive: true });
  ran.length = 0;
  m = await offerMac({ ...base, home: h9, interactive: false, yes: true });
  ok(ran.length === 2 && ran[0].line.startsWith("git clone ") && ran[1].line.endsWith(`setup ${YES_FLAG}`), "--yes: cloned and set up without a question");
  // A clone that fails, and a folder in the way.
  const h10 = path.join(tmp, "home-mac-fail");
  fs.mkdirSync(h10, { recursive: true });
  m = await offerMac({ ...base, home: h10, yes: true, runShown: () => 128 });
  ok(m[0].state === "todo" && /git clone ended with code 128/.test(m[0].text), "the clone failed: a todo with the command");
  fs.mkdirSync(path.join(h10, "git", "familiar-mac"), { recursive: true });
  fs.writeFileSync(path.join(h10, "git", "familiar-mac", "notes.txt"), "x");
  ran.length = 0;
  m = await offerMac({ ...base, home: h10, yes: true });
  ok(m[0].state === "todo" && /exists but is not a Familiar for Mac checkout/.test(m[0].text) && !ran.length, "a folder in the way: nothing cloned over it");
  ok((await offerMac({ ...base, env: { FAMILIAR_CHAINED: "1" }, yes: true })).length === 0, "run by Familiar for Mac's own setup: nothing (no loop)");

  // Found but not installed.
  ran.length = 0;
  m = await offerMac({ ...base, interactive: false }, true);
  ok(m[0].state === "next" && /set it up with: .*familiar-mac setup/.test(m[0].text) && !ran.length, "found, no terminal and no --yes: the command, nothing run");
  q = null;
  m = await offerMac({ ...base, interactive: true, ask: async (x) => ((q = x), true) }, true);
  ok(/Set it up now\?/.test(q) && ran.length === 1 && ran[0].line === `${path.join(macDir, "familiar-mac")} setup ${YES_FLAG}` && m[0].state === "ok", "found, a terminal: asked once, then its own setup runs (it shows its plan, no second question)");
  ran.length = 0;
  m = await offerMac({ ...base, interactive: false, withMac: true, runShown: (c, a) => (ran.push({ line: [c, ...a].join(" ") }), 3) }, true);
  ok(ran[0] && ran[0].line.endsWith(YES_FLAG) && m[0].state === "skip", "--with-mac: run with --yes; its exit 3 (nothing applied) is a skip");
  ran.length = 0;
  m = await offerMac({ ...base, interactive: true, ask: async () => true }, false);
  ok(!ran.length && m[0].state === "next", "a dry run: never runs it");
  const recorded = path.join(tmp, "elsewhere", "familiar-mac");
  fs.mkdirSync(recorded, { recursive: true });
  fs.writeFileSync(path.join(recorded, "familiar-mac"), "#!/bin/sh\n", { mode: 0o755 });
  fs.mkdirSync(path.join(h8, ".config", "familiar", "mac"), { recursive: true });
  fs.writeFileSync(path.join(h8, ".config", "familiar", "mac", "build.json"), JSON.stringify({ checkout: recorded }));
  ok(findMac(h8, {}).dir === recorded && findMac(h8, { FAMILIAR_MAC_DIR: macDir }).dir === macDir, "the checkout its setup recorded wins over ~/git; FAMILIAR_MAC_DIR over both");
  fs.mkdirSync(path.join(h8, "Applications", "Familiar for Mac.app"), { recursive: true });
  m = await offerMac({ ...base, interactive: true, ask: async () => true }, true);
  ok(m[0].state === "ok" && /installed .*its own check: .*familiar-mac doctor/.test(m[0].text) && !ran.length, "installed: one ok line with its doctor, no question");
  ok((await offerMac({ home: h8, platform: "linux" })).length === 0, "not on Linux");
}

section("at a terminal, setup waits until the profile has Familiar, then checks end to end");
{
  const h11 = path.join(tmp, "home-wait");
  const root11 = path.join(h11, "Library/Application Support/Google/Chrome");
  fs.mkdirSync(path.join(root11, "Default"), { recursive: true });
  fs.writeFileSync(path.join(root11, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Personal" } } } }));
  lines.length = 0;
  calls.length = 0;
  let waited = null;
  let e2e = 0;
  r = await runSetup({
    ...deps,
    home: h11,
    noWait: false,
    noOpen: false,
    interactive: true,
    has: () => false,
    waitLoaded: async (w) => ((waited = w), new Set(w.missing.map((p) => `${p.label}/${p.dir}`))),
    connected: async () => ((e2e += 1), e2e >= 2 ? 1 : 0)
  });
  const g11 = lines.join("\n");
  ok(waited && waited.missing.length === 1 && /^do\s+Google Chrome "Personal": load Familiar: on the extensions page that just opened/m.test(g11), "the step is shown, then it waits for that profile");
  ok(/^ok\s+Google Chrome "Personal": Familiar is loaded/m.test(g11) && !/^todo/m.test(g11) && r.exitCode === 0, "loaded while it waited: ok, no todo, exit 0 (nothing to run again)");
  ok(e2e === 2 && /^ok\s+end to end: 1 browser/m.test(g11), "a just-loaded profile gets a moment to start its native host");
  ok(!/Get started page shows/.test(g11), "no Get started line: the page opened by itself on install");
  lines.length = 0;
  r = await runSetup({ ...deps, home: h11, noWait: false, noOpen: false, interactive: true, has: () => false, waitLoaded: async () => new Set(), connected: async () => 0 });
  ok(/^todo\s+Google Chrome "Personal": Familiar is not loaded yet; do the step above, then run familiar doctor/m.test(lines.join("\n")) && r.exitCode === 1, "Enter pressed before it was loaded: a todo");
  lines.length = 0;
  calls.length = 0;
  await runSetup({ ...deps, home: h11, noWait: false, noOpen: true, interactive: true, has: () => false, waitLoaded: async () => { throw new Error("must not wait"); } });
  ok(!calls.some((c) => c[0] === "open") && /^todo\s+Google Chrome "Personal": load Familiar: in that profile open chrome:\/\/extensions/m.test(lines.join("\n")), "--no-open: no page, no wait");

  // The wait itself: it sees the profile as soon as Chrome records it, and Enter ends it.
  const { PassThrough } = await import("node:stream");
  const missing = [{ label: "Google Chrome", dir: "Default" }];
  const said = [];
  const input = new PassThrough();
  setTimeout(() => fs.writeFileSync(path.join(root11, "Default", "Secure Preferences"), JSON.stringify({ extensions: { settings: { [id]: { path: "x" } } } })), 50);
  const got = await waitLoaded({ home: h11, id, oldId: null, want: null, missing, out: (l) => said.push(l), input, pollMs: 20, limitMs: 5000 });
  ok(got.has("Google Chrome/Default") && /press Enter to go on without it/.test(said.join(" ")), "loaded: the wait ends by itself");
  fs.rmSync(path.join(root11, "Default", "Secure Preferences"));
  const input2 = new PassThrough();
  setTimeout(() => input2.write("\n"), 50);
  const t0 = Date.now();
  const none = await waitLoaded({ home: h11, id, oldId: null, want: null, missing, out: () => {}, input: input2, pollMs: 20, limitMs: 5000 });
  ok(none.size === 0 && Date.now() - t0 < 2000, "Enter: the wait ends at once");
}

section("the command line prints only changes, steps and one summary (quiet)");
{
  const h12 = path.join(tmp, "home-quiet");
  fs.mkdirSync(path.join(h12, "Library/Application Support/Google/Chrome"), { recursive: true });
  lines.length = 0;
  await runSetup({ ...deps, home: h12, quiet: true, has: () => false });
  const g12 = lines.join("\n");
  ok(!/^(ok|skip)\s/m.test(g12) && /^fixed\s+native host manifest: Google Chrome, written to/m.test(g12), "no ok or skip lines; the changes are listed");
  ok(/^done\s+\d+ check\(s\) passed; familiar doctor shows every check/m.test(g12), "one summary line");
  lines.length = 0;
  await runSetup({ ...deps, home: h12, quiet: true, confirmed: true, has: () => false });
  ok(!/^fixed/m.test(lines.join("\n")), "after a confirmed change list, the changes are not listed twice");
}

section("old Node and Windows");
lines.length = 0;
r = await runSetup({ ...deps, nodeVersion: "16.20.0" });
ok(/^todo\s+node 16\.20\.0 .* older than 18/m.test(lines.join("\n")) && r.exitCode === 1, "Node older than 18 is a todo");

section("the CLI never starts a setup by accident");
for (const args of [["--help"], [], ["setup", "--bogus"], ["frobnicate"]]) {
  const res = spawnSync(process.execPath, [path.join(HERE, "..", "setup.js"), ...args], { encoding: "utf-8", env: { ...process.env, HOME: path.join(tmp, "nohome") } });
  ok(/Usage/.test(res.stdout) && !/^(ok|fixed|skip|todo)\s/m.test(res.stdout), `familiar ${args.join(" ") || "(no arguments)"}: usage only`);
}

finish();
