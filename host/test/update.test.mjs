#!/usr/bin/env node
// familiar update against scratch folders: never this checkout, never the
// real home folder. git, npm, node host/build-list.js, the browser reload and
// Familiar for Mac's update are injected fakes; one section uses real git on
// scratch repositories (a bare upstream and two clones) to check the git
// commands themselves. Covers: the refusal on local changes, no upstream, a
// diverged checkout, npm ci only where a package-lock.json changed, the build
// list, the quiet setup checks, the reload lines, the Familiar for Mac offer,
// --dry-run, setup --check, and the CLI.
//
// Run: node host/test/update.test.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ok, section, finish } from "./sessions/_bridge.mjs";
import { runUpdate, runSetupCheck, runSetup } from "../setup.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-update-"));
const A = "a".repeat(40);
const B = "b".repeat(40);

// A scratch checkout: two package-lock.json files, the worker's packages
// installed or not.
function scratchRepo(name, { workerInstalled = true } = {}) {
  const repo = path.join(tmp, name);
  fs.mkdirSync(path.join(repo, "host", "codemode", "worker"), { recursive: true });
  fs.mkdirSync(path.join(repo, "extension"), { recursive: true });
  fs.writeFileSync(path.join(repo, "host", "package-lock.json"), "{}\n");
  fs.writeFileSync(path.join(repo, "host", "codemode", "worker", "package-lock.json"), "{}\n");
  if (workerInstalled) fs.mkdirSync(path.join(repo, "host", "codemode", "worker", "node_modules"), { recursive: true });
  return repo;
}

/**
 * A fake runner for git, npm and node. opts: dirty (porcelain lines before
 * the pull), dirtyAfter (after build-list), upstream (null: none), pull
 * ({ status, stdout, stderr }), moved (HEAD changes on pull), diff (file
 * list), npmStatus, buildStatus.
 */
function fake(opts = {}) {
  const calls = [];
  let pulled = false;
  let built = false;
  const o = { dirty: [], dirtyAfter: [], upstream: "origin/main", pull: { status: 0, stdout: "Fast-forward\n" }, moved: true, diff: [], npmStatus: 0, buildStatus: 0, ...opts };
  const run = (cmd, args, options = {}) => {
    calls.push({ cmd, args, cwd: options.cwd });
    if (cmd === "git") {
      const sub = args.slice(2);
      if (sub[0] === "status") return { status: 0, stdout: (built ? o.dirtyAfter : o.dirty).map((l) => `${l}\n`).join("") };
      if (sub[0] === "rev-parse" && sub[1] === "--abbrev-ref") return o.upstream ? { status: 0, stdout: `${o.upstream}\n` } : { status: 128, stdout: "", stderr: "fatal: no upstream configured for branch 'work'\n" };
      if (sub[0] === "rev-parse" && sub[1] === "HEAD") return { status: 0, stdout: `${pulled && o.moved ? B : A}\n` };
      if (sub[0] === "pull") {
        pulled = o.pull.status === 0;
        return o.pull;
      }
      if (sub[0] === "diff") return { status: 0, stdout: o.diff.join("\n") + "\n" };
      if (sub[0] === "rev-list") return { status: 0, stdout: "3\n" };
      return { status: 1, stdout: "", stderr: `fake git: ${sub.join(" ")}` };
    }
    if (cmd === "npm") return { status: o.npmStatus, stdout: "", stderr: o.npmStatus ? "npm ERR! network\n" : "" };
    if (args[0] && args[0].endsWith("build-list.js")) {
      built = true;
      return { status: o.buildStatus, stdout: "Wrote extension/build-files.json (3 files) and extension/familiar/build-id.js. Build id now abc.\n", stderr: o.buildStatus ? "Error: boom\n" : "" };
    }
    return { status: 1, stdout: "", stderr: `fake: ${cmd}` };
  };
  return { run, calls, gitCalls: () => calls.filter((c) => c.cmd === "git").map((c) => c.args.slice(2).join(" ")) };
}

const browsers = { browsers: [{ name: "Chrome", ok: true, before: { build: "a" }, after: { build: "b" } }] };

