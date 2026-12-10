// install.sh (--dry-run, FAMILIAR_HOME, more browsers) and host/doctor.js
// (missing manifest, dead pipe, healthy bridge, writes nothing).
//
// install.sh only ever runs with --dry-run and FAMILIAR_HOME + HOME in a temp
// folder, or as a COPY inside a temp folder. doctor.js always gets FAMILIAR_PIPE,
// FAMILIAR_HOME and HOME in a temp folder (R5, E10).

import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { ok, section, finish, until, newPipe, newHome, fakeExtension, SCRATCH, HOST_DIR, filesUnder } from "./_bridge.mjs";
import { MANIFEST_DIRS } from "../../doctor.js";
import { extensionIdOf } from "../../install-facts.js";

const REPO = path.join(HOST_DIR, "..");
const INSTALL = path.join(REPO, "install.sh");
const DOCTOR = path.join(HOST_DIR, "doctor.js");
const HOST_NAME = "io.heretik.familiar";
// Familiar's fixed id (the manifest key): doctor wants it in allowed_origins.
const ID = extensionIdOf(REPO);
const platform = process.platform === "darwin" ? "darwin" : "linux";
const CHROME_REL = MANIFEST_DIRS[platform][0][1];

function sh(script, args, env, cwd) {
  return spawnSync("bash", [script, ...args], { env, cwd, encoding: "utf-8", timeout: 60000 });
}

function tempHome(name, withChrome = true) {
  const h = path.join(SCRATCH, name);
  fs.mkdirSync(h, { recursive: true });
  // The browser's profile folder exists, its NativeMessagingHosts folder not yet.
  if (withChrome) fs.mkdirSync(path.dirname(path.join(h, CHROME_REL)), { recursive: true });
  return h;
}

function doctor(env, args = ["--json"]) {
  const r = spawnSync(process.execPath, [DOCTOR, ...args], { env, encoding: "utf-8", timeout: 30000 });
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {}
  return { status: r.status, json, out: r.stdout, err: r.stderr };
}

// Async, for runs where this process also plays the fake extension: spawnSync
// would block the event loop that has to answer the doctor.
function doctorAsync(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [DOCTOR, "--json"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (err += c));
    p.on("exit", (status) => {
      let json = null;
      try {
        json = JSON.parse(out);
      } catch {}
      resolve({ status, json, out, err });
    });
  });
}

const safe = (home, pipe, extra = {}) => ({ ...process.env, HOME: home, FAMILIAR_HOME: home, FAMILIAR_PIPE: pipe, FAMILIAR_CONFIG_DIR: path.join(home, ".config", "familiar"), ...extra });

if (process.platform === "win32") {
  console.log("install.sh and manifest checks are POSIX only; skipped on Windows");
  finish();
}

section("install.sh and doctor.js share one browser table");
{
  const src = fs.readFileSync(INSTALL, "utf-8");
  const block = (label) => src.slice(src.indexOf(`  ${label})`), src.indexOf(";;", src.indexOf(`  ${label})`)));
  const parse = (b) => Array.from(b.matchAll(/install_host "([^"]+)" "\$TARGET_HOME\/([^"]+)"/g)).map((m) => [m[1], m[2]]);
  ok(JSON.stringify(parse(block("mac"))) === JSON.stringify(MANIFEST_DIRS.darwin), "macOS table matches");
  ok(JSON.stringify(parse(block("linux"))) === JSON.stringify(MANIFEST_DIRS.linux), "Linux table matches");
  for (const b of ["Chromium", "Vivaldi", "Opera", "Arc", "Google Chrome Beta", "Google Chrome Canary"]) {
    ok(MANIFEST_DIRS.darwin.some(([n]) => n === b), `macOS: ${b}`);
  }
  ok(!/npm install\s*$/m.test(src) && /npm ci --ignore-scripts/.test(src), "npm ci --ignore-scripts, never a bare npm install");
}

