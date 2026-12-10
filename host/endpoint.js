// Where the browser bridge lives, and the folder the host writes to.
//
// The native host (one per running browser) listens on a per-user local
// socket: a unix domain socket in a private folder on macOS and Linux, a named
// pipe on Windows. MCP servers, the doctor and peer hosts connect to it. Every
// process must compute the same address, so nothing here may depend on state
// that differs between them (only the environment, config.json and the user).

import "./legacy-env.js";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { darwinUserTempDir } from "./mac-link.js";

const isWindows = () => process.platform === "win32";

/** The account name, reduced to characters that are safe in a path or pipe name. */
function userTag() {
  let name = "";
  try {
    name = os.userInfo().username;
  } catch {
    // No passwd entry (some containers): fall back to the environment, then a
    // constant, so every process on the account still agrees on the address.
    name = "";
  }
  if (!name) name = process.env.USER || process.env.USERNAME || "default";
  const safe = String(name).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 32);
  return safe || "default";
}

// Where the host keeps config.json, state.json, host-exits.log, recordings and
// temp files. FAMILIAR_CONFIG_DIR moves all of it, so a test (or a second install)
// never writes into the real ~/.config/familiar.
export function configDir() {
  if (process.env.FAMILIAR_CONFIG_DIR) return process.env.FAMILIAR_CONFIG_DIR;
  const dir = path.join(os.homedir(), ".config", "familiar");
  migrateLegacyConfig(dir);
  return dir;
}

// Before the rename the folder was ~/.config/open-claude-in-chrome. The first
// time a Familiar process looks for its folder and finds only the old one, it
// copies it over (the old folder is left as it was). `legacyMigration` says
// what happened, for the host log and doctor.
export const LEGACY_CONFIG_NAME = "open-claude-in-chrome";
export let legacyMigration = null;
let migrationChecked = false;

export function migrateLegacyConfig(dir, home = os.homedir()) {
  if (migrationChecked) return legacyMigration;
  migrationChecked = true;
  const old = path.join(home, ".config", LEGACY_CONFIG_NAME);
  try {
    if (fs.existsSync(dir) || !fs.existsSync(old)) return null;
    fs.cpSync(old, dir, { recursive: true, errorOnExist: false });
    legacyMigration = { from: old, to: dir };
  } catch (e) {
    legacyMigration = { from: old, to: dir, error: String((e && e.message) || e) };
  }
  return legacyMigration;
}

function pipeFromConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(configDir(), "config.json"), "utf-8"));
    if (cfg && typeof cfg.pipe === "string" && cfg.pipe) return cfg.pipe;
  } catch {}
  return null;
}

/** This process's uid, or null where there is none (Windows, odd runtimes). */
function myUid() {
  try {
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    return Number.isInteger(uid) && uid >= 0 ? uid : null;
  } catch {
    return null;
  }
}

// Where the socket folder goes. A shared /tmp is the last choice: any other
// account can create a folder there first, under the name this one is about
// to use. On Linux the session's runtime folder ($XDG_RUNTIME_DIR, owned by
// the user and 0700) comes first; on macOS a process started without TMPDIR
// (ssh, some launchers) would get /tmp from os.tmpdir(), so it asks for the
// per-user temp folder (confstr, as host/mac-link.js does), which is what a
// normal launch has in TMPDIR anyway.
function socketBase() {
  if (process.platform === "linux") {
    const xdg = process.env.XDG_RUNTIME_DIR;
    if (xdg && path.isAbsolute(xdg) && !privateDirProblem(xdg)) return xdg;
  }
  if (process.platform === "darwin" && !process.env.TMPDIR) {
    const userTemp = darwinUserTempDir();
    if (userTemp) return userTemp;
  }
  return os.tmpdir();
}

/** POSIX: the private folder that holds the socket. Kept short (socket paths max out near 104 bytes). */
export function socketDir() {
  const uid = myUid();
  return path.join(socketBase(), `familiar-${uid === null ? userTag() : String(uid)}`);
}