/** runUpdate with fakes; returns { r, text, f, reloads, checked }. */
async function update(repo, fopts = {}, extra = {}) {
  const f = fake(fopts);
  const lines = [];
  let reloads = 0;
  let checked = 0;
  const r = await runUpdate({
    repoDir: repo,
    home: path.join(tmp, "nohome"),
    platform: "linux",
    run: f.run,
    node: "/fake/node",
    out: (l) => lines.push(l),
    reload: async () => ((reloads += 1), browsers),
    checks: async () => ((checked += 1), { lines: [] }),
    interactive: false,
    ...extra
  });
  return { r, text: lines.join("\n"), lines, f, reloads, checked };
}

section("local changes to tracked files: refused, nothing pulled");
{
  const repo = scratchRepo("dirty");
  const u = await update(repo, { dirty: [" M host/setup.js", "M  README.md"] });
  ok(u.f.gitCalls()[0] === "status --porcelain --untracked-files=no", "untracked files do not count");
  ok(/^todo\s+.* has local changes \(M host\/setup\.js, M  README\.md\); nothing was pulled\. Commit them, or set them aside with: git -C ".*" stash, then run familiar update again/m.test(u.text), `the message names the files and the way out (${u.text})`);
  ok(!u.f.gitCalls().some((c) => c.startsWith("pull")) && u.reloads === 0 && u.checked === 0, "no pull, no checks, no reload");
  ok(u.r.exitCode === 1, "exit 1");
  const many = await update(repo, { dirty: ["M a", "M b", "M c", "M d", "M e", "M f", "M g"] });
  ok(/\(M a, M b, M c, M d, M e, \.\.\.\)/.test(many.text), "more than five: the first five and ...");
}

section("no upstream: refused, says how to set one");
{
  const u = await update(scratchRepo("noup"), { upstream: null });
  ok(/^todo\s+this branch has no upstream to pull from \(fatal: no upstream configured for branch 'work'\); nothing was pulled\. Set one with: git -C .* branch --set-upstream-to/m.test(u.text) && u.r.exitCode === 1, "a todo with the git command");
  ok(!u.f.gitCalls().some((c) => c.startsWith("pull")) && u.reloads === 0, "no pull, no reload");
}

section("a diverged checkout: no fast-forward, stopped");
{
  const stderr = "hint: Diverging branches can't be fast-forwarded, you need to either:\nhint:\nhint: \tgit merge --no-ff\nfatal: Not possible to fast-forward, aborting.\n";
  const u = await update(scratchRepo("diverged"), { pull: { status: 128, stdout: "", stderr } });
  ok(/^todo\s+this checkout has commits of its own, so it cannot fast-forward to origin\/main \(fatal: Not possible to fast-forward, aborting\.\); nothing was changed\. Rebase them with: git -C .* pull --rebase/m.test(u.text), `says so, with the fatal line, not a hint (${u.text})`);
  ok(u.f.gitCalls().includes("pull --ff-only") && !u.f.calls.some((c) => c.cmd === "npm") && u.reloads === 0 && u.checked === 0 && u.r.exitCode === 1, "pull --ff-only tried; nothing after it; exit 1");
  const net = await update(scratchRepo("offline"), { pull: { status: 1, stdout: "", stderr: "ssh: connect to host example port 22: Connection refused\nfatal: Could not read from remote repository.\n" } });
  ok(/^todo\s+git pull --ff-only from origin\/main failed \(fatal: Could not read from remote repository\.\); nothing was changed/m.test(net.text) && net.r.exitCode === 1, "another failure: what git said");
}

section("already up to date: nothing to install, still checks and reloads");
{
  const u = await update(scratchRepo("uptodate"), { moved: false });
  ok(/^ok\s+git pull --ff-only: already up to date with origin\/main \(aaaaaaa\)/m.test(u.text), "says up to date");
  ok(!u.f.calls.some((c) => c.cmd === "npm" || c.cmd === "/fake/node") && !u.f.gitCalls().some((c) => c.startsWith("diff")), "no npm, no build list, no diff");
  ok(/^ok\s+npm packages: no package-lock\.json changed/m.test(u.text) && /^ok\s+extension\/: unchanged/m.test(u.text), "one line each");
  ok(u.checked === 1 && /^ok\s+setup checks: nothing to fix/m.test(u.text), "the setup checks ran; no problems, one line");
  ok(u.reloads === 1 && /^ok\s+Chrome: a -> b reloaded/m.test(u.text) && u.r.exitCode === 0, "reloaded; exit 0");
}