section("install.sh --dry-run writes nothing");
{
  const home = tempHome("dry");
  const before = filesUnder(home);
  const wrapper = path.join(HOST_DIR, "native-host-wrapper.sh");
  const wrapperBefore = fs.existsSync(wrapper) ? fs.statSync(wrapper).mtimeMs : null;
  const r = sh(INSTALL, ["--dry-run", ID], { ...process.env, HOME: home, FAMILIAR_HOME: home }, REPO);
  ok(r.status === 0, `exit 0 (${(r.stderr || "").slice(0, 200)})`);
  ok(r.stdout.includes(`Would write: ${path.join(home, CHROME_REL, HOST_NAME + ".json")}`), "lists the manifest it would write");
  ok(r.stdout.includes(`Would write: ${wrapper}`), "lists the wrapper it would write");
  ok(/Skipping Microsoft Edge: not installed here \(no profile folder\)/.test(r.stdout), "skips a browser that is not there");
  ok(JSON.stringify(filesUnder(home)) === JSON.stringify(before), "the temp home is unchanged");
  ok((fs.existsSync(wrapper) ? fs.statSync(wrapper).mtimeMs : null) === wrapperBefore, "the wrapper in the checkout was not written");
  ok(!fs.existsSync(path.join(home, CHROME_REL)), "no NativeMessagingHosts folder was made");
}

section("install.sh argument checks");
{
  const home = tempHome("args");
  const none = sh(INSTALL, ["--dry-run"], { ...process.env, HOME: home, FAMILIAR_HOME: home }, REPO);
  ok(none.status === 1 && /Usage:/.test(none.stdout), "no id: usage, exit 1");
  const bad = sh(INSTALL, ["--dry-run", 'x","evil'], { ...process.env, HOME: home, FAMILIAR_HOME: home }, REPO);
  ok(bad.status === 1 && /does not look like an extension ID/.test(bad.stdout), "an id that would break the JSON is refused");
  const opt = sh(INSTALL, ["--frobnicate", ID], { ...process.env, HOME: home, FAMILIAR_HOME: home }, REPO);
  ok(opt.status === 1 && /Unknown option/.test(opt.stdout), "unknown option refused");
}

// A copy of the repo layout in a temp folder, so the real (non-dry) run writes
// its wrapper there and not into the checkout.
const fakeRepo = path.join(SCRATCH, "repo");
fs.mkdirSync(path.join(fakeRepo, "host", "node_modules"), { recursive: true });
fs.copyFileSync(INSTALL, path.join(fakeRepo, "install.sh"));
fs.writeFileSync(path.join(fakeRepo, "host", "native-host.js"), "// placeholder\n");
fs.writeFileSync(path.join(fakeRepo, "host", "package.json"), "{}\n");
const installedHome = tempHome("installed");

