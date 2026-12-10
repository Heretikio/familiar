// The code mode sidecar never outlives its server. A stub wrangler (it starts
// a stand-in workerd and, like the real one, starts it again if it dies) runs
// in place of the real one; the server is ended four ways and every stub pid
// must be gone afterwards: stdin closed after the sidecar is ready, SIGTERM,
// SIGKILL of the server (the guard has to notice), and stdin closed while the
// sidecar is still starting. No network and no real wrangler needed.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";

if (process.platform === "win32") {
  console.log("SKIP: POSIX-only process checks");
  process.exit(0);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SERVER = path.join(ROOT, "host", "codemode", "server-codemode.js");
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-sidecar-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The stub worker folder: what startSidecar checks for, plus a fake wrangler.
const WORKER = path.join(SCRATCH, "worker");
fs.mkdirSync(path.join(WORKER, "node_modules", "@cloudflare", "codemode"), { recursive: true });
fs.writeFileSync(path.join(WORKER, "node_modules", "@cloudflare", "codemode", "package.json"), "{}");
// The stub wrangler module: startWorker starts a fake workerd (restarted if
// it dies, as workerd is) and is ready after STUB_READY_MS. sidecar.mjs loads
// it from the worker folder and prints the ready banner.
fs.mkdirSync(path.join(WORKER, "node_modules", "wrangler"), { recursive: true });
fs.writeFileSync(path.join(WORKER, "node_modules", "wrangler", "package.json"), JSON.stringify({ name: "wrangler", main: "index.js" }));
fs.writeFileSync(
  path.join(WORKER, "node_modules", "wrangler", "index.js"),
  `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const pidFile = process.env.STUB_PIDFILE;
const note = (pid) => fs.appendFileSync(pidFile, pid + "\\n");
exports.unstable_startWorker = async (options) => {
  if (options.dev.inspector !== false) throw new Error("the stub expects the inspector off");
  note(process.pid);
  let stopping = false;
  function startWorkerd() {
    const w = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    note(w.pid);
    w.on("exit", () => { if (!stopping) setTimeout(startWorkerd, 100); });
  }
  startWorkerd();
  process.on("SIGTERM", () => { stopping = true; });
  const ready = new Promise((r) => setTimeout(r, Number(process.env.STUB_READY_MS || 0)));
  return { ready, url: ready.then(() => new URL("http://127.0.0.1:1")), dispose: async () => { stopping = true; } };
};
`
);
fs.writeFileSync(path.join(WORKER, "package.json"), JSON.stringify({ type: "commonjs" }));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

async function startServer(name, readyMs = 0) {
  const pidFile = path.join(SCRATCH, `${name}.pids`);
  const env = {
    ...process.env,
    FAMILIAR_CODEMODE_WORKER_DIR: WORKER,
    FAMILIAR_PIPE: path.join(SCRATCH, `${name}.sock`),
    FAMILIAR_CONFIG_DIR: path.join(SCRATCH, `${name}-config`),
    FAMILIAR_PARENT_CHECK_MS: "200",
    STUB_PIDFILE: pidFile,
    STUB_READY_MS: String(readyMs)
  };
  const proc = spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "pipe"] });
  let err = "";
  proc.stderr.on("data", (c) => (err += c));
  const pids = () => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf-8").split("\n").filter(Boolean).map(Number) : []);
  // Wait for wrangler and its workerd to be up (2 pids).
  for (let i = 0; i < 100 && pids().length < 2; i++) await sleep(50);
  if (readyMs === 0) for (let i = 0; i < 100 && !/sandbox listening/.test(err); i++) await sleep(50);
  const exited = new Promise((r) => proc.once("exit", r));
  return { proc, pids, exited, log: () => err };
}

async function allGone(pids, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pids().every((p) => !alive(p))) return true;
    await sleep(100);
  }
  return pids().every((p) => !alive(p));
}

const cases = [
  ["stdin closed after the sidecar is ready", 0, (s) => s.proc.stdin.end()],
  ["SIGTERM", 0, (s) => s.proc.kill("SIGTERM")],
  ["SIGKILL of the server (the guard ends the group)", 0, (s) => s.proc.kill("SIGKILL")],
  ["stdin closed while the sidecar is still starting", 20000, (s) => s.proc.stdin.end()]
];

let n = 0;
for (const [title, readyMs, end] of cases) {
  section(title);
  const s = await startServer(`case${++n}`, readyMs);
  const before = s.pids();
  ok(before.length >= 2 && before.every(alive), `stub wrangler and workerd running (${before.join(", ")})`);
  end(s);
  await Promise.race([s.exited, sleep(5000)]);
  const gone = await allGone(s.pids);
  ok(gone, `no sidecar process survives (${s.pids().filter(alive).join(", ") || "none left"})`);
  if (!gone) for (const p of s.pids()) try { process.kill(p, "SIGKILL"); } catch {}
}

try {
  fs.rmSync(SCRATCH, { recursive: true, force: true });
} catch {}
done();
