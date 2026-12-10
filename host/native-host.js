#!/usr/bin/env node

// Native messaging host for the Familiar extension.
//
// The browser starts one of these per extension connection and talks to it on
// stdin/stdout (each message: a 4-byte little-endian length, then UTF-8 JSON).
// The host owns the browser bridge: a per-user local socket (host/endpoint.js)
// where MCP servers, the doctor and other browsers' hosts connect, one JSON
// object per line. It routes each client's tool calls to a browser and the
// answers back to the client that asked, and it writes the files the extension
// cannot write itself (recordings, audits, screenshots, upload staging).
//
// When the bridge is already owned by another browser's host, this host joins
// it as a peer: it relays the owner's requests to its own extension. If the
// owner goes away, a peer claims the bridge in its place.

import "./legacy-env.js";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import {
  getPipePath,
  socketDir,
  prepareSocketDir,
  restrictSocket,
  removeLeftoverSocket,
  connectBridge,
  configDir,
  ensurePrivateDir,
  newNonce,
  ownerProof,
  proofMatches,
  ownerProofRequired,
  legacyMigration,
  BRIDGE_LOST_ERROR
} from "./endpoint.js";
import { loadModules } from "./familiar/load.js";

// Everything this host writes (recordings, narration audio, audits, kept
// screenshots, staged uploads, logs) is for this account only: files 0600,
// folders 0700, whatever umask the browser started it with.
process.umask(0o077);

const PIPE_PATH = getPipePath();
const CONFIG_DIR = configDir();
// The config folder and the folders the host writes into, made private (and
// tightened when an older build left them readable by other accounts).
const PRIVATE_DIRS = ["recordings", "audits", "screenshots", "tmp", "gifs"];
ensurePrivateDir(CONFIG_DIR);
for (const sub of PRIVATE_DIRS) {
  if (fs.existsSync(path.join(CONFIG_DIR, sub))) ensurePrivateDir(path.join(CONFIG_DIR, sub));
}
const STARTED_AT = Date.now();

// --- Timing -------------------------------------------------------------------

// A new connection must say what it is (its first line) within this window.
const HELLO_WINDOW_MS = 500;
// How long to wait before trying the pipe again when someone else has it.
// Early on the holder is often a host that is about to exit, so retries come
// often; once this host has been waiting a while they slow right down, so two
// browsers left open do not keep poking each other's socket.
const CLAIM_RETRY = { early: 1.5e3, late: 15e3, earlyPhase: 40e3 };
let claimPhaseStart = STARTED_AT;

function claimRetryDelay() {
  const waited = Date.now() - claimPhaseStart;
  return waited < CLAIM_RETRY.earlyPhase ? CLAIM_RETRY.early : CLAIM_RETRY.late;
}
// A peer host waits this long for the owner's peer_ack. An older host owns the
// pipe if none comes (it closes a socket whose first line it does not know).
const PEER_ACK_MS = 2000;
// Watchdog for an extension that stopped talking without closing stdin.
const WATCHDOG_EVERY_MS = (() => {
  const fromEnv = Number(process.env.FAMILIAR_WATCHDOG_EVERY_MS);
  return fromEnv > 0 ? fromEnv : 15000;
})();
const MAX_QUIET_MS = (() => {
  const fromEnv = Number(process.env.FAMILIAR_SILENCE_LIMIT_MS);
  return fromEnv > 0 ? fromEnv : 60e3;
})();
const EXIT_LOG_KEEP_LINES = 200;
const TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const TEMP_PRUNE_SCAN = 200;

// --- Native messaging (this process <-> its own extension) -------------------

// Every frame is a 32-bit little-endian byte count, then that many bytes of
// UTF-8 JSON. FrameReader keeps a partial frame between chunks and hands each
// complete one to `deliver`, in order; a frame whose JSON does not parse is
// dropped without stopping the ones behind it.
class FrameReader {
  constructor(deliver) {
    this.deliver = deliver;
    this.held = Buffer.alloc(0);
  }

  push(chunk) {
    let data = this.held.length === 0 ? chunk : Buffer.concat([this.held, chunk]);
    const ready = [];
    while (data.length >= 4) {
      const end = 4 + data.readUInt32LE(0);
      if (data.length < end) break;
      const text = data.toString("utf8", 4, end);
      data = data.subarray(end);
      try {
        ready.push(JSON.parse(text));
      } catch {
        // not JSON: ignore this frame only
      }
    }
    this.held = data;
    for (const value of ready) this.deliver(value);
  }
}

/** One frame for the extension: length prefix, then the JSON body. */
function encodeFrame(value) {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  const frame = Buffer.allocUnsafe(4 + body.length);
  frame.writeUInt32LE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

function postToExtension(value) {
  try {
    process.stdout.write(encodeFrame(value));
  } catch {
    // stdout already closed: the stdin handlers below end the process
  }
}
// The browser closing our stdout must not crash the host before stdin ends.
process.stdout.on("error", () => {});

// --- Exit log -------------------------------------------------------------------
//
// The browser throws away a native host's stderr, so the reason a host left is
// written to a small file under the config folder (host/doctor.js shows it).
const EXIT_LOG = path.join(CONFIG_DIR, "host-exits.log");

// The one-time copy of the pre-rename config folder (endpoint.js), said once.
if (legacyMigration) {
  const what = legacyMigration.error
    ? `could not copy ${legacyMigration.from} to ${legacyMigration.to}: ${legacyMigration.error}`
    : `copied the old config folder ${legacyMigration.from} to ${legacyMigration.to} (one time; the old folder was left as it was)`;
  process.stderr.write(`[familiar] ${what}\n`);
  queueMicrotask(() => appendExitLog(`note: ${what}`));
}

function appendExitLog(reason) {
  let previous = "";
  try {
    previous = fs.readFileSync(EXIT_LOG, "utf-8");
  } catch {
    // first exit on this machine
  }
  const entry = [new Date().toISOString(), `pid=${process.pid}`, reason].join(" ");
  const kept = previous.split("\n").filter((l) => l.length > 0).concat(entry).slice(-EXIT_LOG_KEEP_LINES);
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(EXIT_LOG, `${kept.join("\n")}\n`, { mode: 0o600 });
  } catch {
    // nowhere else to report it
  }
}

