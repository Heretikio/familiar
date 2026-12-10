#!/usr/bin/env node
// host/parent-watch.js: an MCP server leaves when the process that started it
// is gone, and is left alone while that process lives.
//
// The watched process is host/test/watched-child.mjs, which runs the real
// watchParent() and exits with code 42 only when the reaper fires. Timings
// are shortened with FAMILIAR_PARENT_CHECK_MS and FAMILIAR_IDENTITY_EVERY.
//
// Slow (about 20 s). Run: node host/test/parent-watch.test.mjs

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// Every process this test starts writes its exit breadcrumbs (host-exits.log,
// server-exits.log) under a scratch folder, never under the real
// ~/.config/familiar of the person running the tests.
{
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const scratch = mkdtempSync(path.join(tmpdir(), "familiar-host-test-"));
  process.env.HOME = scratch;
  process.env.FAMILIAR_CONFIG_DIR = path.join(scratch, "config");
  process.on("exit", () => {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {}
  });
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "watched-child.mjs");
const EXIT_LOG = path.join(process.env.FAMILIAR_CONFIG_DIR, "server-exits.log");

let passes = 0;
let failures = 0;
const ok = (cond, message) => {
  cond ? passes++ : failures++;
  console.log((cond ? "  PASS " : "  FAIL ") + message);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = fn();
    if (v) return v;
    await sleep(50);
  }
  return fn();
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
const exitLog = () => {
  try {
    return fs.readFileSync(EXIT_LOG, "utf-8");
  } catch {
    return "";
  }
};

const started = new Set();
process.on("exit", () => {
  for (const pid of started) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
});

function startChild(env) {
  const proc = spawn(process.execPath, [CHILD], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  started.add(proc.pid);
  const out = { proc, stdout: "", stderr: "", code: null };
  proc.stdout.on("data", (c) => (out.stdout += c));
  proc.stderr.on("data", (c) => (out.stderr += c));
  proc.on("exit", (code) => {
    out.code = code;
    started.delete(proc.pid);
  });
  return out;
}

console.log("== a healthy parent: the child stays (200 ms checks, identity every 2) ==");
{
  const c = startChild({ FAMILIAR_PARENT_CHECK_MS: "200", FAMILIAR_IDENTITY_EVERY: "2" });
  await until(() => /ready/.test(c.stdout), 5000);
  await sleep(6000);
  ok(c.code === null, "still running after 6 s");
  ok(!/Parent process is gone/.test(c.stderr), "never reported its parent gone");
  c.proc.kill();
}

console.log("== identity check on every tick (150 ms) ==");
{
  const c = startChild({ FAMILIAR_PARENT_CHECK_MS: "150", FAMILIAR_IDENTITY_EVERY: "1" });
  await until(() => /ready/.test(c.stdout), 5000);
  await sleep(5000);
  ok(c.code === null && !/Parent process is gone/.test(c.stderr), "still running after 5 s");
  c.proc.kill();
}

console.log("== the parent dies: the child leaves ==");
{
  // A middle process starts the watched child detached and then is killed,
  // so the child is orphaned while its own stdio stays untouched.
  const proc = spawn(process.execPath, [CHILD, "--spawn-child"], {
    env: { ...process.env, FAMILIAR_PARENT_CHECK_MS: "200", FAMILIAR_IDENTITY_EVERY: "2" },
    stdio: ["ignore", "pipe", "ignore"]
  });
  started.add(proc.pid);
  let out = "";
  proc.stdout.on("data", (c) => (out += c));
  const m = await until(() => out.match(/child (\d+)/), 5000);
  const childPid = m ? Number(m[1]) : null;
  if (childPid) started.add(childPid);
  ok(!!childPid && alive(childPid), `the watched child runs (pid ${childPid})`);
  await sleep(1000);
  ok(!!childPid && alive(childPid), "and stays while its parent lives");
  proc.kill("SIGKILL");
  const gone = await until(() => childPid && !alive(childPid), 6000);
  ok(!!gone, "after the parent is killed, the child exits within a few seconds");
  ok(new RegExp(`pid=${childPid} .*REAPER FIRED`).test(exitLog()), "and the reason is in server-exits.log");
}

console.log("== optional idle exit ==");
{
  const c = startChild({ FAMILIAR_PARENT_CHECK_MS: "100", FAMILIAR_IDLE_EXIT_MS: "300" });
  await until(() => c.code !== null, 4000);
  ok(c.code === 42 && /Parent process is gone/.test(c.stderr) && /no tool activity/.test(c.stderr), `exits (code ${c.code}) after the idle limit`);
}

console.log("== a normal exit is logged as such ==");
{
  const c = startChild({ FAMILIAR_PARENT_CHECK_MS: "200", WATCHED_EXIT_AFTER_MS: "300" });
  await until(() => c.code !== null, 4000);
  ok(c.code === 0, "the child ended on its own");
  ok(new RegExp(`pid=${c.proc.pid} .*exited with code 0 before the parent watch had to act`).test(exitLog()), "server-exits.log records an exit the watch did not cause");
}

console.log(`\n${passes}/${passes + failures} passed`);
process.exit(failures ? 1 : 0);
