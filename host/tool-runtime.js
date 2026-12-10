// The MCP-server side of the browser bridge.
//
// An MCP server process never listens on anything. It connects to the native
// host's per-user socket (host/endpoint.js) as a client, introduces itself with
// client_hello, and sends tool_request lines; the host routes each one to a
// browser and routes the answer back under the id this process chose. When the
// link drops (the browser quit, the host was replaced) this side reconnects on
// its own, quietly and forever, so a session started before the browser simply
// joins once a host appears.
//
// Used in process by host/mcp-server.js and by the code-mode servers.

import "./legacy-env.js";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getPipePath, connectBridge, newNonce, proofMatches, ownerProofRequired, BRIDGE_LOST_ERROR } from "./endpoint.js";
import { noteActivity } from "./parent-watch.js";
import { loadModules } from "./familiar/load.js";

const PIPE_PATH = getPipePath();
const REQUEST_TIMEOUT_MS = 60000;
// How long a call made while the link is down waits for it to come back.
const RECONNECT_WINDOW_MS = 5000;
const LINK_POLL_MS = 100;
const RECONNECT_DELAY_MS = 500;

const BRIDGE_UNREACHABLE_TEXT =
  "Familiar is not connected to any browser. Start a Chromium browser that has the Familiar extension installed and switched on. " +
  "The usual fix is to open the user's own browser profile that has Familiar (or reopen a window in it): ask the user to do that, and do not launch a separate browser yourself.";

let socket = null; // the current connection to the native host, or null
let linkUp = false; // true once that connection is established
let started = false;
let shuttingDown = false;
let retryHandle = null; // pending reconnect attempt
let lineBuffer = "";

// client-local request id -> { resolve, reject, expiry, sent }
const inFlight = new Map();
let callSerial = 0;
const recordingSubscribers = new Set();

// --- Session identity and host-side tool modules ---------------------------
//
// A stable id for this MCP server process. The native host hands out client
// ids from a counter that restarts whenever Chrome respawns it, so the
// extension cannot use those to recognise a session across a reconnect; this
// id survives. FAMILIAR_SESSION pins it (useful for a wrapper that restarts the
// server), FAMILIAR_SESSION_NAME is a label shown on the session's tab group.
const SESSION_ID = process.env.FAMILIAR_SESSION || crypto.randomUUID();
const SESSION_NAME = process.env.FAMILIAR_SESSION_NAME || null;

/**
 * Dangerous bypass mode, chosen per launch like a CLI flag: this session's
 * calls skip tab scoping, permission prompts and the safety gates (see the
 * README). Only the person starting the server can choose it.
 */
export function bypassRequested(argv = process.argv, env = process.env) {
  return argv.includes("--dangerously-bypass") || /^(1|true|yes)$/i.test(String(env.FAMILIAR_DANGEROUSLY_BYPASS || env.OCIC_DANGEROUSLY_BYPASS || ""));
}
const BYPASS = bypassRequested();

export function sessionInfo() {
  // ppid: the agent that started this server, which Familiar for Mac uses to
  // pair its own session with this one (clients_list).
  const info = { session: SESSION_ID, name: SESSION_NAME, pid: process.pid, ppid: process.ppid };
  if (BYPASS) info.bypass = true;
  return info;
}

// Tools answered in this process, and per-tool timeouts, contributed by the
// files in host/tools/ (see host/tools/README.md).
const localTools = {};
const toolTimeouts = {};
const afterCallHooks = []; // { name, fn }, in file order
for (const { name, module } of await loadModules("tools")) {
  try {
    Object.assign(localTools, module.localTools || {});
    if (typeof module.afterCall === "function") afterCallHooks.push({ name, fn: module.afterCall });
    // Several packages may set a limit for the same tool (permissions for a
    // prompt, another for a slow action): the longest one wins.
    for (const [tool, ms] of Object.entries(module.timeouts || {})) {
      const n = Number(ms);
      if (n > 0) toolTimeouts[tool] = Math.max(Number(toolTimeouts[tool]) || 0, n);
    }
  } catch (e) {
    process.stderr.write(`[familiar] tools/${name} could not be registered: ${e && e.message}\n`);
  }
}

const DOCTOR_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "doctor.js");

// What the last connection attempt found at the pipe: true (a host accepted),
// false (nothing listens), null (not tried yet).
let hostListening = null;
// Why the last attempt refused the endpoint (endpoint.js bridgeRefusal), if it did.
let refusalLogged = null;
let sessionRefusalLogged = null; // said once per reason, across reconnects