// --- Clients ----------------------------------------------------------------------

const clients = new Map(); // clientId -> socket
// Calls on their way to a browser, by wire id (see wireId):
// { clientId, originalId, browser: key of the browser it went to }
const pendingCalls = new Map();
let clientSerial = 0;

/** Send one JSON line on a pipe socket; false when it is closed or the write throws. */
function writeLine(socket, value) {
  if (!socket || socket.destroyed) return false;
  try {
    socket.write(`${JSON.stringify(value)}\n`);
    return true;
  } catch {
    return false;
  }
}

// --- Native-host modules -------------------------------------------------
//
// What each attached MCP client said about itself in client_hello: a session id
// that survives this host being respawned, an optional label, and its pid.
const clientInfo = new Map(); // clientId -> { session, name, pid, ppid, client, bypass, connectedAt }

// Contributed by the files in host/native/ (see host/native/README.md).
const nativeHandlers = {}; // extension message type -> (msg, ctx)
const hostTools = {}; // tool name -> async (args, ctx) => result, answered here

// --- Several browsers on one bridge -----------------------------------------
//
// The first browser's host owns the pipe. A host started by a second browser
// joins that owner as a PEER: it connects to the pipe, says
// browser_peer, and from then on relays tool requests from the owner to its
// own extension and the replies back. The owner routes each client's requests
// to the browser that client selected (select_browser / switch_browser), else
// to the default browser, else to its own. If the owner's browser quits, a
// peer claims the pipe and the bridge carries on (clients reconnect on their
// own).
//
// mode: "claiming" until listen() or a peer join succeeds.
let mode = "claiming";
// Who our own extension says it is (its last browser_hello).
let localIdentity = null;

// Owner only. key -> { key, local, socket, identity }. "local" is the owner's
// own extension (stdin/stdout); peers are "peer-<n>".
const browsers = new Map();
browsers.set("local", { key: "local", local: true, socket: null, identity: null });
let peerCounter = 0;
const selection = new Map(); // clientId -> deviceId chosen with select_browser
let defaultDeviceId = null; // last select_browser, persisted in state.json
const acceptWaiters = new Map(); // connect requestId -> resolve(deviceId)

const STATE_FILE = path.join(CONFIG_DIR, "state.json");

function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8"));
    return s && typeof s === "object" ? s : {};
  } catch {
    return {};
  }
}

function writeState(patch) {
  try {
    const next = { ...readState(), ...patch };
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  } catch (e) {
    process.stderr.write(`could not write ${STATE_FILE}: ${e && e.message}\n`);
  }
}

// Only the fields a browser_hello is allowed to carry, as short strings.
function cleanIdentity(msg) {
  const str = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max) : null);
  return {
    deviceId: str(msg && msg.deviceId, 80),
    displayName: str(msg && msg.displayName, 80),
    browser: str(msg && msg.browser, 40),
    platform: str(msg && msg.platform, 40),
    extensionVersion: str(msg && msg.extensionVersion, 40),
    // The extension build the browser runs (familiar/build-id.js), and when
    // this host heard the hello: doctor --reload tells a reloaded browser by it.
    build: str(msg && msg.build, 40),
    helloAt: Date.now()
  };
}

function deviceIdOf(b) {
  return (b.identity && b.identity.deviceId) || (b.local ? "local" : b.key);
}

function keyForDevice(deviceId) {
  if (!deviceId) return null;
  for (const b of browsers.values()) if (deviceIdOf(b) === deviceId) return b.key;
  return null;
}

/** The browser a client's tool requests go to. Never refuses: falls back to our own. */
function routeFor(clientId) {
  const chosen = keyForDevice(selection.get(String(clientId)));
  if (chosen) return chosen;
  const dflt = keyForDevice(defaultDeviceId);
  if (dflt) return dflt;
  return "local";
}

function sendToBrowser(key, obj) {
  const b = browsers.get(key);
  if (!b) return false;
  if (b.local) {
    postToExtension(obj);
    return true;
  }
  return writeLine(b.socket, obj);
}

function sendToAllBrowsers(obj) {
  for (const key of browsers.keys()) sendToBrowser(key, obj);
}

/**
 * The name each attached browser goes by, made unique: two Chrome profiles on
 * one computer both call themselves "Chrome" until someone renames one (the
 * Browser name field on Familiar's Sessions settings page). Browsers that
 * share a name are told apart as "Chrome", "Chrome (profile 2)", ..., ordered
 * by device id so a browser keeps its label across reconnects.
 * Returns a Map from browser key to name.
 */
function browserNames() {
  const base = new Map();
  for (const b of browsers.values()) {
    const id = b.identity || {};
    base.set(b.key, String(id.displayName || id.browser || (b.local ? "This browser" : "Browser")));
  }
  const byName = new Map();
  for (const b of browsers.values()) {
    const n = base.get(b.key).toLowerCase();
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n).push(b);
  }
  const out = new Map(base);
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => String(deviceIdOf(a)).localeCompare(String(deviceIdOf(b))));
    group.forEach((b, i) => {
      if (i > 0) out.set(b.key, `${base.get(b.key)} (profile ${i + 1})`);
    });
  }
  return out;
}

function browserList(clientId) {
  const inUse = routeFor(clientId);
  const names = browserNames();
  return Array.from(browsers.values()).map((b) => {
    const id = b.identity || {};
    return {
      deviceId: deviceIdOf(b),
      name: names.get(b.key),
      browser: id.browser || "unknown",
      platform: id.platform || "unknown",
      isLocal: true,
      onThisComputer: true,
      inUse: b.key === inUse,
      extensionVersion: id.extensionVersion || "unknown",
      build: id.build || "unknown",
      connectedAt: id.helloAt || null,
      ownsBridge: b.local
    };
  });
}

function selectBrowser(clientId, deviceId) {
  if (!keyForDevice(deviceId)) return false;
  if (clientId !== undefined && clientId !== null) selection.set(String(clientId), deviceId);
  defaultDeviceId = deviceId;
  writeState({ defaultDeviceId: deviceId });
  return true;
}