// The address used when nothing overrides it: a named pipe per account on
// Windows, a socket file in the private per-user folder elsewhere.
function defaultPipe() {
  return isWindows() ? `\\\\.\\pipe\\familiar-${userTag()}` : path.join(socketDir(), "bridge.sock");
}

/**
 * The bridge address. In order of precedence: the FAMILIAR_PIPE variable, the
 * "pipe" field of config.json, the per-account default.
 */
export function getPipePath() {
  return process.env.FAMILIAR_PIPE || pipeFromConfig() || defaultPipe();
}

// --- Is the endpoint really this account's? ---------------------------------
//
// The socket folder and the socket file are trusted only when this account
// owns them. Without the checks, another local account could create the
// folder first (it has a predictable name), listen in it, and every Familiar
// process here would talk to it: a native host would join it as a peer and
// pass its requests (with any session and bypass flag) to the browser, and
// MCP servers would send it every tool call.

/** Why `dir` is not a private folder of this account (null when it is). */
export function privateDirProblem(dir) {
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (e) {
    return e && e.code === "ENOENT" ? "it does not exist" : `it cannot be read (${(e && e.code) || e})`;
  }
  if (st.isSymbolicLink()) return "it is a symbolic link";
  if (!st.isDirectory()) return "it is not a folder";
  const uid = myUid();
  if (uid !== null && st.uid !== uid) return `it belongs to another account (uid ${st.uid})`;
  if ((st.mode & 0o077) !== 0) return `other accounts can use it (mode ${(st.mode & 0o777).toString(8)})`;
  return null;
}

/**
 * POSIX: make sure the socket folder exists and only this user can enter it.
 * Throws when the folder is a link, or belongs to another account: then the
 * bridge must not be served or joined there.
 */
export function prepareSocketDir() {
  if (isWindows()) return;
  const dir = socketDir();
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
  } catch {}
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch {}
  let problem = privateDirProblem(dir);
  if (problem && /^other accounts can use it/.test(problem)) {
    // Ours, only too open (an older build, a umask): tighten it.
    try {
      fs.chmodSync(dir, 0o700);
    } catch {}
    problem = privateDirProblem(dir);
  }
  if (problem) throw new Error(`The bridge folder ${dir} is not safe to use: ${problem}. Remove it (or have its owner remove it) and start the browser again.`);
}

/**
 * Why connecting to the bridge at `pipePath` is refused, or null when it is
 * fine. POSIX only: the default socket folder must be this account's private
 * folder, and the socket file must be a socket this account owns. (Windows
 * pipes are checked with the owner proof below.)
 */
export function bridgeRefusal(pipePath) {
  if (isWindows() || !pipePath) return null;
  const dir = path.dirname(pipePath);
  if (path.resolve(dir) === path.resolve(socketDir())) {
    const problem = privateDirProblem(dir);
    if (problem && !/^it does not exist/.test(problem)) return `the bridge folder ${dir} is not safe to use: ${problem}`;
  }
  let st;
  try {
    st = fs.lstatSync(pipePath);
  } catch {
    return null; // nothing there: the connect fails on its own
  }
  if (!st.isSocket()) return `${pipePath} is not a socket`;
  const uid = myUid();
  if (uid !== null && st.uid !== uid) return `the socket ${pipePath} belongs to another account (uid ${st.uid})`;
  return null;
}

/**
 * net.createConnection(pipePath), after bridgeRefusal: a refused endpoint
 * gives a socket that fails at once with code EFAMILIARUNSAFE, so callers
 * handle it like any failed connect.
 */
export function connectBridge(pipePath) {
  const refusal = bridgeRefusal(pipePath);
  if (!refusal) return net.createConnection(pipePath);
  const sock = new net.Socket();
  const err = Object.assign(new Error(`Not connecting: ${refusal}`), { code: "EFAMILIARUNSAFE" });
  process.nextTick(() => sock.destroy(err));
  return sock;
}

