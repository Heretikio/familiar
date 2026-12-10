// Watchdog for MCP server processes.
//
// An MCP server talks to its client over stdio, and normally learns that the
// client went away when stdin reaches end of file. That does not always
// happen: if another process inherited a copy of the pipe's write end, stdin
// stays open after the client is gone and the server would live on forever,
// holding a bridge connection. So the server also checks on its parent
// process from time to time, and leaves when it is gone.
//
// Settings (milliseconds unless noted):
//   FAMILIAR_PARENT_CHECK_MS   how often to check (30000)
//   FAMILIAR_IDENTITY_EVERY    on Windows, verify the parent's creation time every N checks (10)
//   FAMILIAR_IDLE_EXIT_MS      optional: also leave after this long without a tool call

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

const LOG_KEEP_LINES = 200;
const startedAt = Date.now();
const startPpid = process.ppid;
let lastActivity = Date.now();
let reaperFired = false;

function positive(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function exitLogPath() {
  const folder = process.env.FAMILIAR_CONFIG_DIR || path.join(os.homedir(), ".config", "familiar");
  return { folder, file: path.join(folder, "server-exits.log") };
}

/**
 * Add `reason` to server-exits.log, stamped with the time and both process
 * ids, keeping only the newest LOG_KEEP_LINES lines. Logging never throws.
 */
function logExit(reason) {
  const { folder, file } = exitLogPath();
  const stamp = [new Date().toISOString(), "pid=" + process.pid, "ppid=" + process.ppid].join(" ");
  let earlier = [];
  try {
    earlier = fs.readFileSync(file, "utf-8").split("\n");
  } catch {
    // no log yet
  }
  const kept = [...earlier.filter((l) => l !== ""), `${stamp} ${reason}`].slice(-LOG_KEEP_LINES);
  try {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(file, kept.join("\n") + "\n");
  } catch {
    // the log is a convenience; losing a line is acceptable
  }
}

// Any other way out (stdin closed, a crash, a normal return) is logged too,
// so the log explains every exit, not only the watchdog's.
process.on("exit", (code) => {
  if (reaperFired) return;
  logExit(`exited with code ${code} before the parent watch had to act`);
});

/** Record that the server did something useful just now (resets the idle clock). */
export function noteActivity() {
  lastActivity = Date.now();
}

/** Is a process with this pid alive? Unknown answers count as alive. */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === "EPERM");
  }
}

/**
 * Windows only: when did the process with this pid start (Unix ms)? Resolves
 * null when it cannot be read. Used to notice a recycled pid.
 */
function windowsStartTime(pid) {
  return new Promise((resolve) => {
    const script =
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"; ` +
      `if ($p) { $p.CreationDate.ToFileTimeUtc() }`;
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 10000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      const text = String(stdout || "").trim();
      if (!/^\d+$/.test(text)) return resolve(null);
      // FILETIME: 100 ns ticks since 1601-01-01.
      const ms = Number(BigInt(text) / 10000n) - 11644473600000;
      resolve(Number.isFinite(ms) ? ms : null);
    });
  });
}

/**
 * Call onOrphaned once when the parent process is gone (or, if configured,
 * after a long idle period). Returns a function that stops the watch.
 */
export function watchParent(onOrphaned) {
  const period = positive(process.env.FAMILIAR_PARENT_CHECK_MS, 30000);
  const identityEvery = Math.max(1, Math.floor(positive(process.env.FAMILIAR_IDENTITY_EVERY, 10)));
  const idleLimit = positive(process.env.FAMILIAR_IDLE_EXIT_MS, 0);
  let ticks = 0;
  let busy = false;
  let stopped = false;

  const fire = (reason) => {
    if (reaperFired || stopped) return;
    reaperFired = true;
    stop();
    logExit(`REAPER FIRED: ${reason}`);
    process.stderr.write(`Parent process is gone (${reason}); this MCP server exits.\n`);
    try {
      onOrphaned(reason);
    } catch {}
  };

  const check = async () => {
    if (busy || stopped) return;
    busy = true;
    ticks++;
    try {
      const quietFor = Date.now() - lastActivity;
      if (idleLimit > 0 && quietFor > idleLimit) {
        return fire(`no tool activity in the last ${(quietFor / 1000).toFixed(0)} s`);
      }
      const ppid = process.ppid;
      if (ppid <= 1) return fire(`reparented to pid ${ppid}`);
      if (ppid !== startPpid) return fire(`reparented from ${startPpid} to ${ppid}`);
      if (!pidAlive(ppid)) return fire(`parent ${ppid} no longer exists`);
      if (process.platform === "win32" && ticks % identityEvery === 0) {
        const born = await windowsStartTime(ppid);
        if (born !== null && born > startedAt) return fire(`parent pid ${ppid} now belongs to a newer process`);
      }
    } catch {
      // A check that cannot be completed counts as "still parented".
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(check, period);
  if (typeof timer.unref === "function") timer.unref();

  function stop() {
    stopped = true;
    clearInterval(timer);
  }
  return stop;
}