function onConnectAccept(msg, fromKey) {
  // A browser may only accept for itself.
  const b = browsers.get(fromKey);
  if (!b || !msg || typeof msg.requestId !== "string") return;
  const resolve = acceptWaiters.get(msg.requestId);
  if (!resolve) return;
  acceptWaiters.delete(msg.requestId);
  resolve(deviceIdOf(b));
}

function waitForAccept(requestId, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      acceptWaiters.delete(requestId);
      resolve(null);
    }, ms);
    acceptWaiters.set(requestId, (deviceId) => {
      clearTimeout(timer);
      resolve(deviceId);
    });
  });
}

const hostContext = {
  writeNativeMessage: postToExtension,
  clients,
  clientInfo,
  configDir: CONFIG_DIR,
  /** Answer a askHost() from the extension: reply(msg, { ok, result | error }). */
  reply(msg, payload) {
    postToExtension({ id: msg && msg.id, type: `${(msg && msg.type) || "native"}_result`, ...payload });
  },
  sendToClient(clientId, obj) {
    return writeLine(clients.get(String(clientId)), obj);
  },
  broadcast(obj) {
    for (const id of clients.keys()) hostContext.sendToClient(id, obj);
  },
  // The browsers attached to this bridge (owner only; see host/native/sessions.js).
  bridge: {
    list: (clientId) => browserList(clientId),
    select: (clientId, deviceId) => selectBrowser(clientId, deviceId),
    routeFor: (clientId) => {
      const b = browsers.get(routeFor(clientId));
      return b ? deviceIdOf(b) : null;
    },
    get defaultDeviceId() {
      return defaultDeviceId;
    },
    sendAll: (obj) => sendToAllBrowsers(obj),
    /** Send to every browser, each message made for it from its list entry (name included). */
    sendEach: (make) => {
      const names = browserNames();
      for (const b of browsers.values()) sendToBrowser(b.key, make({ deviceId: deviceIdOf(b), name: names.get(b.key) }));
    },
    waitForAccept: (requestId, ms) => waitForAccept(requestId, ms),
    get mode() {
      return mode;
    }
  }
};

function answerHostTool(socket, clientId, msg) {
  const ctx = { ...hostContext, clientId, client: clientInfo.get(clientId) || null };
  const send = (obj) => writeLine(socket, { id: msg.id, ...obj });
  Promise.resolve()
    .then(() => hostTools[msg.tool](msg.args || {}, ctx))
    .then((result) => send({ type: "tool_response", result }))
    .catch((e) => send({ type: "tool_error", error: String((e && e.message) || e) }));
}

// --- Line framing on the pipe ------------------------------------------------------

/**
 * Feed `socket` (after any bytes already read, `head`) through a UTF-8
 * decoder and call `onMessage` with each newline-terminated JSON object.
 * Blank lines, lines that do not parse and non-objects are dropped.
 */
function readLines(socket, head, onMessage) {
  const decoder = new StringDecoder("utf8");
  let partial = "";
  const absorb = (bytes) => {
    const pieces = (partial + decoder.write(bytes)).split("\n");
    partial = pieces.pop();
    for (const piece of pieces) {
      const msg = parseLine(piece.trim());
      if (msg) onMessage(msg);
    }
  };
  if (head && head.length) absorb(head);
  socket.on("data", absorb);
}

/** The id a client's request carries on the way to a browser. */
const wireId = (clientId, id) => `h${clientId}_${id}`;

function parseLine(line) {
  if (!line) return null;
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  return value !== null && typeof value === "object" ? value : null;
}

// --- Accepting connections -----------------------------------------------------------

// What a connection's first line may announce, and who takes it from there.
const OPENERS = {
  client_hello: (socket, rest, hello) => admitClient(socket, rest, hello),
  browser_peer: (socket, rest, hello) => attachPeer(socket, rest, hello)
};
const MAX_OPENER_BYTES = 64 * 1024;

function onConnection(socket) {
  // A peer that dies mid-handshake raises an error on its socket; without a
  // listener that error would be thrown and take the whole host down.
  socket.on("error", () => socket.destroy());
  let seen = Buffer.alloc(0);
  let settled = false;
  const settle = () => {
    settled = true;
    clearTimeout(deadline);
    socket.off("data", sniff);
  };
  const deadline = setTimeout(() => {
    if (settled) return;
    settle();
    socket.destroy();
  }, HELLO_WINDOW_MS);
  function sniff(chunk) {
    if (settled) return;
    seen = Buffer.concat([seen, chunk]);
    const lineEnd = seen.indexOf(0x0a);
    if (lineEnd < 0) {
      if (seen.length <= MAX_OPENER_BYTES) return;
      settle();
      socket.destroy();
      return;
    }
    settle();
    const opener = parseLine(seen.toString("utf8", 0, lineEnd).trim());
    const take = opener && Object.hasOwn(OPENERS, opener.type) ? OPENERS[opener.type] : null;
    if (take) take(socket, seen.subarray(lineEnd + 1), opener);
    else socket.destroy();
  }
  socket.on("data", sniff);
}

// The owner's proof for an opener that carried a nonce (see endpoint.js).
function proofFor(opener) {
  if (!opener || typeof opener.nonce !== "string") return {};
  try {
    const proof = ownerProof(opener.nonce);
    return proof ? { proof } : {};
  } catch (e) {
    process.stderr.write(`[bridge] no owner proof: ${e && e.message}\n`);
    return {};
  }
}

// Session ids the browser itself hands out: the side panel ("panel:<window>"),
// scheduled and manual shortcut runs, and the ids this host gives a client
// that names none. A bridge client never gets one, so it cannot pick up that
// session's tab group, site grants or approved plans.
const RESERVED_SESSION = /^(?:panel|schedule|shortcuts):|^client-\d+$/i;

const MAC_CLIENT = "familiar-mac";

/**
 * Why a client_hello's session id is refused, or null. held: session id ->
 * { mac, other } counts of the live clients holding it. Familiar for Mac
 * joins the session of the agent it serves (clients_list pairs them), so a
 * session may have one ordinary client and one Familiar for Mac client.
 */
