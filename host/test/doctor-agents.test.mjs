#!/usr/bin/env node
// doctor's agent side, which explains a red "Agent connection" row: the MCP
// clients that have Familiar registered (Claude Code user scope and projects,
// pi), a command or server file that is gone, a node in a versioned folder,
// whether the MCP server starts and lists its tools, the launcher's node, the
// profiles with this folder's extension, and Firefox. Every path is under a
// scratch home folder; the server is started against a scratch pipe.
//
// Run: node host/test/doctor-agents.test.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ok, section, finish } from "./sessions/_bridge.mjs";
import { checkAgents, checkServerStarts, probeServer, checkLauncher, checkProfiles, checkFirefox, checkManifests, MANIFEST_DIRS } from "../doctor.js";
import { extensionIdOf, folderIdOf, launcherText, GECKO_ID, OLD_GECKO_ID, HOST_NAME } from "../install-facts.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-doctor-agents-"));

function home(name) {
  const h = path.join(tmp, name);
  fs.mkdirSync(h, { recursive: true });
  return h;
}

section("no MCP client has Familiar");
let h = home("none");
let rows = checkAgents(h, REPO);
ok(rows.length === 1 && rows[0].ok === false && /no MCP client has Familiar registered/.test(rows[0].detail) && /familiar setup/.test(rows[0].hint), "one failing row that says to run setup");

section("Claude Code (user scope and a project) and pi, one row each");
h = home("some");
const fakeRepo = path.join(tmp, "other-copy");
fs.mkdirSync(path.join(fakeRepo, "host"), { recursive: true });
fs.writeFileSync(path.join(fakeRepo, "host", "mcp-server.js"), "");
const server = path.join(REPO, "host", "mcp-server.js");
fs.writeFileSync(
  path.join(h, ".claude.json"),
  JSON.stringify({
    mcpServers: { familiar: { type: "stdio", command: process.execPath, args: [server] }, other: { command: "x" } },
    projects: { "/some/project": { mcpServers: { familiar: { command: "/opt/homebrew/Cellar/node/23.1.0/bin/node", args: [path.join(fakeRepo, "host", "mcp-server.js")] } } } }
  })
);
fs.mkdirSync(path.join(h, ".pi", "agent"), { recursive: true });
fs.writeFileSync(path.join(h, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: { familiar: { command: process.execPath, args: [path.join(tmp, "moved", "host", "mcp-server.js")] } } }));
rows = checkAgents(h, REPO);
const by = (re) => rows.find((r) => re.test(r.name));
ok(rows.length === 3, `three rows (${rows.map((r) => r.name).join(", ")})`);
ok(by(/Claude Code \(user scope\)/).ok === true && by(/Claude Code \(user scope\)/).detail.startsWith(`runs ${process.execPath} ${server}`), "the user-scope entry: this node, this checkout, ok");
const proj = by(/project \/some\/project/);
ok(proj.ok === false && /Cellar\/node\/23\.1\.0\/bin\/node does not exist \(node moved or was upgraded\?\)/.test(proj.detail), `a project entry whose Cellar node is gone (${proj.detail})`);
const pi = by(/^agent: pi/);
ok(pi.ok === false && /does not exist \(the folder moved\?\)/.test(pi.detail) && /familiar setup/.test(pi.hint), "pi: the server file is gone (the folder moved)");
ok(!/other/.test(rows.map((r) => r.name).join(" ")), "other servers are not listed");

section("a working entry on a versioned node, and another copy of Familiar");
h = home("versioned");
const cellar = path.join(tmp, "opt", "homebrew", "Cellar", "node", "26.1.0", "bin");
fs.mkdirSync(cellar, { recursive: true });
fs.copyFileSync("/bin/sh", path.join(cellar, "node"));
fs.chmodSync(path.join(cellar, "node"), 0o755);
fs.writeFileSync(path.join(h, ".claude.json"), JSON.stringify({ mcpServers: { familiar: { command: path.join(cellar, "node"), args: [path.join(fakeRepo, "host", "mcp-server.js")] } } }));
rows = checkAgents(h, REPO);
ok(rows[0].ok === true && /versioned folder, so the next node upgrade breaks it/.test(rows[0].detail) && /another copy: /.test(rows[0].detail), `ok, with both warnings in the line (${rows[0].detail})`);

section("a file that does not parse is named");
h = home("broken");
fs.writeFileSync(path.join(h, ".claude.json"), "{nope");
rows = checkAgents(h, REPO);
ok(rows[0].ok === false && /does not parse/.test(rows[0].detail), "the broken file is named");