section("pulled: npm ci where a package-lock.json changed, the build list when extension/ changed");
{
  const repo = scratchRepo("pulled");
  const diff = ["host/package-lock.json", "host/setup.js", "host/codemode/worker/package-lock.json", "extension/familiar/x.js", "test/gone/package-lock.json"];
  const u = await update(repo, { diff });
  const npm = u.f.calls.filter((c) => c.cmd === "npm").map((c) => c.args.join(" "));
  ok(/^ok\s+pulled 3 commit\(s\) from origin\/main: aaaaaaa\.\.bbbbbbb, 5 file\(s\) changed/m.test(u.text), "what was pulled");
  ok(u.f.gitCalls().includes(`diff --name-only ${A} ${B}`), "the pulled range is diffed");
  ok(npm.length === 2 && npm.includes(`ci --ignore-scripts --prefix ${path.join(repo, "host")}`) && npm.includes(`ci --ignore-scripts --prefix ${path.join(repo, "host", "codemode", "worker")}`), `npm ci --ignore-scripts in host/ and the installed worker, not in a deleted lock's folder (${npm.join(" | ")})`);
  ok(/^ok\s+host\/: packages installed from the new package-lock\.json/m.test(u.text) && /^ok\s+host\/codemode\/worker\/: packages installed/m.test(u.text), "a line each");
  const build = u.f.calls.find((c) => c.cmd === "/fake/node");
  ok(build && build.args[0] === path.join(repo, "host", "build-list.js") && build.cwd === repo, "node host/build-list.js in the checkout");
  ok(/^ok\s+extension\/ changed: build list and stamp rewritten \(Wrote extension\/build-files\.json/m.test(u.text), "says so");
  ok(u.checked === 1 && u.reloads === 1 && u.r.exitCode === 0, "then the checks and the reload; exit 0");
  // The steps run in order.
  const order = ["pulled", "npm packages|packages installed", "extension/", "setup checks", "reloaded"].map((w) => u.lines.findIndex((l) => new RegExp(w).test(l)));
  ok(order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1])), `in order: pull, npm, build list, checks, reload (${order.join(",")})`);
}

section("an optional folder that is not installed is skipped; failures are todos");
{
  const repo = scratchRepo("noworker", { workerInstalled: false });
  const u = await update(repo, { diff: ["host/codemode/worker/package-lock.json"] });
  ok(!u.f.calls.some((c) => c.cmd === "npm") && /^skip\s+host\/codemode\/worker\/: its package-lock\.json changed, but its packages are not installed here \(optional\)/m.test(u.text) && u.r.exitCode === 0, "the worker without node_modules: skipped, exit 0");
  const bad = await update(repo, { diff: ["host/package-lock.json"], npmStatus: 1 });
  ok(new RegExp(`^todo\\s+host/: npm ci failed \\(npm ERR! network\\); run: cd "${path.join(repo, "host").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" && npm ci --ignore-scripts`, "m").test(bad.text) && bad.reloads === 1 && bad.r.exitCode === 1, "npm ci failed: the command to run, the rest still runs, exit 1");
  const nb = await update(repo, { diff: ["extension/a.js"], buildStatus: 1 });
  ok(/^todo\s+extension\/ changed, but node host\/build-list\.js failed \(Error: boom\); run it by hand/m.test(nb.text) && nb.r.exitCode === 1, "build-list failed: a todo");
  const stale = await update(repo, { diff: ["extension/a.js"], dirtyAfter: ["M extension/build-files.json"] });
  ok(/^todo\s+node host\/build-list\.js left local changes \(M extension\/build-files\.json\): the pulled build list was out of date/m.test(stale.text), "a build list that was out of date in the commit: said, since the next update would refuse");
}