/** The "not connected" text, with what a person needs to find out why. */
export function noBridgeError() {
  const state = refusalLogged
    ? `refused: ${refusalLogged.replace(/^Not connecting: /, "")}`
    : hostListening === true
      ? "a native host is listening on it, but this server could not join it"
      : hostListening === false
        ? "no native host is listening on it: the browser is closed, the extension is off, or install.sh was not run for this browser"
        : "not reached yet";
  return `${BRIDGE_UNREACHABLE_TEXT} Bridge: ${PIPE_PATH} (${state}). For a full check run: node ${DOCTOR_PATH}`;
}

const CANCELLED_ERROR = "cancelled by the client";

/**
 * The tools an MCP server lists. FAMILIAR_TOOLS (comma-separated) keeps only the
 * named tools; FAMILIAR_HIDE_TOOLS leaves the named ones out. Neither set: all of
 * them, so no existing client changes. A small local model pays for every
 * listed schema on every request, and the full set is more than 30 tools.
 */
export function filterTools(tools, env = process.env) {
  const names = (v) =>
    String(v || "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  const only = names(env.FAMILIAR_TOOLS);
  const hide = new Set(names(env.FAMILIAR_HIDE_TOOLS));
  let out = tools;
  if (only.length) {
    const keep = new Set(only);
    out = out.filter((t) => keep.has(t.name));
  }
  return out.filter((t) => !hide.has(t.name));
}

// --- The link ----------------------------------------------------------------

function bridgeConnected() {
  return !!(socket && linkUp && !socket.destroyed);
}

function writeLine(obj) {
  socket.write(`${JSON.stringify(obj)}\n`);
}

function scheduleReconnect() {
  if (shuttingDown || retryHandle) return;
  retryHandle = setTimeout(() => {
    retryHandle = null;
    connect();
  }, RECONNECT_DELAY_MS);
}

function connect() {
  if (shuttingDown || socket) return;
  // connectBridge refuses a socket folder or file another account owns
  // (endpoint.js): such an endpoint would get every tool call.
  const sock = connectBridge(PIPE_PATH);
  socket = sock;
  let established = false;
  lineBuffer = "";
  // Where the owner must prove it is this account's host (Windows), the link
  // counts as up, and calls are sent, only once its client_ack proves it.
  const mustProve = ownerProofRequired();
  const nonce = newNonce();

  sock.on("connect", () => {
    established = true;
    hostListening = true;
    refusalLogged = null;
    if (!mustProve) linkUp = true;
    sock.write(`${JSON.stringify({ type: "client_hello", ...sessionInfo(), nonce })}\n`);
    process.stderr.write(`[bridge] attached to ${PIPE_PATH} (MCP client)\n`);
  });
  sock.familiarCheckAck = (msg) => {
    if (!mustProve || linkUp) return;
    let proven = false;
    try {
      proven = proofMatches(nonce, msg.proof);
    } catch {}
    if (proven) {
      linkUp = true;
      return;
    }
    process.stderr.write(`[bridge] ${PIPE_PATH}: the bridge owner could not prove it is this account's Familiar host; not using it\n`);
    sock.destroy();
  };

  sock.on("data", (chunk) => {
    lineBuffer += chunk.toString("utf-8");
    let nl;
    while ((nl = lineBuffer.indexOf("\n")) !== -1) {
      const line = lineBuffer.slice(0, nl).trim();
      lineBuffer = lineBuffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      onBridgeMessage(msg, sock);
    }
  });

  sock.on("error", (err) => {
    if (established) process.stderr.write(`Browser bridge connection error: ${err && err.message}\n`);
    else if (err && err.code === "EFAMILIARUNSAFE") {
      hostListening = false;
      // Said once per reason, not on every reconnect attempt.
      if (refusalLogged !== err.message) process.stderr.write(`[bridge] ${err.message}\n`);
      refusalLogged = err.message;
    } else if (err && (err.code === "ENOENT" || err.code === "ECONNREFUSED")) hostListening = false;
  });

  sock.on("close", () => {
    if (socket === sock) socket = null;
    const wasUp = established;
    linkUp = false;
    // A call already written may have run in the browser: never resend it.
    // Calls still waiting for the link keep waiting out their grace period.
    for (const [id, entry] of inFlight) {
      if (!entry.sent) continue;
      inFlight.delete(id);
      clearTimeout(entry.expiry);
      entry.reject(new Error(BRIDGE_LOST_ERROR));
    }
    if (wasUp && !shuttingDown) process.stderr.write(`Lost the browser bridge at ${PIPE_PATH}; reconnecting.\n`);
    scheduleReconnect();
  });
}

function onBridgeMessage(msg, sock) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "client_ack") {
    if (sock && typeof sock.familiarCheckAck === "function") sock.familiarCheckAck(msg);
    return;
  }
  if (msg.type === "client_refused") {
    // The host would not take this session id (another live client holds it,
    // or it is one of the browser's own); the connection closes and is tried
    // again, which succeeds once the other client is gone.
    if (sessionRefusalLogged !== msg.error) process.stderr.write(`[bridge] the native host refused this session: ${msg.error}\n`);
    sessionRefusalLogged = msg.error;
    return;
  }
  // Nothing an unproven owner says is taken (see connect).
  if (sock && ownerProofRequired() && !linkUp) return;
  if (msg.type === "recording_complete") {
    for (const cb of recordingSubscribers) {
      try {
        cb(msg);
      } catch {}
    }
    return;
  }
  if (msg.id === undefined || msg.id === null) return;
  const id = String(msg.id);
  const entry = inFlight.get(id);
  if (!entry) return;
  inFlight.delete(id);
  clearTimeout(entry.expiry);
  if (msg.type === "tool_error") entry.reject(new Error(msg.error || "The browser reported a failure without details."));
  else entry.resolve(msg.result);
}