section("does the MCP server start? (a scratch pipe: no browser is touched)");
const real = await probeServer(process.execPath, [server], 20000);
ok(real.ok === true && real.tools > 10, `this checkout's server starts and lists its tools (${JSON.stringify(real)})`);
const bad = await probeServer(process.execPath, [path.join(tmp, "nope.js")], 10000);
ok(bad.ok === false && /exited with code/.test(bad.error), `a missing server file: it exited, said so (${bad.error})`);
const missing = await probeServer(path.join(tmp, "no-node"), [server], 5000);
ok(missing.ok === false && /not found/.test(missing.error), "a missing command: not found");
let probed = null;
const row = await checkServerStarts([{ ok: false }, { ok: true, command: "/x/node", server: "/x/host/mcp-server.js" }], REPO, async (c, a) => ((probed = [c, ...a]), { ok: false, error: "boom" }));
ok(probed.join(" ") === "/x/node /x/host/mcp-server.js" && row.ok === false && /did not start: boom/.test(row.detail) && /Run it by hand/.test(row.hint), "it starts the first usable registered command; a failure says how to see the error");
const row2 = await checkServerStarts([], REPO, async (c, a) => ((probed = [c, ...a]), { ok: true, tools: 3 }));
ok(probed[0] === process.execPath && probed[1] === server && row2.ok && /Agent connection row is green only while an agent session/.test(row2.detail), "nothing registered: this node and checkout; the line explains the Get started row");

section("the launcher's node");
const lrepo = path.join(tmp, "lrepo");
fs.mkdirSync(path.join(lrepo, "host"), { recursive: true });
ok(checkLauncher(lrepo).ok === false, "no launcher: fail");
fs.writeFileSync(path.join(lrepo, "host", "native-host-wrapper.sh"), launcherText(process.execPath, "/x.js"));
ok(checkLauncher(lrepo).ok === true, "a node that exists: ok");
fs.writeFileSync(path.join(lrepo, "host", "native-host-wrapper.sh"), launcherText("/gone/node", "/x.js"));
let lr = checkLauncher(lrepo);
ok(lr.ok === null && /does not exist \(it looks for node elsewhere at start\)/.test(lr.detail), "gone, but this launcher looks again: a note, not a failure");
fs.writeFileSync(path.join(lrepo, "host", "native-host-wrapper.sh"), `#!/bin/sh\nexec "/gone/node" "/x.js"\n`);
lr = checkLauncher(lrepo);
ok(lr.ok === false && /does not exist/.test(lr.detail), "an older launcher with a gone node: fail");