// --- Owner proof -------------------------------------------------------------
//
// A Windows pipe has no folder whose owner can be checked: another account
// that creates the pipe name first holds it. So the host that owns the
// bridge proves it is this account's: clients and peer hosts send a random
// nonce in their opener, and the owner answers with an HMAC of it under a key
// only this account can read (bridge.key in the config folder, 0600). On
// Windows a client refuses an owner without a valid proof; elsewhere the
// owner checks above are enough, and FAMILIAR_BRIDGE_PROOF=require turns the
// proof on there too (tests).

export const BRIDGE_KEY_FILE = "bridge.key";

export function ownerProofRequired() {
  return isWindows() || process.env.FAMILIAR_BRIDGE_PROOF === "require";
}

/** This account's bridge key (64 hex characters), created on first use. */
export function bridgeKey() {
  const dir = configDir();
  const file = path.join(dir, BRIDGE_KEY_FILE);
  const read = () => {
    try {
      const k = fs.readFileSync(file, "utf-8").trim();
      return /^[0-9a-f]{64}$/.test(k) ? k : null;
    } catch {
      return null;
    }
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    const found = read();
    if (found) return found;
    ensurePrivateDir(dir);
    const fresh = crypto.randomBytes(32).toString("hex");
    try {
      fs.writeFileSync(file, `${fresh}\n`, { mode: 0o600, flag: "wx" });
      return fresh;
    } catch (e) {
      if (!e || e.code !== "EEXIST") throw e;
      // another process wrote it at the same moment: read theirs
    }
  }
  const last = read();
  if (!last) throw new Error(`${file} could not be read or created`);
  return last;
}

/** A fresh nonce for an opener. */
export function newNonce() {
  return crypto.randomBytes(16).toString("hex");
}

const usableNonce = (nonce) => typeof nonce === "string" && /^[0-9a-f]{16,128}$/.test(nonce);

/** The owner's answer to a nonce (null for a nonce that is not one). */
export function ownerProof(nonce, key = bridgeKey()) {
  if (!usableNonce(nonce)) return null;
  return crypto.createHmac("sha256", key).update(`familiar-bridge-owner\n${nonce}`).digest("hex");
}

/** Does `proof` answer `nonce` under this account's key? */
export function proofMatches(nonce, proof, key = bridgeKey()) {
  const want = ownerProof(nonce, key);
  if (!want || typeof proof !== "string" || proof.length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(proof));
}

// --- Private folders and files -----------------------------------------------

/**
 * Create `dir` (and its parents) so only this account can use it, and
 * tighten it when it exists. Best effort: a folder that cannot be changed is
 * left as it is.
 */
export function ensurePrivateDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {}
  if (isWindows()) return;
  try {
    const st = fs.lstatSync(dir);
    if (st.isDirectory() && (st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  } catch {}
}

/** POSIX: only this user may connect to the socket file. */
export function restrictSocket(socketPath) {
  if (isWindows()) return false;
  const OWNER_RW = 0o600;
  try {
    fs.chmodSync(socketPath, OWNER_RW);
    return true;
  } catch {
    return false;
  }
}

/**
 * POSIX: remove a socket file nobody answers on (left by a host that crashed).
 * A socket that accepts a connection within 500 ms is never touched.
 */
export function removeLeftoverSocket(pipePath) {
  if (isWindows()) return Promise.resolve();
  if (!fs.existsSync(pipePath)) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.createConnection(pipePath);
    const finish = (alive) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {}
      if (!alive) {
        try {
          fs.unlinkSync(pipePath);
        } catch {}
      }
      resolve();
    };
    const timer = setTimeout(() => finish(false), 500);
    sock.on("connect", () => finish(true));
    sock.on("error", () => finish(false));
  });
}

// Sent to an MCP client whose call had already gone to a browser when the link
// to that browser broke. Shared by the MCP server side and the native host.
export const BRIDGE_LOST_ERROR =
  "The link to the browser closed after this request was delivered, so its outcome is unknown: " +
  "the action may already have taken effect in the browser. Check the page first (take a screenshot " +
  "or read the page) and only then decide whether to repeat it; never resend it unchecked.";
