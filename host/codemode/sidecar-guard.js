#!/usr/bin/env node
// Keeps the code mode sidecar (sidecar.mjs, and the workerd it starts) from
// outliving the MCP server that started it.
//
//   node sidecar-guard.js <server pid> <command> [args...]
//
// The server starts this guard as the leader of a new process group; the
// guard starts the command inside that same group. The server stops the
// sidecar by signalling the whole group. If the server dies without doing so
// (SIGKILL, a crash), the guard notices (its parent changes, or the server
// pid is gone) and signals the group itself, so wrangler and workerd go too.

import { spawn } from "node:child_process";

const [serverPidArg, command, ...args] = process.argv.slice(2);
const serverPid = Number(serverPidArg);
const startParent = process.ppid;
const CHECK_MS = Number(process.env.FAMILIAR_SIDECAR_GUARD_MS) || 500;

const child = spawn(command, args, { stdio: "inherit" });

let ending = false;
function endGroup() {
  if (ending) return;
  ending = true;
  try {
    process.kill(-process.pid, "SIGTERM");
  } catch {}
  setTimeout(() => {
    try {
      process.kill(-process.pid, "SIGKILL");
    } catch {}
    process.exit(0);
  }, 1500).unref();
}

function serverAlive() {
  if (process.ppid !== startParent) return false;
  try {
    process.kill(serverPid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM";
  }
}

const timer = setInterval(() => {
  if (!serverAlive()) endGroup();
}, CHECK_MS);

child.on("exit", (code, sig) => {
  clearInterval(timer);
  // The sidecar is gone; take anything it left in the group with it.
  try {
    process.kill(-process.pid, "SIGKILL");
  } catch {}
  process.exit(code ?? (sig ? 1 : 0));
});
child.on("error", () => process.exit(1));

// A signal for the group reaches the guard too: pass it on, then go.
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(sig, () => {
    try {
      child.kill(sig);
    } catch {}
    endGroup();
  });
}