section("profiles with this folder's extension (macOS layout)");
h = home("profiles");
const croot = path.join(h, "Library/Application Support/Google/Chrome");
fs.mkdirSync(path.join(croot, "Default"), { recursive: true });
fs.mkdirSync(path.join(croot, "Profile 1"), { recursive: true });
fs.writeFileSync(path.join(croot, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Me" }, "Profile 1": { name: "Work" } } } }));
let pr = checkProfiles(h, REPO, "darwin")[0];
ok(pr.ok === false && /loaded in no profile; not in Google Chrome "Me", Google Chrome "Work"/.test(pr.detail) && /Load unpacked/.test(pr.hint), "none loaded: fail, with the step");
fs.writeFileSync(path.join(croot, "Default", "Preferences"), JSON.stringify({ extensions: { settings: { [extensionIdOf(REPO)]: {} } } }));
pr = checkProfiles(h, REPO, "darwin")[0];
ok(pr.ok === true && /loaded in Google Chrome "Me"; not in Google Chrome "Work"/.test(pr.detail), "one loaded: ok, the other named");
ok(checkProfiles(h, REPO, "linux").length === 0, "not checked on Linux");
fs.writeFileSync(path.join(croot, "Default", "Preferences"), JSON.stringify({ extensions: { settings: { [folderIdOf(REPO)]: {} } } }));
pr = checkProfiles(h, REPO, "darwin")[0];
ok(pr.ok === null && /old id in Google Chrome "Me"; not in Google Chrome "Work"/.test(pr.detail) && /Remove.*Load unpacked.*Moving to the fixed extension id/.test(pr.hint), "only the id from before the key: a note, with the step to load it again");

section("a native host manifest from before the fixed id");
{
  const mh = home("manifest-old");
  const [label, rel] = MANIFEST_DIRS.darwin[0];
  const launcher = path.join(mh, "launcher.sh");
  fs.writeFileSync(launcher, "#!/bin/sh\n", { mode: 0o755 });
  fs.mkdirSync(path.join(mh, rel), { recursive: true });
  const write = (ids) => fs.writeFileSync(path.join(mh, rel, `${HOST_NAME}.json`), JSON.stringify({ name: HOST_NAME, path: launcher, type: "stdio", allowed_origins: ids.map((i) => `chrome-extension://${i}/`) }));
  write([folderIdOf(REPO)]);
  let row = checkManifests(mh, "darwin").find((r) => r.browser === label);
  ok(row.ok === false && /does not list Familiar's id/.test(row.detail) && /familiar setup/.test(row.hint), "only the folder id: fail, run setup");
  write([folderIdOf(REPO), extensionIdOf(REPO)]);
  row = checkManifests(mh, "darwin").find((r) => r.browser === label);
  ok(row.ok === true, "both ids: ok");
}

section("Firefox");
h = home("firefox");
ok(checkFirefox(h, "darwin").length === 0, "no Firefox: no rows");
fs.mkdirSync(path.join(h, "Library/Application Support/Firefox"), { recursive: true });
let fr = checkFirefox(h, "darwin");
ok(fr[0].ok === false && /no manifest/.test(fr[0].detail) && /familiar setup/.test(fr[0].hint) && fr[1].ok === null && /temporary add-on/.test(fr[1].detail), "Firefox found, no manifest: fail even with no profile listing the add-on (a temporary add-on does not show there)");
// Left out on purpose (setup --no-firefox, remembered in setup.json): fine.
fs.mkdirSync(path.join(h, ".config", "familiar"), { recursive: true });
fs.writeFileSync(path.join(h, ".config", "familiar", "setup.json"), JSON.stringify({ firefox: false }));
const savedConfigDir = process.env.FAMILIAR_CONFIG_DIR;
delete process.env.FAMILIAR_CONFIG_DIR;
fr = checkFirefox(h, "darwin");
ok(fr.length === 1 && fr[0].ok === null && /--no-firefox/.test(fr[0].detail), "left out with setup --no-firefox: no manifest is fine");
if (savedConfigDir !== undefined) process.env.FAMILIAR_CONFIG_DIR = savedConfigDir;
fs.rmSync(path.join(h, ".config", "familiar", "setup.json"));
// A profile with the add-on, but no manifest: that is a failure.
const ffRoot = path.join(h, "Library/Application Support/Firefox");
fs.mkdirSync(path.join(ffRoot, "p1"), { recursive: true });
fs.writeFileSync(path.join(ffRoot, "profiles.ini"), "[Profile0]\nName=default\nIsRelative=1\nPath=p1\n");
fs.writeFileSync(path.join(ffRoot, "p1", "extensions.json"), JSON.stringify({ addons: [{ id: GECKO_ID, active: true }] }));
fr = checkFirefox(h, "darwin");
ok(fr[0].ok === false && /no manifest/.test(fr[0].detail) && fr[1].ok === true, "the add-on in a profile, no manifest: fail");
const nm = path.join(h, "Library/Application Support/Mozilla/NativeMessagingHosts");
fs.mkdirSync(nm, { recursive: true });
fs.writeFileSync(path.join(nm, `${HOST_NAME}.json`), JSON.stringify({ name: HOST_NAME, path: process.execPath, allowed_extensions: [GECKO_ID] }));
fr = checkFirefox(h, "darwin");
ok(fr[0].ok === true, "a manifest that allows the add-on and names a program: ok");
// A profile still on the old id: the step to move it, and the manifest must
// still allow the old id meanwhile.
fs.writeFileSync(path.join(ffRoot, "p1", "extensions.json"), JSON.stringify({ addons: [{ id: OLD_GECKO_ID, active: true }] }));
fr = checkFirefox(h, "darwin", "/repo");
ok(fr[0].ok === false && /lacks familiar@heretik\.local/.test(fr[0].detail), "a profile on the old id, a manifest without it: fail");
ok(fr[1].ok === null && /old id familiar@heretik\.local in p1/.test(fr[1].detail) && /Export settings.*about:debugging.*\/repo\/dist\/firefox\/manifest\.json.*Import settings/.test(fr[1].hint), "a profile on the old id: named, with the one step to move it");
fs.writeFileSync(path.join(nm, `${HOST_NAME}.json`), JSON.stringify({ name: HOST_NAME, path: process.execPath, allowed_extensions: [GECKO_ID, OLD_GECKO_ID] }));
fr = checkFirefox(h, "darwin", "/repo");
ok(fr[0].ok === true && fr[1].ok === null && fr[1].hint, "both ids allowed: the manifest is ok, the profile still has its step");

section("doctor --json through the CLI lists the new rows and writes nothing outside the scratch folder");
h = home("cli");
const before = fs.readdirSync(tmp).sort().join(",");
const res = spawnSync(process.execPath, [path.join(REPO, "host", "doctor.js"), "--json"], {
  encoding: "utf-8",
  timeout: 60000,
  env: { ...process.env, HOME: h, FAMILIAR_HOME: h, FAMILIAR_PIPE: path.join(tmp, "no.sock"), TMPDIR: tmp }
});
let report = null;
try {
  report = JSON.parse(res.stdout);
} catch {}
const names = report ? report.checks.map((c) => c.name) : [];
ok(names.includes("agents") && names.includes("mcp-server") && names.includes("launcher"), `rows present (${names.join(", ")})`);
ok(fs.readdirSync(tmp).sort().join(",") === before, "its scratch folder for the server probe is gone afterwards");

fs.rmSync(tmp, { recursive: true, force: true });
finish();
