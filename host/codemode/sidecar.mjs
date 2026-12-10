#!/usr/bin/env node
// Runs the execute_code sandbox Worker (host/codemode/worker) on loopback,
// through wrangler's startWorker API rather than the `wrangler dev` command:
// the command always opens a DevTools inspector port that any local process
// could attach to (and read each run's tool calls through). Here the
// inspector is off, the Worker gets the per-sidecar token and the callback
// port as bindings, and nothing is watched or reloaded.
//
//   node sidecar.mjs <worker dir> <port> <state dir>
//   env: FAMILIAR_CODEMODE_TOKEN    the token /execute and /generate require
//        FAMILIAR_CODEMODE_CALLBACK the MCP server's callback port
//
// Prints "Ready on http://127.0.0.1:<port>" once the Worker answers, and runs
// until it is killed (common.js kills its process group).

import path from "node:path";
import { createRequire } from "node:module";

const [workerDir, portArg, stateDir] = process.argv.slice(2);
const token = process.env.FAMILIAR_CODEMODE_TOKEN || "";
const callbackPort = process.env.FAMILIAR_CODEMODE_CALLBACK || "";

function fail(message) {
  process.stderr.write(`sidecar: ${message}\n`);
  process.exit(1);
}

if (!workerDir || !portArg || !stateDir) fail("usage: sidecar.mjs <worker dir> <port> <state dir>");
if (!/^[A-Za-z0-9_-]{20,}$/.test(token)) fail("FAMILIAR_CODEMODE_TOKEN is missing");
if (!/^\d+$/.test(callbackPort)) fail("FAMILIAR_CODEMODE_CALLBACK is missing");

// The token stays out of every child's environment (workerd included).
delete process.env.FAMILIAR_CODEMODE_TOKEN;

const require = createRequire(path.join(path.resolve(workerDir), "package.json"));
let wrangler;
try {
  wrangler = require("wrangler");
} catch (e) {
  fail(`wrangler is not installed in ${workerDir} (${e.message})`);
}
const startWorker = wrangler.unstable_startWorker || wrangler.startWorker;
if (typeof startWorker !== "function") fail("this wrangler has no startWorker API");

const worker = await startWorker({
  config: path.join(path.resolve(workerDir), "wrangler.jsonc"),
  bindings: {
    EXEC_TOKEN: { type: "plain_text", value: token },
    CALLBACK_PORT: { type: "plain_text", value: callbackPort }
  },
  dev: {
    server: { hostname: "127.0.0.1", port: Number(portArg) },
    inspector: false,
    persist: stateDir,
    watch: false,
    liveReload: false,
    remote: false,
    logLevel: "warn"
  }
});
await worker.ready;
const url = await worker.url;
process.stdout.write(`Ready on ${url.origin}\n`);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  try {
    await worker.dispose();
  } catch {}
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
setInterval(() => {}, 1 << 30);