section("install.sh with FAMILIAR_HOME writes only into the temp folders");
{
  const otherHome = tempHome("not-touched", false);
  const r = sh(path.join(fakeRepo, "install.sh"), [ID, "ponmlkjihgfedcbaponmlkjihgfedcba"], { ...process.env, HOME: otherHome, FAMILIAR_HOME: installedHome }, fakeRepo);
  ok(r.status === 0, `exit 0 (${(r.stderr || "").slice(-300)})`);
  const manifestFile = path.join(installedHome, CHROME_REL, `${HOST_NAME}.json`);
  const m = JSON.parse(fs.readFileSync(manifestFile, "utf-8"));
  ok(m.name === HOST_NAME && m.path === path.join(fakeRepo, "host", "native-host-wrapper.sh"), "manifest points at the wrapper");
  ok(JSON.stringify(m.allowed_origins) === JSON.stringify([`chrome-extension://${ID}/`, "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba/"]), "allowed_origins for both ids");
  ok((fs.statSync(m.path).mode & 0o111) !== 0, "wrapper is executable");
  ok(JSON.stringify(filesUnder(installedHome)) === JSON.stringify([path.join(CHROME_REL, `${HOST_NAME}.json`)]), "exactly one file under FAMILIAR_HOME");
  ok(filesUnder(otherHome).length === 0, "nothing under HOME");
  ok(/doctor\.js/.test(r.stdout), "points at doctor.js at the end");
  ok(/reload the extension/.test(r.stdout) && /doctor\.js" --reload/.test(r.stdout) && /Restarting the browser is not enough\./.test(r.stdout), "and says to reload the extension after updating files");
  ok(!fs.existsSync(path.join(fakeRepo, "host", "codemode")), "no codemode install without --with-codemode");
}

section("install.sh offers to remove manifests of the earlier host name");
{
  const OLD = "com.anthropic.open_claude_in_chrome";
  const h = tempHome("legacy");
  const oldFile = path.join(h, CHROME_REL, `${OLD}.json`);
  fs.mkdirSync(path.dirname(oldFile), { recursive: true });
  fs.writeFileSync(oldFile, "{}");
  const dry = sh(path.join(fakeRepo, "install.sh"), ["--dry-run", ID], { ...process.env, HOME: h, FAMILIAR_HOME: h }, fakeRepo);
  ok(dry.status === 0 && dry.stdout.includes(oldFile) && /Would ask whether to remove them/.test(dry.stdout) && fs.existsSync(oldFile), "a dry run lists it and keeps it");
  const keep = sh(path.join(fakeRepo, "install.sh"), ["--keep-old", ID], { ...process.env, HOME: h, FAMILIAR_HOME: h }, fakeRepo);
  ok(keep.status === 0 && fs.existsSync(oldFile), "--keep-old keeps it");
  const run = sh(path.join(fakeRepo, "install.sh"), [ID], { ...process.env, HOME: h, FAMILIAR_HOME: h }, fakeRepo);
  ok(run.status === 0 && !fs.existsSync(oldFile) && fs.existsSync(path.join(h, CHROME_REL, `${HOST_NAME}.json`)), "without a terminal the default (yes) removes it; the new manifest is there");
}

section("doctor copies the pre-rename config folder once");
{
  const h = tempHome("old-config");
  const oldDir = path.join(h, ".config", "open-claude-in-chrome");
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, "state.json"), '{"defaultDeviceId":"d1"}');
  const env = { ...process.env, HOME: h, FAMILIAR_HOME: h, FAMILIAR_PIPE: path.join(h, "none.sock") };
  delete env.FAMILIAR_CONFIG_DIR;
  delete env.OCIC_CONFIG_DIR;
  const first = doctor(env, []);
  const newDir = path.join(h, ".config", "familiar");
  ok(/config folder: copied .*open-claude-in-chrome to .*familiar/.test(first.out) && fs.readFileSync(path.join(newDir, "state.json"), "utf-8").includes("d1") && fs.existsSync(oldDir), `copied, old folder kept (${first.out.split("\n").find((l) => /config folder/.test(l))})`);
  const second = doctor(env, []);
  ok(!/copied/.test(second.out) && /no longer read/.test(second.out), "the second run only mentions the old folder");
}

section("doctor: a missing manifest and a dead pipe");
{
  const home = tempHome("doc-missing");
  const deadPipe = path.join(SCRATCH, "dead.sock");
  fs.writeFileSync(deadPipe, ""); // a leftover file where the socket would be
  const before = filesUnder(home);
  const r = doctor(safe(home, deadPipe));
  ok(r.status === 1, "exit 1");
  const by = (n) => r.json && r.json.checks.find((c) => c.name === n);
  ok(by("pipe") && by("pipe").ok === false && /nothing is listening/.test(by("pipe").detail), "dead pipe reported");
  ok(by("browser") && by("browser").ok === false, "no browser answered");
  const chrome = by(`manifest: ${MANIFEST_DIRS[platform][0][0]}`);
  ok(chrome && chrome.ok === false && chrome.detail === "browser found, no manifest" && /install\.sh/.test(chrome.hint), "missing manifest reported with the fix");
  const edge = by("manifest: Microsoft Edge");
  ok(edge && edge.ok === null && edge.detail === "browser not installed", "a browser that is not installed is not a failure");
  ok(JSON.stringify(filesUnder(home)) === JSON.stringify(before), "doctor wrote nothing");
  const text = doctor(safe(home, deadPipe), []);
  ok(/\[FAIL\] pipe:/.test(text.out) && /Next step:/.test(text.out) && /Result: no browser answered/.test(text.out), "readable report");
}