function sessionRefusal(hello, held) {
  const session = hello && hello.session;
  if (typeof session !== "string" || !session) return null;
  if (RESERVED_SESSION.test(session)) return `session id "${session.slice(0, 80)}" is reserved for the browser's own sessions`;
  const h = held.get(session);
  if (!h) return null;
  const mac = hello.client === MAC_CLIENT;
  if (mac ? h.mac > 0 : h.other > 0) return `session id "${session.slice(0, 80)}" is already held by a connected client`;
  return null;
}

function heldSessions() {
  const out = new Map();
  for (const [id, info] of clientInfo) {
    if (!clients.has(id) || !info || !info.session) continue;
    const h = out.get(info.session) || { mac: 0, other: 0 };
    if (info.client === MAC_CLIENT) h.mac += 1;
    else h.other += 1;
    out.set(info.session, h);
  }
  return out;
}

function admitClient(socket, initialBuffer, hello = {}) {
  // Another live client's session, or one of the browser's own: refused, so
  // no process can take over a session's tabs and grants by naming it. A
  // client restarted with a pinned FAMILIAR_SESSION gets in on its next try,
  // once the old connection has closed.
  const refused = sessionRefusal(hello, heldSessions());
  if (refused) {
    process.stderr.write(`[bridge] refused a client: ${refused}\n`);
    writeLine(socket, { type: "client_refused", error: refused });
    socket.end();
    return;
  }
  clientSerial += 1;
  const clientId = `${clientSerial}`;
  clients.set(clientId, socket);
  const info = {
    session: typeof hello.session === "string" && hello.session ? hello.session : `client-${clientId}`,
    name: typeof hello.name === "string" && hello.name ? hello.name : null,
    pid: Number(hello.pid) || null,
    // The process that started that MCP server (the agent), so Familiar for
    // Mac can find the browser session that serves the same agent
    // (clients_list, host/native/clients.js).
    ppid: Number(hello.ppid) || null,
    // What kind of client this is, when it says: "familiar-mac" for
    // Familiar for Mac's own bridge connection. Stamped on its requests below.
    client: typeof hello.client === "string" && /^[a-z0-9-]{1,40}$/.test(hello.client) ? hello.client : null,
    // Dangerous bypass mode, from the MCP server's launch flag. Stamped on
    // every request of this client below, never taken from a single request.
    bypass: hello.bypass === true,
    connectedAt: Date.now()
  };
  clientInfo.set(clientId, info);
  // Let every browser know who is attached; the sessions module uses this to give
  // each session its own tab group. An extension that does not know the
  // message type ignores it.
  sendToAllBrowsers({ type: "client_joined", clientId, session: info.session, sessionName: info.name, ...(info.bypass ? { bypass: true } : {}) });
  process.stderr.write(`[bridge] +client ${clientId}, now ${clients.size} attached\n`);
  writeLine(socket, { type: "client_ack", clientId, ...proofFor(hello) });

  const isHostTool = (name) => Object.hasOwn(hostTools, name) && typeof hostTools[name] === "function";

  // A request goes to the browser this client is routed to, under an id that
  // says which client asked, unless a host/native/ module answers it right here.
  function forward(msg) {
    if (isHostTool(msg.tool)) {
      answerHostTool(socket, clientId, msg);
      return;
    }
    const target = routeFor(clientId);
    // A session stays in the browser its first call went to. Without this, a
    // client that never called select_browser followed the default, which any
    // other client's select_browser moves: its calls jumped to another
    // browser mid-task, where its tab ids mean nothing.
    if (!selection.has(clientId) && browsers.has(target)) selection.set(clientId, deviceIdOf(browsers.get(target)));
    const id = wireId(clientId, msg.id);
    pendingCalls.set(id, { clientId, originalId: msg.id, browser: target });
    const { bypass: _ignored, client: _alsoIgnored, ...rest } = msg;
    sendToBrowser(target, {
      ...rest,
      id,
      session: info.session,
      sessionName: info.name,
      ...(info.bypass ? { bypass: true } : {}),
      ...(info.client ? { client: info.client } : {})
    });
  }

  // The client stopped waiting for a call: pass that on to the browser that
  // has it, if it is still open.
  function withdraw(msg) {
    const id = wireId(clientId, msg.id);
    const open = pendingCalls.get(id);
    if (!open) return;
    pendingCalls.delete(id);
    sendToBrowser(open.browser, { type: "tool_cancel", id });
  }

  // An operator's request (node host/doctor.js --reload) to reload the
  // extension this client is routed to. It is not a tool: agents cannot call
  // it through MCP, browser_batch or a shortcut. The extension's reload_ack
  // comes back like a tool reply.
  function forwardReload(msg) {
    // doctor --reload names each browser (deviceId); without one, the browser
    // this client is routed to.
    const named = typeof msg.deviceId === "string" && msg.deviceId ? keyForDevice(msg.deviceId) : null;
    if (msg.deviceId && !named) {
      writeLine(socket, { id: msg.id, type: "tool_error", error: `no browser ${String(msg.deviceId).slice(0, 80)} is connected` });
      return;
    }
    const target = named || routeFor(clientId);
    const id = wireId(clientId, msg.id);
    pendingCalls.set(id, { clientId, originalId: msg.id, browser: target });
    sendToBrowser(target, { type: "reload_extension", id, session: info.session });
  }

  // The operator's tidy request (node host/doctor.js --tidy): same path as reload.
  function forwardTidy(msg) {
    const target = routeFor(clientId);
    const id = wireId(clientId, msg.id);
    pendingCalls.set(id, { clientId, originalId: msg.id, browser: target });
    sendToBrowser(target, { type: "tidy_groups", id, session: info.session });
  }

  readLines(socket, initialBuffer, (msg) => {
    const hasId = msg.id !== undefined && msg.id !== null;
    if (msg.type === "tool_request" && hasId) forward(msg);
    else if (msg.type === "reload_request" && hasId) forwardReload(msg);
    else if (msg.type === "tidy_request" && hasId) forwardTidy(msg);
    else if (msg.type === "tool_cancel" && msg.id !== undefined) withdraw(msg);
  });
  socket.on("close", () => {
    if (clients.get(clientId) !== socket) return;
    clients.delete(clientId);
    clientInfo.delete(clientId);
    selection.delete(clientId);
    // Calls still running for this client have nobody to answer to: stop
    // them first, then say the client is gone.
    const orphaned = [...pendingCalls].filter(([, open]) => open.clientId === clientId);
    for (const [id, open] of orphaned) {
      pendingCalls.delete(id);
      sendToBrowser(open.browser, { type: "tool_cancel", id });
    }
    sendToAllBrowsers({ type: "client_gone", clientId, session: info.session });
    process.stderr.write(`[bridge] -client ${clientId}, now ${clients.size} attached\n`);
  });
}

