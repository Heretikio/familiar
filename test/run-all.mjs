#!/usr/bin/env node
// Run every test file in the repository, one node process each.
//
//   node test/run-all.mjs            all tests under test/ and host/test/
//   node test/run-all.mjs --fast     skip the slow bridge and code-mode sandbox tests
//   node test/run-all.mjs agent      only files whose path contains "agent"
//
// A test file is any *.test.mjs. It passes when it exits 0.
//
// Every file runs with HOME (and FAMILIAR_CONFIG_DIR) pointed at a fresh temp
// folder, so tests that start a real native-host.js never append to the
// real ~/.config/familiar logs. FAMILIAR_TEST_REAL_HOME=1 turns
// this off.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Slow: many processes or real wrangler/workerd sidecars.
const SLOW = [
  "host/test/ownership.test.mjs",
  "host/test/parent-watch.test.mjs",
  "test/codemode/sandbox.test.mjs",
  "test/codemode/stdio.test.mjs"
];

function walk(dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith(".test.mjs")) out.push(p);
  }
  return out;
}

const args = process.argv.slice(2);
const fast = args.includes("--fast");
const filters = args.filter((a) => !a.startsWith("--"));

let files = [...walk(path.join(ROOT, "test")), ...walk(path.join(ROOT, "host", "test"))]
  .map((f) => path.relative(ROOT, f).split(path.sep).join("/"))
  .sort();
if (fast) files = files.filter((f) => !SLOW.includes(f));
if (filters.length) files = files.filter((f) => filters.some((x) => f.includes(x)));

const env = { ...process.env };
let tempHome = null;
if (!process.env.FAMILIAR_TEST_REAL_HOME) {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-test-home-"));
  env.HOME = tempHome;
  env.FAMILIAR_CONFIG_DIR = path.join(tempHome, ".config", "familiar");
}

const failed = [];
for (const file of files) {
  const res = spawnSync(process.execPath, [file], { cwd: ROOT, encoding: "utf-8", timeout: 300000, env });
  const pass = res.status === 0;
  console.log(`${pass ? "PASS" : "FAIL"}  ${file}`);
  if (!pass) {
    failed.push(file);
    const tail = `${res.stdout || ""}${res.stderr || ""}`.trim().split("\n").slice(-25).join("\n");
    console.log(tail.replace(/^/gm, "      "));
  }
}

if (tempHome) {
  try {
    fs.rmSync(tempHome, { recursive: true, force: true });
  } catch {}
}

console.log(`\n${files.length - failed.length}/${files.length} test files passed`);
if (failed.length) {
  console.log(`Failed: ${failed.join(", ")}`);
  process.exit(1);
}
