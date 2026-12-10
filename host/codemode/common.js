// Shared machinery for the two code mode MCP servers (server-codemode.js and
// server-hybrid.js).
//
// Both servers load the tool runtime in their own process and join the
// browser bridge as an ordinary client. On top of that they run a sandbox
// sidecar (sidecar.mjs, which runs workerd on this machine) and a small
// loopback HTTP server. execute_code posts the model's program to the sidecar;
// each `chrome.<tool>(...)` inside the program comes back to the loopback
// server, which hands it to the runtime like any other tool call.
//
//   MCP client --stdio--> server-*.js --POST /execute--> workerd isolate
//                              ^                              |
//                              +---- POST <run>/tool/<name> --+
//
// Everything here logs to stderr only: stdout carries MCP frames.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { generateTsApi } from "./ts-api.js";

export const CODEMODE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const HOST_DIR = path.resolve(CODEMODE_DIR, "..");
// FAMILIAR_CODEMODE_WORKER_DIR points the sidecar at another worker folder
// (tests use a stub wrangler there).
export const WORKER_DIR = process.env.FAMILIAR_CODEMODE_WORKER_DIR || path.join(CODEMODE_DIR, "worker");
const GUARD = path.join(CODEMODE_DIR, "sidecar-guard.js");
const SIDECAR = path.join(CODEMODE_DIR, "sidecar.mjs");

export const NAMESPACE = "chrome";
export const RUN_BUDGET_MS = 300000; // default execute_code budget: 5 minutes
export const WARMUP_BUDGET_MS = 30000;
export const SIDECAR_READY_LIMIT_MS = 60000;
export const SIDECAR_WAIT_ON_CALL_MS = 30000;
export const CANCELLED_TEXT = "cancelled by the client";

// Tools the code mode servers answer themselves, never sent to the browser
// under these names. FAMILIAR_HIDE_TOOLS can still hide them.
export const OWN_TOOLS = ["execute_code", "screenshot", "zoom", "recording_ack"];

export function log(prefix, message) {
  try {
    process.stderr.write(`[${prefix}] ${message}\n`);
  } catch {}
}

// ---------------------------------------------------------------------------
// Unwrapping MCP results into plain values for sandbox code
// ---------------------------------------------------------------------------

/**
 * Index just past the first complete JSON object or array that starts at
 * `start`, or -1 when the brackets never balance. Brackets inside JSON
 * strings (escaped quotes included) do not count.
 */
export function findJsonEnd(text, start = 0) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) return i + 1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

/**
 * If `text` opens with a JSON object or array, return { value, rest } where
 * rest is whatever follows it (trimmed). Otherwise null.
 */