/** Route a reply from a browser to the client waiting for it. A browser can only answer requests that were sent to it. */
function deliverReply(msg, fromKey = "local") {
  if (msg.id == null) return;
  const key = String(msg.id);
  const waiting = pendingCalls.get(key);
  // Replies from a browser the request was not sent to are dropped.
  if (waiting === undefined || waiting.browser !== fromKey) return;
  pendingCalls.delete(key);
  hostContext.sendToClient(waiting.clientId, Object.assign({}, msg, { id: waiting.originalId }));
}

// --- Owner side of a peer host ---------------------------------------------

function attachPeer(socket, initialBuffer, hello) {
  const key = `peer-${++peerCounter}`;
  const b = { key, local: false, socket, identity: cleanIdentity(hello) };
  if (!b.identity.deviceId) b.identity = null;
  browsers.set(key, b);
  writeLine(socket, { type: "peer_ack", key, ...proofFor(hello) });
  // The peer's extension learns about the clients already attached.
  for (const [clientId, info] of clientInfo) {
    sendToBrowser(key, { type: "client_joined", clientId, session: info.session, sessionName: info.name, ...(info.bypass ? { bypass: true } : {}) });
  }
  process.stderr.write(`Browser peer ${key} attached (${browsers.size} browsers)\n`);

  readLines(socket, initialBuffer, (msg) => {
    switch (msg.type) {
      case "browser_hello": {
        const told = cleanIdentity(msg);
        if (told.deviceId) b.identity = told;
        return;
      }
      case "connect_accept":
        onConnectAccept(msg, key);
        return;
      case "recording_complete":
        hostContext.broadcast(msg);
        return;
      default:
        if (typeof msg.id === "string") deliverReply(msg, key);
    }
  });
  socket.on("close", () => {
    browsers.delete(key);
    // Requests this browser never answered: the action may have run.
    const stranded = [...pendingCalls].filter(([, open]) => open.browser === key);
    for (const [id, open] of stranded) {
      pendingCalls.delete(id);
      hostContext.sendToClient(open.clientId, { id: open.originalId, type: "tool_error", error: BRIDGE_LOST_ERROR });
    }
    process.stderr.write(`Browser peer ${key} detached (${browsers.size} browsers)\n`);
  });
}

// --- Peer side: this host joined another host's bridge ----------------------

let ownerSocket = null;
// Clients the owner told our extension about, so they can be closed out if
// the owner goes away (the next owner numbers its clients afresh).
const relayedClients = new Map(); // clientId -> session
// Tool requests the owner sent to our extension that it has not answered yet.
const relayedRequests = new Set(); // namespaced request id

function joinAsPeer() {
  return new Promise((resolve) => {
    const sock = connectBridge(PIPE_PATH);
    const nonce = newNonce();
    let settled = false;
    const timer = setTimeout(() => finish(false), PEER_ACK_MS);
    function finish(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!ok) {
        try {
          sock.destroy();
        } catch {}
      }
      resolve(ok);
    }
    sock.on("error", (e) => {
      if (e && e.code === "EFAMILIARUNSAFE") process.stderr.write(`[bridge] ${e.message}\n`);
      finish(false);
    });
    sock.on("connect", () => {
      writeLine(sock, { type: "browser_peer", ...(localIdentity || {}), nonce });
    });
    readLines(sock, null, (msg) => {
      if (settled) {
        // Only an owner this host joined is relayed: lines that arrive in the
        // same chunk as a refused (or late) peer_ack are dropped.
        if (ownerSocket === sock) fromOwner(msg);
        return;
      }
      // Until the owner acknowledges us, nothing else it says matters.
      if (msg.type !== "peer_ack") return;
      // Where the owner must prove it is this account's host (Windows), an
      // owner that cannot is not joined: it could be another account's.
      if (ownerProofRequired() && !proofOk(nonce, msg.proof)) {
        process.stderr.write(`[bridge] refused to join ${PIPE_PATH}: its owner could not prove it is this account's Familiar host\n`);
        finish(false);
        return;
      }
      mode = "peer";
      ownerSocket = sock;
      finish(true);
      // If our extension introduced itself after browser_peer was sent, the
      // owner has not heard it yet.
      if (localIdentity) relayToOwner({ type: "browser_hello", ...localIdentity });
      process.stderr.write(`Native host joined the bridge at ${PIPE_PATH} as a peer\n`);
    });
    sock.on("close", () => {
      if (!settled) return finish(false);
      if (ownerSocket === sock) ownerLost();
    });
  });
}

function proofOk(nonce, proof) {
  try {
    return proofMatches(nonce, proof);
  } catch {
    return false;
  }
}

function fromOwner(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "client_joined" && msg.clientId) relayedClients.set(String(msg.clientId), msg.session);
  if (msg.type === "client_gone" && msg.clientId) relayedClients.delete(String(msg.clientId));
  if (msg.type === "tool_request" && typeof msg.id === "string") relayedRequests.add(msg.id);
  if (msg.type === "tool_cancel" && typeof msg.id === "string") relayedRequests.delete(msg.id);
  postToExtension(msg);
}

function relayToOwner(msg) {
  writeLine(ownerSocket, msg);
}