section("the setup checks: a person's steps are listed; changes run setup itself");
{
  const repo = scratchRepo("checks");
  const todoOnly = [{ state: "todo", text: 'Google Chrome "Work": load Familiar' }];
  let shown = [];
  const runShown = (c, a, cwd) => (shown.push({ line: [c, ...a].join(" "), cwd }), 0);
  let u = await update(repo, { moved: false }, { checks: async () => ({ lines: todoOnly }), runShown });
  ok(/^todo\s+setup: Google Chrome "Work": load Familiar/m.test(u.text) && !shown.length && u.r.exitCode === 1, "only a person's step: a todo, setup not run, exit 1");
  const withChange = [{ state: "fixed", text: "native host launcher /x/host/native-host-wrapper.sh (dry run: not written)" }, ...todoOnly];
  u = await update(repo, { moved: false }, { checks: async () => ({ lines: withChange }), runShown });
  ok(shown.length === 1 && shown[0].line === `/fake/node ${path.join(repo, "host", "setup.js")} setup` && shown[0].cwd === repo, "a change: the new code's setup runs in the checkout (it lists the changes and asks)");
  ok(/the new code changes 1 setup item\(s\): running familiar setup/.test(u.text) && /^ok\s+setup: up to date with the new code/m.test(u.text) && u.r.exitCode === 0, "said, then an ok line; exit 0 (nothing to run again)");
  shown = [];
  u = await update(repo, { moved: false }, { checks: async () => ({ lines: withChange }), runShown, yes: true });
  ok(shown[0].line.endsWith("setup --yes"), "--yes: passed on to setup");
  u = await update(repo, { moved: false }, { checks: async () => ({ lines: withChange }), runShown: () => 3 });
  ok(/^todo\s+setup: its changes were not applied; run familiar setup/m.test(u.text) && u.r.exitCode === 1, "not applied (no terminal, no --yes): a todo");
  const e = await update(repo, { moved: false }, { checks: async () => ({ error: "SyntaxError: x" }) });
  ok(/^todo\s+the setup checks did not run \(SyntaxError: x\); run familiar setup --dry-run/m.test(e.text), "checks that did not run: said");
}

section("the default checks run the new code's setup --check in a new process");
{
  const repo = scratchRepo("childcheck");
  const f = fake({ moved: false });
  const seen = [];
  const run = (cmd, args, o) => {
    if (cmd === process.execPath && args[0].endsWith(path.join("host", "setup.js"))) {
      seen.push({ args, cwd: o && o.cwd });
      return { status: 1, stdout: "ok     something fine\ntodo   pi: broken\n" };
    }
    return f.run(cmd, args, o);
  };
  const lines = [];
  await runUpdate({ repoDir: repo, platform: "linux", run, out: (l) => lines.push(l), reload: async () => browsers, interactive: false, runShown: () => 0 });
  ok(seen.length === 1 && seen[0].args.join(" ") === `${path.join(repo, "host", "setup.js")} setup --check` && seen[0].cwd === repo, "node host/setup.js setup --check of the pulled checkout");
  const g = lines.join("\n");
  ok(/^todo\s+setup: pi: broken/m.test(g) && !/something fine/.test(g), "its todo lines, not its ok lines");
}

section("the reload: one line per profile");
{
  const u = await update(scratchRepo("reload"), { moved: false }, { reload: async () => ({ browsers: [{ name: "Chrome", ok: true, before: { build: "a" }, after: { build: "b" } }, { name: "Chrome (profile 2)", ok: false, error: "this browser runs older Familiar code" }] }) });
  ok(/^ok\s+Chrome: a -> b reloaded/m.test(u.text) && /^todo\s+Chrome \(profile 2\): this browser runs older/m.test(u.text) && u.r.exitCode === 1, "ok and todo lines");
  const none = await update(scratchRepo("reload2"), { moved: false }, { reload: async () => ({ browsers: [], error: "no browser answered: pipe not listening" }) });
  ok(/^todo\s+no browser answered: pipe not listening/m.test(none.text) && /^next\s+a Claude Code session/m.test(none.text), "no browser: a todo, and the /mcp hint");
}