/** Start connecting to the bridge. Idempotent; returns at once. */
export function init() {
  if (!started && !shuttingDown) {
    started = true;
    connect();
  }
  return Promise.resolve();
}

/** Subscribe to recording_complete events from the bridge. Returns an unsubscribe function. */
export function onRecordingNotice(cb) {
  if (typeof cb !== "function") return () => {};
  recordingSubscribers.add(cb);
  return () => recordingSubscribers.delete(cb);
}

/** Stop reconnecting, fail every pending call, drop the link. */
export function shutdown() {
  shuttingDown = true;
  linkUp = false;
  const link = socket;
  socket = null;
  if (link) {
    try {
      link.destroy();
    } catch {
      // already torn down
    }
  }
  if (retryHandle !== null) clearTimeout(retryHandle);
  retryHandle = null;
  const unanswered = [...inFlight.values()];
  inFlight.clear();
  for (const call of unanswered) {
    clearTimeout(call.expiry);
    call.reject(new Error("The MCP server is stopping, so this call was abandoned."));
  }
}

function sendToExtension(tool, args, signal = null) {
  init();
  return new Promise((outerResolve, outerReject) => {
    callSerial += 1;
    const id = `${callSerial}`;
    const ownTimeout = Object.prototype.hasOwnProperty.call(toolTimeouts, tool) ? Number(toolTimeouts[tool]) : 0;
    const timeoutMs = ownTimeout > 0 ? ownTimeout : REQUEST_TIMEOUT_MS;
    // The client gave up (MCP cancellation): stop waiting, and tell the
    // browser so a long call (browser_batch) can stop too.
    const onAbort = () => {
      const pending = inFlight.get(id);
      if (!pending) return;
      clearTimeout(pending.expiry);
      inFlight.delete(id);
      if (pending.sent && bridgeConnected()) {
        try {
          writeLine({ type: "tool_cancel", id });
        } catch {}
      }
      outerReject(new Error(CANCELLED_ERROR));
    };
    const unhook = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const resolve = (v) => {
      unhook();
      outerResolve(v);
    };
    const reject = (e) => {
      unhook();
      outerReject(e);
    };
    if (signal && signal.aborted) {
      outerReject(new Error(CANCELLED_ERROR));
      return;
    }

    const entry = { resolve, reject, expiry: null, sent: false };
    entry.expiry = setTimeout(() => {
      if (inFlight.get(id) !== entry) return;
      inFlight.delete(id);
      // Nobody is waiting for the answer any more: let the browser stop a
      // long call (browser_batch) instead of running on unseen.
      if (entry.sent && bridgeConnected()) {
        try {
          writeLine({ type: "tool_cancel", id });
        } catch {}
      }
      reject(new Error(`Tool request timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    inFlight.set(id, entry);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const send = () => {
      try {
        writeLine({ id, type: "tool_request", tool, args });
        entry.sent = true;
      } catch (e) {
        inFlight.delete(id);
        clearTimeout(entry.expiry);
        reject(new Error(noBridgeError()));
      }
    };

    if (bridgeConnected()) {
      send();
      return;
    }
    // The link is down (starting up, or the host is being replaced): give it a
    // few seconds to come back before failing the call.
    const since = Date.now();
    const poll = setInterval(() => {
      if (inFlight.get(id) !== entry) return clearInterval(poll);
      if (bridgeConnected()) {
        clearInterval(poll);
        return send();
      }
      if (Date.now() - since >= RECONNECT_WINDOW_MS) {
        clearInterval(poll);
        inFlight.delete(id);
        clearTimeout(entry.expiry);
        reject(new Error(noBridgeError()));
      }
    }, LINK_POLL_MS);
  });
}

// --- Results -----------------------------------------------------------------

/** A plain-text MCP tool result. */
const asText = (text) => ({ content: [{ type: "text", text }] });

/** What the browser (or a local tool) answered, as an MCP tool result: kept when it already is one, else shown as text. */
function asToolResult(value) {
  if (value !== null && typeof value === "object" && value.content) return value;
  return asText(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

const errorLine = (err) => `Error: ${(err && err.message) || err}`;

/** A failed call as an MCP tool result: the text, flagged with isError. */
const asError = (err) => ({ ...asText(errorLine(err)), isError: true });

/** Repair argument shapes models commonly get wrong (mutates and returns args). */
export function normalizeArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const { tabId } = args;
  if (typeof tabId === "string") args.tabId = Number(tabId);
  for (const key of ["coordinate", "start_coordinate", "region"]) {
    if (typeof args[key] === "string") {
      try {
        args[key] = JSON.parse(args[key]);
      } catch {}
    }
  }
  return args;
}

/**
 * Repair top-level boolean and number arguments
 * that a small model sent as strings ("true", "false", "25"), guided by the
 * tool's zod paramShape, before the MCP server validates them. Only a value
 * whose schema is plainly a boolean or a number (optional, nullable, default
 * or a preprocess around one) is touched, and only when the string reads
 * exactly as that type. Everything else is left for zod to accept or refuse.
 */
function baseZodType(t) {
  let cur = t;
  for (let i = 0; i < 8 && cur && cur._def; i++) {
    const tn = cur._def.typeName;
    if (tn === "ZodOptional" || tn === "ZodNullable" || tn === "ZodDefault" || tn === "ZodReadonly") cur = cur._def.innerType;
    else if (tn === "ZodEffects") cur = cur._def.schema;
    else return tn;
  }
  return null;
}

export function coerceBySchema(paramShape, args) {
  if (!paramShape || !args || typeof args !== "object" || Array.isArray(args)) return args;
  for (const [key, schema] of Object.entries(paramShape)) {
    const v = args[key];
    if (typeof v !== "string") continue;
    const kind = baseZodType(schema);
    const str = v.trim();
    if (kind === "ZodBoolean") {
      if (/^true$/i.test(str)) args[key] = true;
      else if (/^false$/i.test(str)) args[key] = false;
    } else if (kind === "ZodNumber") {
      if (/^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(str)) args[key] = Number(str);
    }
  }
  return args;
}

// What a host/tools/ localTools handler gets as its second argument.
const localToolContext = {
  get session() {
    return SESSION_ID;
  },
  textResult: asText,
  /** Run a tool in the browser. Resolves to a tool result, never throws. */
  async callExtension(name, toolArgs) {
    try {
      return asToolResult(await sendToExtension(name, normalizeArgs(toolArgs ?? {}), this && this.signal));
    } catch (err) {
      return asError(err);
    }
  }
};

/**
 * Run one tool and return an MCP result. Never throws: every failure becomes
 * a text result starting with "Error: ".
 */
export async function callTool(toolName, args, { signal = null } = {}) {
  let coerced = args ?? {};
  let result;
  try {
    noteActivity();
    coerced = normalizeArgs(args ?? {});
    const local = Object.prototype.hasOwnProperty.call(localTools, toolName) ? localTools[toolName] : null;
    if (typeof local === "function") {
      result = asToolResult(await local(coerced, { ...localToolContext, signal }));
    } else {
      result = asToolResult(await sendToExtension(toolName, coerced, signal));
    }
  } catch (err) {
    result = asError(err);
  }
  return runAfterCall(toolName, coerced, result, signal);
}

/**
 * Let host/tools/ modules look at a finished call (afterCall export): one
 * may return a replacement result, anything else keeps the result. A hook
 * that throws is skipped; the call's own result is never lost to it.
 */
async function runAfterCall(toolName, args, result, signal) {
  let out = result;
  for (const hook of afterCallHooks) {
    try {
      const next = await hook.fn(toolName, args, out, { ...localToolContext, signal });
      if (next && typeof next === "object" && Array.isArray(next.content)) out = next;
    } catch (e) {
      process.stderr.write(`[familiar] tools/${hook.name} afterCall failed: ${e && e.message}\n`);
    }
  }
  return out;
}