// The owning browser quit (or its host died). Close out the clients our
// extension knew through it, then try to become the owner ourselves: the
// bridge survives, and clients reconnect to whoever holds the pipe next.
function ownerLost() {
  ownerSocket = null;
  mode = "claiming";
  claimPhaseStart = Date.now();
  // As when a client's socket closes on the owner: first stop the calls that
  // nobody can be answered for any more, then say the clients are gone.
  for (const id of relayedRequests) postToExtension({ type: "tool_cancel", id });
  relayedRequests.clear();
  for (const [clientId, session] of relayedClients) postToExtension({ type: "client_gone", clientId, session });
  relayedClients.clear();
  process.stderr.write(`The bridge owner went away; claiming ${PIPE_PATH}\n`);
  // Every peer sees the owner go at the same moment. A little spread makes it
  // rare for two of them to clear the dead socket file at once.
  setTimeout(tryToOwnBridge, Math.floor(Math.random() * 250));
}

// --- Owning the pipe ----------------------------------------------------------------

const pipeServer = net.createServer(onConnection);
// Errors outside a listen attempt (rare) are logged, never thrown.
pipeServer.on("error", (e) => {
  if (mode === "owner") process.stderr.write(`Bridge server error: ${e && e.message}\n`);
});

// --- Is the socket path still ours? ----------------------------------------
//
// A unix socket file can be taken from under a listening host: two hosts that
// claim at the same moment (two peers when the owner quits) can each find the
// old file dead, and the slower one then unlinks the file the faster one just
// bound and binds its own. The OS's temp cleaner can remove the file as well.
// Either way this process would keep "owning" a bridge nobody can reach, and
// its browser would be cut off until it restarts. So the owner remembers what
// its socket file looked like and checks from time to time; when the file is
// gone or is another host's, it exits. Chrome starts a new host 250 ms later,
// which claims the path or joins the new owner as a peer.
let ownedPipe = null; // "dev:ino:ctime" of our socket file; null on Windows
function statPipe() {
  if (process.platform === "win32") return null; // pipes have no file to lose
  try {
    const st = fs.statSync(PIPE_PATH);
    return `${st.dev}:${st.ino}:${st.ctimeMs}`;
  } catch {
    return "gone";
  }
}
const stillOwnsPipe = () => ownedPipe === null || statPipe() === ownedPipe;

function becomeOwner() {
  mode = "owner";
  const local = browsers.get("local");
  local.identity = localIdentity;
  const saved = readState();
  defaultDeviceId = typeof saved.defaultDeviceId === "string" ? saved.defaultDeviceId : null;
}

/** One listen attempt; resolves null on success or the error. */
function tryListen() {
  return new Promise((resolve) => {
    const onError = (err) => {
      pipeServer.removeListener("listening", onListening);
      resolve(err || new Error("listen failed"));
    };
    const onListening = () => {
      pipeServer.removeListener("error", onError);
      resolve(null);
    };
    pipeServer.once("error", onError);
    pipeServer.once("listening", onListening);
    try {
      pipeServer.listen(PIPE_PATH);
    } catch (e) {
      pipeServer.removeListener("error", onError);
      pipeServer.removeListener("listening", onListening);
      resolve(e);
    }
  });
}

let claimTimer = null;
let claimBusy = false;

function scheduleClaim(ms) {
  if (claimTimer) return;
  claimTimer = setTimeout(() => {
    claimTimer = null;
    tryToOwnBridge();
  }, ms);
}

async function tryToOwnBridge() {
  if (mode !== "claiming" || claimBusy) return;
  claimBusy = true;
  try {
    // The default socket folder must be this account's own (endpoint.js):
    // a folder another account made first is neither served nor joined.
    if (path.resolve(path.dirname(PIPE_PATH)) === path.resolve(socketDir())) {
      try {
        prepareSocketDir();
      } catch (e) {
        process.stderr.write(`[bridge] ${e && e.message}\n`);
        scheduleClaim(CLAIM_RETRY.late);
        return;
      }
    }
    await removeLeftoverSocket(PIPE_PATH);
    if (mode !== "claiming") return;
    const err = await tryListen();
    if (!err) {
      restrictSocket(PIPE_PATH);
      ownedPipe = statPipe();
      becomeOwner();
      process.stderr.write(`[bridge] listening on ${PIPE_PATH} (native host)\n`);
      return;
    }
    const heldByAnother = err.code === "EADDRINUSE";
    if (!heldByAnother) {
      process.stderr.write(`Bridge listen failed: ${err.message}\n`);
      scheduleClaim(CLAIM_RETRY.early);
      return;
    }
    // The pipe is taken, normally by another browser's host: become its peer.
    // An older host that refuses peers leaves us polling until it goes away.
    if (!(await joinAsPeer())) scheduleClaim(claimRetryDelay());
  } finally {
    claimBusy = false;
  }
}

// --- Files the host writes for its own extension ------------------------------------

// Integration hardening: ids and names from the extension become exactly one
// path segment under CONFIG_DIR. Anything that could climb out (a separator,
// "." or "..", a NUL) is replaced; normal ids ("rec_ab12cd34", UUIDs,
// "000123.jpg") pass unchanged.
function oneSegment(value, fallback) {
  const s = String(value ?? "").replace(/[\/\\\0]/g, "_");
  if (!s || s === "." || s === "..") return fallback;
  return s.slice(0, 200);
}

/** Remove a "data:<mime>;base64," prefix if there is one. */
function stripDataUrl(value) {
  const s = typeof value === "string" ? value : "";
  const comma = s.indexOf(",");
  if (s.startsWith("data:") && comma !== -1 && /;base64$/i.test(s.slice(0, comma))) return s.slice(comma + 1);
  return s;
}

function looksLikeBase64(s) {
  return typeof s === "string" && s.length > 0 && /^[A-Za-z0-9+/\s]+={0,2}\s*$/.test(s);
}

function recordingDir(msg) {
  return path.join(CONFIG_DIR, "recordings", oneSegment(msg && msg.recording_id, "unknown"));
}

const errorText = (e) => String((e && e.message) || e);

/** `dir/<base>`, or `dir/<base with -1, -2 ... before the suffix>` if taken. */
function freeName(dir, stem, tail, joiner) {
  let candidate = path.join(dir, stem + tail);
  let n = 0;
  while (fs.existsSync(candidate)) {
    n += 1;
    candidate = path.join(dir, `${stem}${joiner}${n}${tail}`);
  }
  return candidate;
}