export function leadingJson(text) {
  if (typeof text !== "string") return null;
  const start = text.length - text.trimStart().length;
  const first = text[start];
  if (first !== "{" && first !== "[") return null;
  const end = findJsonEnd(text, start);
  if (end < 0) return null;
  try {
    return { value: JSON.parse(text.slice(start, end)), rest: text.slice(end).trim() };
  } catch {
    return null;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function textValue(text) {
  const lead = leadingJson(text);
  if (!lead) return text;
  if (isPlainObject(lead.value) && lead.rest) return { ...lead.value, _text: lead.rest };
  return lead.value;
}

/** What sandbox code receives for a tool's MCP result. */
export function unwrapToolResult(result) {
  if (!result || typeof result !== "object" || !Array.isArray(result.content)) return result;
  const blocks = result.content;
  if (blocks.length === 1 && blocks[0] && blocks[0].type === "text") {
    return textValue(String(blocks[0].text ?? ""));
  }
  return blocks.map((block) => {
    if (!block || typeof block !== "object") return block;
    switch (block.type) {
      case "text":
        return { type: "text", value: textValue(String(block.text ?? "")) };
      case "image":
        return {
          type: "image",
          mimeType: block.mimeType,
          note: "Image data is not available inside execute_code. Use the screenshot tool outside the sandbox to look at the page.",
        };
      case "resource":
        return { type: "resource", uri: block.resource && block.resource.uri };
      default:
        return block;
    }
  });
}

/** The text an error result carries, for the sandbox's thrown Error. */
export function resultErrorText(result, name) {
  const texts = Array.isArray(result && result.content)
    ? result.content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text)
    : [];
  const joined = texts.join("\n").trim();
  return joined || `chrome.${name} reported an error without a message`;
}

// ---------------------------------------------------------------------------
// Tool list, filtering and argument repair
// ---------------------------------------------------------------------------

function splitList(value) {
  return String(value || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Same rule as the runtime's filterTools: keep-only list first, then hide. */
export function filterByEnv(tools, env = process.env) {
  const only = new Set(splitList(env.FAMILIAR_TOOLS));
  const hide = new Set(splitList(env.FAMILIAR_HIDE_TOOLS));
  return tools.filter((t) => (only.size === 0 || only.has(t.name)) && !hide.has(t.name));
}

/** Whether one of the server's own tools is listed: only FAMILIAR_HIDE_TOOLS removes it. */
export function ownToolVisible(name, env = process.env) {
  return !splitList(env.FAMILIAR_HIDE_TOOLS).includes(name);
}

/** Names in FAMILIAR_TOOLS that match neither a browser tool nor one of ours. */
export function unknownToolNames(tools, env = process.env) {
  const known = new Set([...tools.map((t) => t.name), ...OWN_TOOLS]);
  return splitList(env.FAMILIAR_TOOLS).filter((n) => !known.has(n));
}

/**
 * Builds the tool view a code mode server works with.
 *   runtime:     the tool runtime module (callTool, filterTools, coerceBySchema, normalizeArgs ...)
 *   definitions: the tool-definitions module (TOOLS, toolsAsJsonSchemaList)
 * Returns { all, listed, allowed, shapes, prepareArgs }.
 */
export function buildToolView({ runtime, definitions, env = process.env }) {
  const all = definitions.toolsAsJsonSchemaList();
  const filter =
    typeof runtime.filterTools === "function" ? (list) => runtime.filterTools(list, env) : (list) => filterByEnv(list, env);
  const listed = filter(all);
  const allowed = new Set(listed.map((t) => t.name));
  const shapes = new Map((definitions.TOOLS || []).map((t) => [t.name, t.paramShape]));
  const prepareArgs = (name, args) => {
    let out = args === undefined || args === null ? {} : args;
    if (typeof runtime.normalizeArgs === "function") out = runtime.normalizeArgs(out);
    const shape = shapes.get(name);
    if (shape && typeof runtime.coerceBySchema === "function") out = runtime.coerceBySchema(shape, out);
    return out;
  };
  return { all, listed, allowed, shapes, prepareArgs };
}

// ---------------------------------------------------------------------------
// Loopback callback server: sandbox tool calls come back here
// ---------------------------------------------------------------------------

function sendJson(res, status, body) {
  const data = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, data ? { "content-type": "application/json" } : {});
  res.end(data);
}

/**
 * Starts the loopback server.
 *   callTool(name, args, { signal }) -> MCP result (never throws in practice)
 *   isAllowed(name) -> false refuses the call (tool hidden in this session)
 *   prepareArgs(name, args) -> repaired args
 *
 * Every execute_code run gets its own unguessable path prefix, so nothing but
 * that run's sandbox can reach the browser through this port, and requests
 * carrying a browser Origin header are refused outright. Returns
 * { port, beginRun(signal) -> { url, end() }, close() }.
 */
export function openToolCallbackServer({ callTool, isAllowed = () => true, prepareArgs = (_n, a) => a }) {
  const runs = new Map(); // run id -> { controller }

  const server = http.createServer((req, res) => {
    if (req.headers.origin) return sendJson(res, 403, { error: "browser requests are not accepted" });
    const match = /^\/run\/([A-Za-z0-9_-]+)\/tool\/([^/?#]+)$/.exec(req.url || "");
    if (req.method !== "POST" || !match) return sendJson(res, 404);
    const run = runs.get(match[1]);
    if (!run) return sendJson(res, 404);

    let name;
    try {
      name = decodeURIComponent(match[2]);
    } catch {
      return sendJson(res, 400, { error: "tool name is not valid URL encoding" });
    }

    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("error", () => {});
    req.on("end", async () => {
      let args = {};
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw.trim()) {
        try {
          args = JSON.parse(raw);
        } catch (e) {
          return sendJson(res, 400, { error: `request body is not valid JSON: ${e.message}` });
        }
      }
      if (run.controller.signal.aborted) return sendJson(res, 500, { error: CANCELLED_TEXT });
      if (!isAllowed(name)) {
        return sendJson(res, 500, { error: `chrome.${name} is not available in this session (FAMILIAR_TOOLS / FAMILIAR_HIDE_TOOLS).` });
      }
      try {
        const result = await callTool(name, prepareArgs(name, args), { signal: run.controller.signal });
        if (run.controller.signal.aborted) return sendJson(res, 500, { error: CANCELLED_TEXT });
        if (result && result.isError) return sendJson(res, 500, { error: resultErrorText(result, name) });
        sendJson(res, 200, unwrapToolResult(result) ?? null);
      } catch (e) {
        sendJson(res, 500, { error: (e && e.message) || String(e) });
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      server.on("error", (e) => log("codemode", `callback server error: ${e.message}`));
      const port = server.address().port;
      resolve({
        port,
        beginRun(signal) {
          const id = crypto.randomBytes(18).toString("base64url");
          const controller = new AbortController();
          const onAbort = () => controller.abort();
          if (signal) {
            if (signal.aborted) controller.abort();
            else signal.addEventListener("abort", onAbort, { once: true });
          }
          runs.set(id, { controller });
          return {
            id,
            url: `http://127.0.0.1:${port}/run/${id}`,
            signal: controller.signal,
            end() {
              runs.delete(id);
              if (signal) signal.removeEventListener("abort", onAbort);
            },
          };
        },
        close() {
          for (const run of runs.values()) run.controller.abort();
          runs.clear();
          try {
            server.closeAllConnections?.();
          } catch {}
          return new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}

// ---------------------------------------------------------------------------
// The sandbox sidecar (sidecar.mjs: wrangler's startWorker, no inspector)
// ---------------------------------------------------------------------------

/** Ask the OS for a free loopback port. The short race before use is accepted. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// Every sidecar process this server started and that has not exited yet,
// ready or not. Whatever the reason the server ends, these are killed (with
// their process groups) on the way out.
const liveSidecars = new Set();

/** Kill every sidecar still running (and its group). Synchronous. */
export function killAllSidecars(signal = "SIGKILL") {
  for (const child of liveSidecars) killTree(child, signal);
}

/** Kill a detached child and everything it started. Synchronous; errors swallowed. */
export function killTree(child, signal = "SIGTERM") {
  if (!child || !child.pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      process.kill(-child.pid, signal);
    }
  } catch {}
}

/**
 * Start the sandbox Worker (sidecar.mjs, which runs it through wrangler's
 * startWorker API with the DevTools inspector off) and resolve once it prints
 * its ready banner. The Worker answers only requests that carry this
 * sidecar's random token, and calls tools only on 127.0.0.1:<callbackPort>,
 * never on an address a request names. Resolves { port, child, stateDir,
 * token }; rejects with the captured output when it exits early, cannot
 * spawn, or is not ready in time.
 */
export async function startSidecar({ variant, callbackPort, workerDir = WORKER_DIR, readyLimitMs = SIDECAR_READY_LIMIT_MS } = {}) {
  // Without the Worker's own library nothing can run, and fetching wrangler
  // through npx would only download it to fail at build time.
  if (!fs.existsSync(path.join(workerDir, "node_modules", "@cloudflare", "codemode", "package.json"))) {
    throw new Error(
      `the sandbox dependencies are not installed in ${workerDir} (run ./install.sh --with-codemode <extension-id>, or npm ci --ignore-scripts in that folder)`
    );
  }
  if (!fs.existsSync(path.join(workerDir, "node_modules", "wrangler", "package.json"))) {
    throw new Error(`wrangler is not installed in ${workerDir} (run ./install.sh --with-codemode <extension-id>, or npm ci --ignore-scripts in that folder)`);
  }
  if (!Number.isInteger(callbackPort) || callbackPort <= 0) throw new Error("no callback port for the sandbox");
  const port = await freePort();
  // A fresh folder only this account can open, under a name nobody can take
  // first (mkdtemp). The variant and pid stay in its name, so the sidecar's
  // processes can be found by their command line.
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), `familiar-codemode-${variant}-${process.pid}-`));
  const token = crypto.randomBytes(24).toString("base64url");
  const args = [SIDECAR, workerDir, String(port), stateDir];
  const env = {
    ...process.env,
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    WRANGLER_SEND_METRICS: "false", // no usage reporting from the local sidecar
    // In the environment, not the command line: other accounts can read a
    // process's arguments, not its environment.
    FAMILIAR_CODEMODE_TOKEN: token,
    FAMILIAR_CODEMODE_CALLBACK: String(callbackPort),
  };

  let child;
  const spawnOpts = { cwd: workerDir, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true };
  // POSIX: a guard leads a new process group and runs the sidecar (and so
  // workerd) inside it; the group is killed as one, and the guard kills it
  // by itself if this server dies first (sidecar-guard.js).
  try {
    if (process.platform === "win32") child = spawn(process.execPath, args, spawnOpts);
    else child = spawn(process.execPath, [GUARD, String(process.pid), process.execPath, ...args], { ...spawnOpts, detached: true });
  } catch (e) {
    try {
      fs.rmSync(stateDir, { recursive: true, force: true });
    } catch {}
    throw new Error(`could not start the sandbox: ${e.message}`);
  }
  liveSidecars.add(child);
  child.once("exit", () => liveSidecars.delete(child));

  return new Promise((resolve, reject) => {
    let output = "";
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        killTree(child);
        try {
          fs.rmSync(stateDir, { recursive: true, force: true });
        } catch {}
        reject(err);
      } else {
        resolve({ port, child, stateDir, token });
      }
    };
    const onData = (chunk) => {
      const text = chunk.toString("utf8");
      for (const line of text.split(/\r?\n/)) if (line.trim()) log(`sandbox:${variant}`, line);
      if (!settled) {
        output += text;
        if (output.includes("Ready on ")) finish(null);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("error", (e) => finish(new Error(`could not start the sandbox: ${e.message}`)));
    child.once("exit", (code, sig) =>
      finish(new Error(`the sandbox exited before it was ready (code ${code ?? sig}).\n${output.trim()}`))
    );
    const timer = setTimeout(
      () => finish(new Error(`the sandbox was not ready after ${Math.round(readyLimitMs / 1000)}s.\n${output.trim()}`)),
      readyLimitMs
    );
  });
}

/** POST a program to a running sidecar, with its token. Throws on a non-2xx answer. */
export async function postExecute(workerPort, body, signal, token) {
  const res = await fetch(`http://127.0.0.1:${workerPort}/execute`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-familiar-token": String(token || "") },
    body: JSON.stringify(body),
    signal,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`sandbox answered HTTP ${res.status}: ${text}`);
  return JSON.parse(text);
}

// ---------------------------------------------------------------------------
// Result packing
// ---------------------------------------------------------------------------

/** One text block for the model; isError exactly when the program failed. */
export function formatRunReport(reply) {
  const r = reply && typeof reply === "object" ? reply : {};
  const lines = [];
  if (Number.isFinite(r.latencyMs)) lines.push(`Ran in ${r.latencyMs} ms`);
  const calls = Array.isArray(r.calls) ? r.calls : [];
  if (calls.length) {
    const timings = calls.map((c) => `${c.tool}=${c.latencyMs}ms`);
    lines.push(`Made ${calls.length} browser tool call${calls.length === 1 ? "" : "s"}: ${timings.join(" | ")}`);
  }
  const failed = r.error !== undefined && r.error !== null && r.error !== "";
  if (failed) lines.push(`Error: ${r.error}`);
  const logs = Array.isArray(r.logs) ? r.logs : [];
  if (logs.length) {
    lines.push("Console:");
    for (const l of logs) lines.push(`  ${l}`);
  }
  lines.push("Returned:");
  if (typeof r.result === "string") lines.push(r.result);
  else if (r.result === undefined) lines.push("undefined");
  else lines.push(JSON.stringify(r.result, null, 2));
  const out = { content: [{ type: "text", text: lines.join("\n") }] };
  if (failed) out.isError = true;
  return out;
}

export function errorResult(text) {
  return { content: [{ type: "text", text }], isError: true };
}

// ---------------------------------------------------------------------------
// What the model is told
// ---------------------------------------------------------------------------

export const BROWSER_GUIDANCE = `Everything here happens in the operator's actual browser session: their logins and cookies are live, so a click, a submitted form or a page load changes real things.

Repetition is the case for execute_code, a tool models tend to pass over. The program you give it runs in a sandbox where each other tool of this server is an async function on a global object named chrome; with loops and conditions, one call can carry many steps.

A good rhythm:
1. The first time through a flow, do it step by step.
2. Before you hand-step that same sequence a second time in this session, write it as one execute_code program.
3. In the program, reuse the coordinates you already used if the page has not changed, and call chrome.find(...) for anything that may have moved.
4. Batch only the steps whose result you can foresee; if a step depends on what appears on screen, look before going on.
5. Afterwards, confirm the batch did what you wanted. If it did not, go through it by hand to see where it went another way.

The other tools work as you would expect: one call at a time, with a look at the page whenever the next action depends on the result.`;

export const RECORDING_GUIDANCE = `Recordings the operator makes in the browser reach you through this server, which also acts as a Claude Code channel. A finished recording shows up as a channel message whose attributes are event="recording_complete", recording_id, path and schema.

When one arrives:
- Call recording_ack with its recording_id straight away, before anything else.
- In the folder named by path, read the schema document before trace.json.
- trace.json keeps several tracks (page behavior, cursor, image frames, narration) against one clock. Keep them apart and relate them by timestamp.
- Events marked inferred are guesses; what the operator says in the narration settles them.
- Then do what the operator asks, with the recording as your guide, and apply it to similar tasks too. If no request has come yet, say you have the recording and wait for one.`;

const EXECUTE_BODY = `Runs one JavaScript program against the browser, so a whole sequence of tool calls happens in a single request.

The program:
- is a single async arrow function, for example: async () => { await chrome.navigate({ url: "https://example.com", tabId: 1 }); return await chrome.find({ query: "sign in button", tabId: 1 }); }
- reaches tools only through the chrome object (chrome.navigate, chrome.computer, chrome.find, ...); without the chrome. prefix a name is undefined and the program fails with a ReferenceError;
- is plain JavaScript: no TypeScript, and no named function declarations (use arrow functions or function expressions);
- hands back its return value as the result of this call.

What a tool call gives back: the tool's result as a value. JSON results arrive parsed (the evaluated value for javascript_tool, the list of matches for find); any other result arrives as text. The API below types outputs as unknown, so try a tool once in a small program before relying on the shape of what it returns.

Timing and targets: timers in the sandbox are no way to wait for the browser. Use chrome.computer({ action: "wait", duration, tabId }), and better still, check repeatedly for the condition you need instead of pausing for a fixed time. If an element may have moved, locate it with chrome.find; the ref it gives works wherever a coordinate is accepted.

Scope: return as soon as you reach a step whose outcome you need to see, with whatever you need to decide. Images cannot be viewed from the sandbox, so take screenshots with the regular tool. A thrown error comes back in the result; correct the program and run it again. If a batch keeps going wrong, strengthen it (proper waits, retries, refs instead of positions) rather than falling back to single steps.`;

const VARIANT_NOTES = {
  codemode:
    "Only three tools are exposed directly here: execute_code, screenshot and zoom. The other browser tools can be reached only as chrome.* calls in a program. If you can see at least two actions ahead, put them in execute_code.",
  hybrid:
    "The browser tools are exposed directly as well as inside programs. Screenshots and zoom go through the direct computer tool, because a program cannot look at images. Choose execute_code for a run of steps you can predict without seeing an image in between; choose the direct tools for one-off calls and for steps that hinge on what a screenshot shows.",
};

export function executeCodeDescription(variant, tools) {
  const api = generateTsApi(tools, NAMESPACE);
  return `${EXECUTE_BODY}\n\nAvailable API:\n\n${api}\n\n${VARIANT_NOTES[variant] || ""}`.trim();
}

// ---------------------------------------------------------------------------
// The code mode core: sandbox lifecycle plus execute_code
// ---------------------------------------------------------------------------

/**
 * Wires the callback server, the sidecar and execute_code together.
 *   variant:  "codemode" | "hybrid"
 *   runtime:  object with callTool(name, args, { signal })
 *   view:     result of buildToolView
 *   launchSandbox: ({ callbackPort }) => Promise<{ run(body, signal), stop() }>; defaults to sidecar.mjs
 * Returns { description, execute(code, { signal, timeoutMs }), status(), close() }.
 */
export async function createCodeMode({ variant, runtime, view, launchSandbox, warmUp = true }) {
  const callback = await openToolCallbackServer({
    callTool: (name, args, opts) => runtime.callTool(name, args, opts),
    isAllowed: (name) => view.allowed.has(name),
    prepareArgs: view.prepareArgs,
  });
  const toolNames = view.listed.map((t) => t.name);
  const description = executeCodeDescription(variant, view.listed);

  const launch = launchSandbox || ((opts) => launchWranglerSandbox(variant, opts));
  let sandbox = null;
  let failure = null;
  let closed = false;

  const runOnce = async (code, { signal, timeoutMs } = {}) => {
    const run = callback.beginRun(signal);
    try {
      // Only the run's id: the sandbox builds the callback address from the
      // port it was started with, so a request cannot point it elsewhere.
      return await sandbox.run(
        { code, toolNames, runId: run.id, namespace: NAMESPACE, timeoutMs: timeoutMs || RUN_BUDGET_MS },
        run.signal
      );
    } finally {
      run.end();
    }
  };

  const ready = (async () => {
    try {
      const sb = await launch({ callbackPort: callback.port });
      if (closed) {
        await sb.stop();
        return;
      }
      sandbox = sb;
      log(variant, "execute_code sandbox is ready");
      if (warmUp) {
        const t0 = Date.now();
        try {
          await runOnce("async () => 0", { timeoutMs: WARMUP_BUDGET_MS });
          log(variant, `sandbox ready after ${Date.now() - t0} ms of preparation`);
        } catch (e) {
          log(variant, `sandbox warm-up failed: ${e.message}`);
        }
      }
    } catch (e) {
      failure = e;
      log(variant, `execute_code is unavailable: ${e.message}`);
    }
  })();

  async function execute(code, { signal, timeoutMs } = {}) {
    if (signal && signal.aborted) return errorResult(`execute_code was ${CANCELLED_TEXT}.`);
    if (!sandbox && !failure) {
      let timer;
      let onAbort;
      await Promise.race([
        ready,
        new Promise((r) => (timer = setTimeout(r, SIDECAR_WAIT_ON_CALL_MS))),
        new Promise((r) => {
          onAbort = r;
          signal?.addEventListener("abort", r, { once: true });
        }),
      ]);
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    if (signal && signal.aborted) return errorResult(`execute_code was ${CANCELLED_TEXT}.`);
    if (failure) {
      return errorResult(
        `The execute_code sandbox is unavailable: ${failure.message}\nThe other browser tools still work. Install the sandbox with ./install.sh --with-codemode <extension-id> and restart this MCP server.`
      );
    }
    if (!sandbox) return errorResult("The execute_code sandbox is still starting. Try again in a few seconds.");
    try {
      return formatRunReport(await runOnce(typeof code === "string" ? code : "", { signal, timeoutMs }));
    } catch (e) {
      if (signal && signal.aborted) return errorResult(`execute_code was ${CANCELLED_TEXT}.`);
      return errorResult(`execute_code could not reach the sandbox: ${e.message}`);
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    const sb = sandbox;
    sandbox = null;
    try {
      if (sb) await sb.stop();
    } catch {}
    // A sidecar still starting has no sandbox object yet: kill it here, or it
    // would be left running once this process exits.
    if (!launchSandbox) killAllSidecars("SIGKILL");
    try {
      await callback.close();
    } catch {}
  }

  return {
    description,
    execute,
    ready,
    close,
    stopSync: () => sandbox && sandbox.stopSync && sandbox.stopSync(),
    status: () => (sandbox ? "ready" : failure ? "failed" : "starting"),
  };
}

/** The real sandbox: sidecar.mjs plus postExecute. */
export async function launchWranglerSandbox(variant, { callbackPort } = {}) {
  const { port, child, stateDir, token } = await startSidecar({ variant, callbackPort });
  log(variant, `sandbox listening on 127.0.0.1:${port}`);
  let stopped = false;
  const removeState = () => {
    try {
      fs.rmSync(stateDir, { recursive: true, force: true });
    } catch {}
  };
  const stopSync = () => {
    if (stopped) return;
    stopped = true;
    killTree(child, "SIGTERM");
    removeState();
  };
  return {
    port,
    child,
    stateDir,
    run: (body, signal) => postExecute(port, body, signal, token),
    stopSync,
    async stop() {
      if (stopped) return;
      stopped = true;
      const gone = new Promise((r) => {
        if (child.exitCode !== null || child.signalCode !== null) return r();
        child.once("exit", () => r());
      });
      killTree(child, "SIGTERM");
      const timer = setTimeout(() => killTree(child, "SIGKILL"), 1500);
      await Promise.race([gone, new Promise((r) => setTimeout(r, 3000))]);
      clearTimeout(timer);
      // workerd may outlive wrangler briefly; make sure the group is gone.
      killTree(child, "SIGKILL");
      removeState();
    },
  };
}

// ---------------------------------------------------------------------------
// Process wiring shared by both server entry points
// ---------------------------------------------------------------------------

/**
 * Load the runtime, definitions and parent watch from the host folder, join
 * the bridge, build the tool view. Returns { runtime, definitions, parentWatch, view }.
 */
export async function loadHost(variant, env = process.env) {
  const imp = (f) => import(pathToFileURL(path.join(HOST_DIR, f)).href);
  const [runtime, definitions, parentWatch] = await Promise.all([
    imp("tool-runtime.js"),
    imp("tool-definitions.js"),
    imp("parent-watch.js"),
  ]);
  await runtime.init();
  const view = buildToolView({ runtime, definitions, env });
  for (const name of unknownToolNames(view.all, env)) log(variant, `FAMILIAR_TOOLS names an unknown tool: ${name}`);
  log(variant, `${view.listed.length} of ${view.all.length} browser tools available`);
  return { runtime, definitions, parentWatch, view };
}

/**
 * Install the one idempotent cleanup routine: signals, stdin end, parent
 * death, process exit. `shutdownRuntime` is the runtime's shutdown().
 */
export function registerShutdownHooks({ variant, codeMode, shutdownRuntime, watchParent }) {
  let pending = null;
  const cleanup = () => {
    if (!pending) {
      pending = (async () => {
        try {
          await codeMode.close();
        } catch {}
        try {
          await shutdownRuntime();
        } catch {}
      })();
    }
    return pending;
  };
  let exiting = false;
  const cleanupAndExit = (why) => {
    if (exiting) return;
    exiting = true;
    log(variant, `shutting down (${why})`);
    cleanup().finally(() => process.exit(0));
  };
  process.on("SIGTERM", () => cleanupAndExit("SIGTERM"));
  process.on("SIGINT", () => cleanupAndExit("SIGINT"));
  process.on("SIGHUP", () => cleanupAndExit("SIGHUP"));
  process.stdin.on("end", () => cleanupAndExit("stdin closed"));
  process.stdin.on("close", () => cleanupAndExit("stdin closed"));
  process.on("exit", () => {
    // Last chance, synchronous only.
    try {
      codeMode.stopSync();
    } catch {}
    killAllSidecars("SIGKILL");
  });
  if (typeof watchParent === "function") {
    try {
      watchParent(() => cleanupAndExit("parent process gone"));
    } catch (e) {
      log(variant, `parent watch unavailable: ${e.message}`);
    }
  }
  return cleanup;
}

/** True when `metaUrl` is the script node was asked to run. */
export function isMain(metaUrl) {
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}