section("Familiar for Mac: offered when installed, asked at a terminal");
{
  const home = path.join(tmp, "home-mac");
  const macDir = path.join(home, "git", "familiar-mac");
  fs.mkdirSync(macDir, { recursive: true });
  fs.writeFileSync(path.join(macDir, "familiar-mac"), "#!/bin/sh\n", { mode: 0o755 });
  const repo = scratchRepo("mac");
  const ran = [];
  const runShown = (c, a, cwd) => (ran.push({ c, a, cwd }), 0);
  const mac = (extra) => update(repo, { moved: false }, { platform: "darwin", home, env: {}, runShown, ...extra });

  let u = await mac({ interactive: true, ask: async () => true });
  ok(!ran.length && !/Familiar for Mac/.test(u.text), "found but not installed: nothing said, nothing run");
  fs.mkdirSync(path.join(home, "Applications", "Familiar for Mac.app"), { recursive: true });

  let q = null;
  u = await mac({ interactive: true, ask: async (x) => ((q = x), true) });
  ok(/Familiar for Mac is installed from .*\. Run its update too\?/.test(q) && ran.length === 1 && ran[0].c === path.join(macDir, "familiar-mac") && ran[0].a.join(" ") === "update" && ran[0].cwd === macDir, "a terminal: asked once, then familiar-mac update runs in its checkout");
  ok(/^ok\s+Familiar for Mac: its update finished/m.test(u.text) && u.lines.findIndex((l) => /Familiar for Mac/.test(l)) > u.lines.findIndex((l) => /reloaded/.test(l)), "after the reload, an ok line");

  ran.length = 0;
  u = await mac({ interactive: true, ask: async () => false });
  ok(!ran.length && /^next\s+Familiar for Mac: update it too with: .*familiar-mac update/m.test(u.text) && u.r.exitCode === 0, "answered no: the command, nothing run, exit 0");

  ran.length = 0;
  u = await mac({ interactive: false });
  ok(!ran.length && /^next\s+Familiar for Mac: update it too with/m.test(u.text), "no terminal: not asked, the command shown");

  for (const flag of ["withMac", "yes"]) {
    ran.length = 0;
    let asked = 0;
    u = await mac({ interactive: true, ask: async () => ((asked += 1), false), [flag]: true });
    ok(ran.length === 1 && asked === 0, `--${flag === "withMac" ? "with-mac" : "yes"}: runs it without asking`);
  }

  u = await mac({ withMac: true, runShown: () => 1 });
  ok(/^todo\s+Familiar for Mac: its update ended with code 1; see its lines above, then run .*familiar-mac doctor/m.test(u.text) && u.r.exitCode === 1, "its update failed: a todo, exit 1");

  ran.length = 0;
  u = await mac({ env: { FAMILIAR_CHAINED: "1" }, yes: true });
  ok(!ran.length && !/Familiar for Mac/.test(u.text), "run by Familiar for Mac's own update: not offered back (no loop)");
  u = await update(repo, { moved: false }, { platform: "darwin", home: path.join(tmp, "home-nomac"), env: {}, runShown, interactive: true, ask: async () => true });
  ok(!ran.length && !/Familiar for Mac/.test(u.text), "not found: skipped in silence");
  u = await update(repo, { moved: false }, { platform: "linux", home, env: {}, runShown, interactive: true, ask: async () => true });
  ok(!ran.length && !/Familiar for Mac/.test(u.text), "not on Linux");
  u = await update(repo, { dirty: ["M x"] }, { platform: "darwin", home, env: {}, runShown, withMac: true });
  ok(!ran.length, "an update that was refused does not go on to Familiar for Mac");
}