// save_recording: the trace, and the schema notes when the recorder sent them.
function writeRecordingTrace(msg) {
  const id = msg.recording_id;
  let folder;
  try {
    folder = recordingDir(msg);
    const outputs = [["trace.json", JSON.stringify(msg.trace ?? {}, null, 2)]];
    if (typeof msg.schema_md === "string" && msg.schema_md.length > 0) {
      outputs.push([`SCHEMA_${oneSegment(msg.schema, "v0")}.md`, msg.schema_md]);
    }
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const [name, text] of outputs) fs.writeFileSync(path.join(folder, name), text, { mode: 0o600 });
  } catch (e) {
    postToExtension({ type: "recording_saved", recording_id: id, ok: false, error: errorText(e) });
    return;
  }
  postToExtension({ type: "recording_saved", recording_id: id, path: folder, ok: true });
}

// save_audio: one slice of narration audio, at a relative path inside the
// recording's folder. Best effort; a bad name or a failed write is skipped.
function writeAudioSlice(msg) {
  const rel = typeof msg.name === "string" ? msg.name.split("\\").join("/") : "";
  if (rel === "" || rel[0] === "/" || /^[A-Za-z]:/.test(rel) || path.isAbsolute(rel)) return;
  const segments = rel.split("/").filter((seg) => seg !== "" && seg !== ".");
  const unsafe = segments.length === 0 || segments.some((seg) => seg === ".." || seg.includes("\0"));
  if (unsafe) return;
  const target = path.join(recordingDir(msg), ...segments);
  const data = Buffer.from(typeof msg.b64 === "string" ? msg.b64 : "", "base64");
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    (msg.append === true ? fs.appendFileSync : fs.writeFileSync)(target, data, { mode: 0o600 });
  } catch {
    // the recorder goes on without this slice
  }
}

// save_screenshot: a frame image inside the recording's images/ folder.
function writeRecordingImage(msg) {
  const data = stripDataUrl(msg.dataUrl);
  const name = oneSegment(msg.name, null);
  if (!data || !name) return;
  const folder = path.join(recordingDir(msg), "images");
  try {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(folder, name), Buffer.from(data, "base64"), { mode: 0o600 });
  } catch {
    // a missing frame does not stop the recording
  }
}

// save_screenshot_to_disk: a screenshot the agent asked to keep.
function writeKeptScreenshot(msg) {
  const answer = (fields) => postToExtension({ type: "screenshot_saved", id: msg.id, ...fields });
  try {
    const data = stripDataUrl(msg.dataUrl);
    if (!looksLikeBase64(data)) throw new Error("no image data (expected base64 JPEG)");
    const folder = path.join(CONFIG_DIR, "screenshots");
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = freeName(folder, new Date().toISOString().replace(/[:.]/g, "-"), ".jpg", "-");
    fs.writeFileSync(file, Buffer.from(data, "base64"), { mode: 0o600 });
    answer({ path: file, ok: true });
  } catch (e) {
    answer({ ok: false, error: errorText(e) });
  }
}

// Old staged uploads go away. Only names this host made (digits, then "_")
// are considered, and only a bounded number of them per pass.
function pruneTempFiles(folder) {
  let names;
  try {
    names = fs.readdirSync(folder);
  } catch {
    return;
  }
  const cutoff = Date.now() - TEMP_MAX_AGE_MS;
  // Ours: "<ms>_<name>" files (older builds) and "<ms>" / "<ms>_<n>" folders.
  for (const name of names.filter((n) => /^\d+(_|$)/.test(n)).slice(0, TEMP_PRUNE_SCAN)) {
    const entry = path.join(folder, name);
    try {
      const st = fs.statSync(entry);
      if (st.mtimeMs >= cutoff) continue;
      if (st.isDirectory()) {
        for (const inner of fs.readdirSync(entry)) fs.unlinkSync(path.join(entry, inner));
        fs.rmdirSync(entry);
      } else fs.unlinkSync(entry);
    } catch {
      // gone already, or not ours to remove
    }
  }
}

// write_temp_file: stage bytes from the extension as a real file, so a file
// input can be given a path. Replies with the absolute path.
function stageUploadFile(msg) {
  const answer = (fields) => postToExtension({ type: "temp_file_written", id: msg.id, ...fields });
  const folder = path.join(CONFIG_DIR, "tmp");
  try {
    const data = stripDataUrl(msg.dataUrl);
    if (!data) throw new Error("no file data");
    const requested = typeof msg.filename === "string" && msg.filename.length > 0 ? msg.filename : "upload.png";
    const cleanName = requested.replace(/[^\w.-]/g, "_");
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    // Each file gets a folder of its own, so the page receives exactly the
    // name that was asked for (a file input reports the file's base name).
    const own = freeName(folder, String(Date.now()), "", "_");
    fs.mkdirSync(own, { mode: 0o700 });
    const file = path.join(own, cleanName);
    fs.writeFileSync(file, Buffer.from(data, "base64"), { mode: 0o600 });
    answer({ ok: true, result: path.resolve(file) });
  } catch (e) {
    answer({ ok: false, error: errorText(e) });
    return;
  }
  pruneTempFiles(folder);
}

// Write through a temporary sibling and rename, so a reader never sees half a file.
function replaceFile(file, text) {
  const scratch = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(scratch, text, { mode: 0o600 });
  fs.renameSync(scratch, file);
}

// save_audit: the audit session's current state, replaced on each save.
function writeAuditSnapshot(msg) {
  const session = oneSegment(msg && msg.session_id, "unknown");
  const folder = path.join(CONFIG_DIR, "audits", session);
  const body = JSON.stringify(msg.payload === undefined || msg.payload === null ? {} : msg.payload, null, 2);
  try {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    replaceFile(path.join(folder, "audit.json"), body);
  } catch (e) {
    process.stderr.write(`audit ${session} was not saved: ${e && e.message}\n`);
  }
}

// Extension messages that are requests to write a file.
const fileWriters = {
  save_recording: writeRecordingTrace,
  save_audit: writeAuditSnapshot,
  save_screenshot: writeRecordingImage,
  save_screenshot_to_disk: writeKeptScreenshot,
  save_audio: writeAudioSlice,
  write_temp_file: stageUploadFile
};