section("doctor: a broken manifest");
{
  const home = tempHome("doc-broken");
  const dir = path.join(home, CHROME_REL);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${HOST_NAME}.json`), JSON.stringify({ name: HOST_NAME, path: "/nonexistent/wrapper.sh", allowed_origins: [] }));
  const r = doctor(safe(home, path.join(SCRATCH, "none.sock")));
  const row = r.json.checks.find((c) => c.name.startsWith("manifest:") && c.file.startsWith(dir));
  ok(row && row.ok === false && /does not exist/.test(row.detail) && /allowed_origins is empty/.test(row.detail), `path and origins problems (${row && row.detail})`);
}

section("doctor: a healthy bridge");
{
  const pipe = newPipe();
  const extHome = newHome("doc-ext");
  const ext = fakeExtension(pipe, { home: extHome, identity: { deviceId: "dev-doc", displayName: "Doc Chrome", browser: "Chrome", platform: "x", extensionVersion: "1" } });
  ext.autoRespond("ext");
  await until(() => /listening on .* \(native host\)/.test(ext.stderr()));
  const before = filesUnder(installedHome);
  const r = await doctorAsync(safe(installedHome, pipe));
  ok(r.status === 0, `exit 0 (${r.err.slice(0, 200)})`);
  const by = (n) => r.json.checks.find((c) => c.name === n);
  ok(by("pipe").ok === true && by("browser").ok === true, "pipe listening and a browser answered");
  ok(Array.isArray(by("browser").browsers) && by("browser").browsers[0].deviceId === "dev-doc", "lists the connected browser");
  const chrome = r.json.checks.find((c) => c.name === `manifest: ${MANIFEST_DIRS[platform][0][0]}`);
  ok(chrome.ok === true && chrome.allowedOrigins.includes(`chrome-extension://${ID}/`), "the installed manifest checks out");
  ok(by("config.json").ok === null, "no config.json is fine");
  ok(JSON.stringify(filesUnder(installedHome)) === JSON.stringify(before), "doctor wrote nothing");
  ok(ext.received.some((m) => m.type === "tool_request" && m.tool === "get_config" && m.session === "familiar-doctor"), "it asked the browser through the bridge");
  ext.kill();
}