section("--dry-run: the steps, nothing done");
{
  const home = path.join(tmp, "home-mac");
  const repo = scratchRepo("dry");
  let ran = 0;
  let asked = 0;
  const u = await update(repo, { diff: ["host/package-lock.json", "extension/a.js"] }, { dryRun: true, platform: "darwin", home, env: {}, interactive: true, ask: async () => ((asked += 1), true), runShown: () => ((ran += 1), 0) });
  ok(u.lines[0].startsWith("dry    a dry run"), "says it is a dry run first");
  ok(/^fixed\s+would run git pull --ff-only from origin\/main \(dry run\)/m.test(u.text) && /would run npm ci --ignore-scripts in each folder/.test(u.text) && /would run node host\/build-list\.js/.test(u.text) && /would run the setup checks/.test(u.text) && /would reload Familiar/.test(u.text), "each step named");
  ok(/^fixed\s+would offer to run Familiar for Mac's update: .*familiar-mac update \(dry run\)/m.test(u.text) && !ran && !asked, "the Mac offer named, nobody asked, nothing run");
  ok(!u.f.gitCalls().some((c) => c.startsWith("pull") || c.startsWith("diff")) && !u.f.calls.some((c) => c.cmd !== "git") && u.reloads === 0 && u.checked === 0, "no pull, no npm, no build list, no checks, no reload");
  ok(/^dry\s+nothing was changed\.$/m.test(u.text) && u.r.exitCode === 0, "ends saying nothing changed; exit 0");
  const d = await update(repo, { dirty: ["M x"] }, { dryRun: true });
  ok(/has local changes/.test(d.text) && d.r.exitCode === 1, "local changes are reported in a dry run too");
  const wm = await update(repo, {}, { dryRun: true, platform: "darwin", home, env: {}, withMac: true });
  ok(/^fixed\s+would run Familiar for Mac's update/m.test(wm.text), "--with-mac in a dry run: would run");
}

section("real git: pull, the changed files, a diverged checkout, local changes");
{
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.org", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.org", GIT_TERMINAL_PROMPT: "0" };
  const git = (cwd, ...args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf-8", env: gitEnv });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const root = path.join(tmp, "git");
  const up = path.join(root, "up.git");
  const author = path.join(root, "author");
  const mine = path.join(root, "mine");
  fs.mkdirSync(root, { recursive: true });
  git(root, "init", "-q", "--bare", "-b", "main", up);
  git(root, "clone", "-q", up, author);
  fs.mkdirSync(path.join(author, "host"), { recursive: true });
  fs.mkdirSync(path.join(author, "extension"), { recursive: true });
  fs.writeFileSync(path.join(author, "host", "package-lock.json"), "{}\n");
  fs.writeFileSync(path.join(author, "host", "setup.js"), "// v1\n");
  fs.writeFileSync(path.join(author, "extension", "a.js"), "// v1\n");
  git(author, "add", "-A");
  git(author, "commit", "-q", "-m", "one");
  git(author, "push", "-q", "origin", "main");
  git(root, "clone", "-q", up, mine);

  // Real git, fake npm and node; git gets the isolated config.
  const calls = [];
  const run = (cmd, args, o = {}) => {
    calls.push({ cmd, args });
    if (cmd === "git") return spawnSync(cmd, args, { encoding: "utf-8", env: gitEnv, ...o });
    return { status: 0, stdout: "Wrote extension/build-files.json (1 files)\n" };
  };
  const go = async () => {
    const lines = [];
    calls.length = 0;
    const r = await runUpdate({ repoDir: mine, platform: "linux", run, node: "/fake/node", out: (l) => lines.push(l), reload: async () => browsers, checks: async () => ({ lines: [] }), interactive: false });
    return { r, text: lines.join("\n") };
  };

  let u = await go();
  ok(/^ok\s+git pull --ff-only: already up to date with origin\/main/m.test(u.text) && u.r.exitCode === 0, "nothing new: up to date");

  fs.writeFileSync(path.join(author, "host", "package-lock.json"), '{"v":2}\n');
  fs.writeFileSync(path.join(author, "extension", "a.js"), "// v2\n");
  git(author, "commit", "-q", "-am", "two");
  git(author, "push", "-q", "origin", "main");
  u = await go();
  ok(/^ok\s+pulled 1 commit\(s\) from origin\/main: [0-9a-f]{7}\.\.[0-9a-f]{7}, 2 file\(s\) changed/m.test(u.text), `pulled (${u.text.split("\n")[0]})`);
  ok(git(mine, "rev-parse", "HEAD") === git(author, "rev-parse", "HEAD"), "the checkout is at the upstream commit");
  ok(calls.some((c) => c.cmd === "npm" && c.args.includes(path.join(mine, "host"))) && calls.some((c) => c.cmd === "/fake/node"), "npm ci in host/ and the build list, from the real diff");

  fs.writeFileSync(path.join(mine, "untracked.txt"), "x\n");
  u = await go();
  ok(!/local changes/.test(u.text) && u.r.exitCode === 0, "an untracked file is not a local change");

  fs.writeFileSync(path.join(mine, "host", "setup.js"), "// edited\n");
  u = await go();
  ok(/^todo\s+.* has local changes \(M host\/setup\.js\); nothing was pulled/m.test(u.text) && u.r.exitCode === 1, "a changed tracked file: refused");
  git(mine, "checkout", "--", "host/setup.js");

  fs.writeFileSync(path.join(mine, "host", "setup.js"), "// mine\n");
  git(mine, "commit", "-q", "-am", "mine");
  fs.writeFileSync(path.join(author, "host", "setup.js"), "// theirs\n");
  git(author, "commit", "-q", "-am", "theirs");
  git(author, "push", "-q", "origin", "main");
  const headBefore = git(mine, "rev-parse", "HEAD");
  u = await go();
  ok(/^todo\s+this checkout has commits of its own, so it cannot fast-forward to origin\/main/m.test(u.text) && u.r.exitCode === 1, `diverged: stopped and said so (${u.text.split("\n")[0]})`);
  ok(git(mine, "rev-parse", "HEAD") === headBefore && !calls.some((c) => c.cmd === "npm"), "the checkout did not move; nothing installed");

  git(mine, "checkout", "-q", "-b", "loose");
  u = await go();
  ok(/^todo\s+this branch has no upstream to pull from/m.test(u.text), "a branch without upstream: said");
}

section("setup --check: setup's dry run, only the problems");
{
  const home = path.join(tmp, "home-check");
  const repo = path.join(tmp, "repo-check");
  fs.mkdirSync(path.join(home, "Library/Application Support/Google/Chrome"), { recursive: true });
  fs.mkdirSync(path.join(repo, "extension"), { recursive: true });
  fs.mkdirSync(path.join(repo, "host", "node_modules"), { recursive: true });
  let connected = 0;
  const base = { home, repoDir: repo, node: "/opt/node/bin/node", nodeVersion: "22.1.0", platform: "darwin", has: () => false, connected: async () => ((connected += 1), 1), run: () => ({ status: 0, stdout: "" }) };
  let c = await runSetupCheck(base);
  ok(c.lines.length >= 2 && c.lines.every((l) => l.state === "fixed" || l.state === "todo") && c.lines.some((l) => /native host launcher/.test(l.text)) && c.lines.some((l) => /native host manifest: Google Chrome, would write/.test(l.text)), "the launcher and the manifest it would write");
  ok(!fs.existsSync(path.join(repo, "host", "native-host-wrapper.sh")) && !fs.existsSync(path.join(home, "Library/Application Support/Google/Chrome/NativeMessagingHosts")), "nothing written");
  ok(connected === 0 && c.exitCode === 1, "no end-to-end check; exit 1");
  await runSetup({ ...base, noOpen: true, out: () => {} });
  c = await runSetupCheck(base);
  ok(c.lines.length === 0 && c.exitCode === 0, `after setup: nothing (${c.lines.map((l) => l.text).join(" | ")})`);
}

section("the CLI: unknown options print the usage and do nothing");
for (const args of [["update", "--bogus"], ["update", "--profiles"], ["setup", "--check", "--bogus"]]) {
  const res = spawnSync(process.execPath, [path.join(HERE, "..", "setup.js"), ...args], { encoding: "utf-8", env: { ...process.env, HOME: path.join(tmp, "nohome") } });
  ok(res.status === 2 && /Usage/.test(res.stdout) && !/^(ok|fixed|skip|todo)\s/m.test(res.stdout), `familiar ${args.join(" ")}: usage only, exit 2`);
}
{
  const res = spawnSync(process.execPath, [path.join(HERE, "..", "setup.js"), "help"], { encoding: "utf-8", env: { ...process.env, HOME: path.join(tmp, "nohome") } });
  ok(/familiar update \[--yes\] \[--dry-run\]/.test(res.stdout) && /familiar setup \[--yes\] \[--dry-run\]/.test(res.stdout) && !/--with-mac|--check/.test(res.stdout), "the usage names two options, not the ones kept for older scripts");
}

fs.rmSync(tmp, { recursive: true, force: true });
finish();
