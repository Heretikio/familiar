#!/usr/bin/env node
// Helper for host/test/parent-watch.test.mjs (not a test itself): runs the
// real watchParent() and exits with code 42 only when the reaper fires.
// Prints "ready <pid>" once watching. With --spawn-child it instead starts a
// detached copy of itself (the watched process), prints "child <pid>", and
// stays alive as that copy's parent until it is killed.

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

if (process.argv.includes("--spawn-child")) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    detached: true,
    stdio: "ignore",
    env: process.env
  });
  child.unref();
  process.stdout.write(`child ${child.pid}\n`);
  setInterval(() => {}, 60000);
} else {
  const { watchParent } = await import("../parent-watch.js");
  watchParent(() => process.exit(42));
  process.stdout.write(`ready ${process.pid}\n`);
  // Test hook: end normally after a while (to check the exit log line).
  const after = Number(process.env.WATCHED_EXIT_AFTER_MS);
  if (after > 0) setTimeout(() => process.exit(0), after);
  // Stay alive on our own: the watch timer is unref'd and must not be what
  // keeps this process running.
  setInterval(() => {}, 60000);
}