// Load the host/native/ modules BEFORE stdin gets a listener: the
// extension may speak the moment it connects, and a message that arrives ahead
// of its handler would be lost. Until a listener attaches, stdin just buffers.
for (const { name, module } of await loadModules("native")) {
  try {
    Object.assign(nativeHandlers, module.handlers || {});
    Object.assign(hostTools, module.hostTools || {});
    if (typeof module.init === "function") module.init(hostContext);
  } catch (e) {
    process.stderr.write(`[familiar] native/${name} could not be registered: ${e && e.message}\n`);
  }
}

// Messages our own extension sends that this host answers itself, as owner or
// as peer: file writes, and whatever the host/native/ modules claim.
function handleLocally(msg) {
  const type = msg.type;
  if (typeof type !== "string") return false;
  if (Object.hasOwn(fileWriters, type)) {
    fileWriters[type](msg);
    return true;
  }
  // Types a host/native/ module has claimed.
  const claimed = Object.hasOwn(nativeHandlers, type) ? nativeHandlers[type] : null;
  if (typeof claimed !== "function") return false;
  try {
    claimed(msg, hostContext);
  } catch (e) {
    process.stderr.write(`[familiar] native handler ${type} failed: ${e && e.message}\n`);
  }
  return true;
}

let heartbeatCount = 0;
let lastHeardAt = Date.now();

function onExtensionMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  // Keep-alive from the extension: it feeds the silence watchdog below, and
  // the answer tells the worker this host still reads its port (a worker
  // that hears nothing back for a while opens a new one).
  if (msg.type === "heartbeat") {
    heartbeatCount += 1;
    postToExtension({ type: "heartbeat_ack", t: msg.t });
    return;
  }
  if (handleLocally(msg)) return;
  if (msg.type === "browser_hello") {
    localIdentity = cleanIdentity(msg);
    if (!localIdentity.deviceId) localIdentity = null;
    if (mode === "owner") browsers.get("local").identity = localIdentity;
    else if (mode === "peer") relayToOwner(msg);
    return;
  }
  if (mode === "peer") {
    // A peer relays only what the owner needs: replies to the requests it
    // relayed to us (their ids are namespaced h<client>_<id>), the
    // connect_accept of switch_browser, and recording events for the clients.
    if (msg.type === "connect_accept" || msg.type === "recording_complete" || (typeof msg.id === "string" && /^h\d+_/.test(msg.id))) {
      if (typeof msg.id === "string") relayedRequests.delete(msg.id);
      relayToOwner(msg);
    }
    return;
  }
  if (msg.type === "connect_accept") {
    onConnectAccept(msg, "local");
    return;
  }
  // A finished recording is news for every attached session, not a reply.
  if (msg.type === "recording_complete") {
    hostContext.broadcast(msg);
    return;
  }
  // Everything else is an answer to a tool request one of our clients made.
  deliverReply(msg, "local");
}

// --- Leaving ---------------------------------------------------------------------------

let leaving = false;
function leave(reason, { releasePipe = true } = {}) {
  if (leaving) return;
  leaving = true;
  appendExitLog(reason);
  for (const socket of clients.values()) {
    try {
      socket.destroy();
    } catch {}
  }
  for (const b of browsers.values()) {
    try {
      if (b.socket) b.socket.destroy();
    } catch {}
  }
  try {
    if (ownerSocket) ownerSocket.destroy();
  } catch {}
  // Closing a listening server unlinks the socket path, whoever's file is
  // there now: only do it while the path is still ours.
  if (releasePipe && mode === "owner" && stillOwnsPipe()) {
    try {
      pipeServer.close();
    } catch {}
  }
  process.exit(0);
}

process.on("uncaughtException", (e) => {
  process.stderr.write(`native host error: ${(e && e.stack) || e}\n`);
  leave(`uncaught exception: ${(e && e.message) || e}`);
});

// --- Main ------------------------------------------------------------------------------

// Bytes from the browser are held until whole frames are available.
const fromExtension = new FrameReader(onExtensionMessage);
process.stdin.on("data", (bytes) => {
  lastHeardAt = Date.now();
  fromExtension.push(bytes);
});

// The browser closed the connection (extension reloaded, browser quit). Leave
// at once so the bridge is free for the host the browser starts next.
const extensionGone = () =>
  leave(`extension disconnected (mode: ${mode}, clients: ${clients.size}, browsers: ${browsers.size})`);
process.stdin.on("end", extensionGone);
process.stdin.on("error", extensionGone);

tryToOwnBridge();

// A browser can stop reading from a host without closing its stdin. Once the
// extension has shown it sends heartbeats, a long silence means it is gone.
let lastWatchdogTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const gap = now - lastWatchdogTick;
  lastWatchdogTick = now;
  // This timer itself did not run for a long while: the computer slept (or
  // this process was stopped), so the browser could not talk either. Counting
  // that as silence made every host exit the moment a Mac woke from sleep.
  // Start the quiet clock again and give the extension time to be heard.
  if (gap > WATCHDOG_EVERY_MS * 3) {
    lastHeardAt = now;
    return;
  }
  const quiet = now - lastHeardAt;
  if (heartbeatCount < 2 || quiet < MAX_QUIET_MS) return;
  const reason = `watchdog: no message from the extension for ${Math.round(quiet / 1000)} s (mode: ${mode}, clients: ${clients.size})`;
  process.stderr.write(`${reason}; exiting.\n`);
  leave(reason);
}, WATCHDOG_EVERY_MS).unref();

const PIPE_CHECK_MS = Number(process.env.FAMILIAR_PIPE_CHECK_MS) || 5_000;
setInterval(() => {
  if (mode === "owner" && !stillOwnsPipe()) {
    const reason = `displaced: the socket file at ${PIPE_PATH} was removed or replaced (${clients.size} clients, ${browsers.size} browsers attached)`;
    process.stderr.write(`${reason}. Leaving; the browser will start a host that claims or joins the bridge.\n`);
    // releasePipe false: closing the server now would delete a file that
    // belongs to the other host.
    leave(reason, { releasePipe: false });
  }
}, PIPE_CHECK_MS).unref();