section("doctor: the browser runs older code than its files");
{
  const { checkBuild } = await import("../../doctor.js");
  const { localBuild } = await import("../../build-list.js");
  const local = await localBuild();
  const stale = checkBuild({ version: "1", build: "aaaaaaaaaaaa", onDisk: "bbbbbbbbbbbb", stale: true }, local);
  ok(
    stale.ok === false && stale.stale === true &&
      stale.detail === "the browser is running older Familiar code (build aaaaaaaaaaaa, files are bbbbbbbbbbbb): run node host/doctor.js --reload, or click the reload arrow on the Familiar card in the extensions page. Restarting the browser is not enough.",
    `stale build: one clear line (${stale.detail})`
  );
  const old = checkBuild({ version: "1", build: "cccccccccccc" }, local);
  ok(old.stale === true && old.detail.includes(`files are ${local}`), "a build from before the stale field that differs from the checkout counts as older code");
  const same = checkBuild({ version: "1", build: local, onDisk: local, stale: false }, local);
  ok(same.ok === true, "the checkout's build: ok");
  const elsewhere = checkBuild({ version: "1", build: "dddddddddddd", onDisk: "dddddddddddd", stale: false }, local);
  ok(elsewhere.ok === false && !elsewhere.stale && /another folder/.test(elsewhere.hint), "not stale but not this checkout: points at the extension's folder");
  ok(checkBuild(null, local).ok === null, "no build reported: not judged");

  // Firefox runs dist/firefox, whose build id is its own: it is compared
  // with that build, never with the Chromium extension folder's id.
  const { answeringBrowser } = await import("../../doctor.js");
  const fx = "ffffffffffff";
  const fxOk = checkBuild({ version: "1", build: fx, onDisk: fx, stale: false }, fx, { browser: "Firefox" });
  ok(fxOk.ok === true && /Firefox runs this checkout's Firefox build \(dist\/firefox, build ffffffffffff\)/.test(fxOk.detail), `Firefox on the dist build: ok (${fxOk.detail})`);
  const fxOld = checkBuild({ version: "1", build: "eeeeeeeeeeee", onDisk: "eeeeeeeeeeee", stale: false }, fx, { browser: "LibreWolf" });
  ok(fxOld.ok === false && !fxOld.stale && /dist\/firefox\) is ffffffffffff/.test(fxOld.detail) && /firefox\/build\.sh/.test(fxOld.hint), `LibreWolf on another build: names the dist build and build.sh (${fxOld.detail})`);
  ok(checkBuild({ version: "1", build: fx, onDisk: fx, stale: false }, null, { browser: "Firefox" }).ok === null, "no dist/firefox to compare with: not judged");
  const both = [
    { deviceId: "c", browser: "Chrome", inUse: false, build: local },
    { deviceId: "f", browser: "Firefox", inUse: true, build: fx }
  ];
  ok(answeringBrowser({ browsers: both, build: { build: fx } }, fx) === "Firefox", "the browser in use is the one that answered");
  ok(answeringBrowser({ browsers: null, build: { build: fx } }, fx) === "Firefox" && answeringBrowser({ browsers: null, build: { build: local } }, fx) === null, "no list: the Firefox build id says Firefox");
  ok(checkBuild({ version: "1", build: fx, onDisk: fx, stale: false }, local).ok === false, "(the old false alarm: Firefox's id against the Chromium id)");
  {
    const { firefoxBuild, writeList, localBuild: lb } = await import("../../build-list.js");
    const dir = fs.mkdtempSync(path.join(SCRATCH, "fxdist-"));
    ok((await firefoxBuild(dir)) === null, "no Firefox build on disk: null");
    fs.writeFileSync(path.join(dir, "manifest.json"), "{}");
    writeList(dir);
    ok((await firefoxBuild(dir)) === (await lb(dir)), "a Firefox build on disk: its own id");
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // End to end: a browser answering get_config with a stale build.
  const pipe = newPipe();
  const ext = fakeExtension(pipe, { home: newHome("doc-stale"), identity: { deviceId: "dev-stale", displayName: "Stale Chrome", browser: "Chrome", platform: "x", extensionVersion: "1" } });
  ext.onMessage((m) => {
    if (m.type === "tool_request" && m.tool === "get_config") {
      ext.send({ id: m.id, type: "tool_response", result: { content: [{ type: "text", text: JSON.stringify({ build: { version: "1", build: "aaaaaaaaaaaa", onDisk: local, stale: true } }) }] } });
    } else if (m.type === "tool_request") {
      ext.send({ id: m.id, type: "tool_response", result: { content: [{ type: "text", text: "{}" }] } });
    }
  });
  await until(() => /listening on .* \(native host\)/.test(ext.stderr()));
  const r = await doctorAsync(safe(installedHome, pipe));
  const build = r.json && r.json.checks.find((c) => c.name === "build");
  ok(r.status === 1 && build && build.ok === false && build.detail.startsWith("the browser is running older Familiar code (build aaaaaaaaaaaa, files are "), `doctor fails with the build line (exit ${r.status}: ${build && build.detail})`);
  const text = await new Promise((resolve) => {
    const p = spawn(process.execPath, [DOCTOR], { env: safe(installedHome, pipe), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (c) => (out += c));
    p.on("exit", () => resolve(out));
  });
  ok(/\[FAIL\] build: the browser is running older Familiar code/.test(text) && /Restarting the browser is not enough\./.test(text) && /runs older code/.test(text), "the text report says so in one line, and the result line follows it");
  ext.kill();
}

section("doctor: config.json and host-exits.log");
{
  const home = tempHome("doc-cfg", false);
  const cfg = path.join(home, ".config", "familiar");
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, "config.json"), "{ not json");
  fs.writeFileSync(path.join(cfg, "host-exits.log"), "l1\nl2\nl3\nl4\nl5\nl6 watchdog\n");
  const r = doctor(safe(home, path.join(SCRATCH, "none2.sock")));
  const by = (n) => r.json.checks.find((c) => c.name === n);
  ok(by("config.json").ok === false && /does not parse/.test(by("config.json").detail), "a broken config.json is reported");
  fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ some_setting: 1, some_api_key: "sk-do-not-print-me" }));
  const none3 = path.join(SCRATCH, "none3.sock");
  const withKey = doctor(safe(home, none3));
  const cfgRow = withKey.json.checks.find((c) => c.name === "config.json");
  ok(cfgRow.ok === true && JSON.stringify(cfgRow.keys) === JSON.stringify(["some_api_key", "some_setting"]), "a good config.json is reported by its keys");
  ok(!withKey.out.includes("sk-do-not-print-me") && !doctor(safe(home, none3), []).out.includes("sk-do-not-print-me"), "its values are never printed, in either output");
  ok(JSON.stringify(by("host-exits.log").lines) === JSON.stringify(["l2", "l3", "l4", "l5", "l6 watchdog"]), "the last five exit lines");
}

finish();
