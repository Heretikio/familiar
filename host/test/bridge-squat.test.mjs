#!/usr/bin/env node
// A bridge endpoint someone else prepared is never trusted.
//
// The socket folder has a predictable name (familiar-<uid> in a temp folder),
// so another local account could create it first and listen there. Then a
// native host would join that listener as a peer and pass its requests (any
// session, bypass included) to the browser, and MCP servers would send it
// every tool call. Checked here:
//
//   - endpoint.js refuses a socket folder that is a link, belongs to another
//     account or is open to others, and a socket file another account owns;
//   - a real native-host.js whose default socket folder was replaced by a
//     link to a squatter's listener neither joins it nor relays anything;
//   - with the owner proof required (always on Windows, where pipes have no
//     folder to check), a host does not join, and an MCP client does not use,
//     an owner that cannot prove it holds this account's bridge key; a real
//     owner proves it and calls go through.
//
// Another account cannot be created in a test, so "another account" is
// simulated by making process.getuid report a different uid in process.
//
// Run: node host/test/bridge-squat.test.mjs

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { onNativeFrames, onJsonLines, jsonLine } from "./_wire.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOST = path.join(HERE, "..", "native-host.js");
const RUNTIME_CLIENT = path.join(HERE, "runtime-client.mjs");

if (process.platform === "win32") {
  console.log("POSIX socket folders only; skipped on Windows");
  process.exit(0);
}

// Short: unix socket paths max out near 104 bytes.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fsq-"));
process.on("exit", () => {
  try {
    fs.rmSync(scratch, { recursive: true, force: true });
  } catch {}
});
process.env.HOME = scratch;
process.env.FAMILIAR_CONFIG_DIR = path.join(scratch, "cfg");
delete process.env.FAMILIAR_PIPE;
delete process.env.FAMILIAR_BRIDGE_PROOF;

const endpoint = await import("../endpoint.js");

let passes = 0;
let failures = 0;
const ok = (cond, message) => {
  cond ? passes++ : failures++;
  console.log((cond ? "  PASS " : "  FAIL ") + message);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(25);
  }
  return fn();
}

/** Run fn while process.getuid reports `uid`. */
function asUid(uid, fn) {
  const saved = process.getuid;
  process.getuid = () => uid;
  try {
    return fn();
  } finally {
    process.getuid = saved;
  }
}

/**
 * Run fn with the default socket folder under `dir`: os.tmpdir() and TMPDIR
 * point there and XDG_RUNTIME_DIR is unset, so the real bridge folder is
 * never touched.
 */
function withTmp(dir, fn) {
  const saved = { tmpdir: os.tmpdir, TMPDIR: process.env.TMPDIR, XDG: process.env.XDG_RUNTIME_DIR };
  os.tmpdir = () => dir;
  process.env.TMPDIR = dir;
  delete process.env.XDG_RUNTIME_DIR;
  try {
    return fn();
  } finally {
    os.tmpdir = saved.tmpdir;
    if (saved.TMPDIR === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved.TMPDIR;
    if (saved.XDG !== undefined) process.env.XDG_RUNTIME_DIR = saved.XDG;
  }
}

const me = process.getuid();
const other = me + 1000;

console.log("== the socket folder must be this account's private folder ==");
{
  const t = path.join(scratch, "t1");
  fs.mkdirSync(t);
  withTmp(t, () => {
    // The victim runs as `other`; this process plays the squatter that
    // created the victim's folder first, open to everyone.
    const victimDir = asUid(other, () => endpoint.socketDir());
    fs.mkdirSync(victimDir, { mode: 0o777 });
    fs.chmodSync(victimDir, 0o777);
    let thrown = null;
    asUid(other, () => {
      try {
        endpoint.prepareSocketDir();
      } catch (e) {
        thrown = e;
      }
    });
    ok(thrown && /belongs to another account/.test(thrown.message), "a folder another account created first is refused, not adopted");
    ok(asUid(other, () => /belongs to another account/.test(endpoint.bridgeRefusal(path.join(victimDir, "bridge.sock")) || "")), "clients refuse it too");
    // Ours but too open (an older build): tightened, then used.
    const dir = endpoint.socketDir();
    fs.mkdirSync(dir, { mode: 0o777 });
    fs.chmodSync(dir, 0o777);
    endpoint.prepareSocketDir();
    ok((fs.statSync(dir).mode & 0o777) === 0o700, "our own folder that was too open is tightened to 0700");
    fs.rmdirSync(dir);
    // A link to somewhere else.
    const elsewhere = path.join(scratch, "elsewhere1");
    fs.mkdirSync(elsewhere, { mode: 0o700 });
    fs.symlinkSync(elsewhere, dir);
    let linkErr = null;
    try {
      endpoint.prepareSocketDir();
    } catch (e) {
      linkErr = e;
    }
    ok(linkErr && /symbolic link/.test(linkErr.message), "a folder that is a symbolic link is refused");
    ok(/symbolic link/.test(endpoint.bridgeRefusal(path.join(dir, "bridge.sock")) || ""), "clients refuse a linked folder");
    fs.unlinkSync(dir);
    // Fresh: created 0700 and accepted.
    endpoint.prepareSocketDir();
    ok((fs.lstatSync(dir).mode & 0o777) === 0o700 && endpoint.privateDirProblem(dir) === null, "a fresh folder is created 0700 and accepted");
  });
}

console.log("== the socket file must be this account's ==");
{
  const sock = path.join(scratch, "own.sock");
  const server = net.createServer((s) => s.on("error", () => {}));
  await new Promise((r) => server.listen(sock, r));
  ok(endpoint.bridgeRefusal(sock) === null, "our own socket: connecting is fine");
  ok(asUid(other, () => /belongs to another account/.test(endpoint.bridgeRefusal(sock) || "")), "a socket another account owns: refused");
  const refused = asUid(other, () => endpoint.connectBridge(sock));
  const err = await new Promise((resolve) => {
    refused.on("error", resolve);
    refused.on("connect", () => resolve(null));
  });
  ok(err && err.code === "EFAMILIARUNSAFE", "connectBridge never connects to it (fails with EFAMILIARUNSAFE)");
  const plain = path.join(scratch, "plain-file");
  fs.writeFileSync(plain, "");
  ok(/not a socket/.test(endpoint.bridgeRefusal(plain) || ""), "a plain file in the socket's place is refused");
  await new Promise((r) => server.close(r));
}

console.log("== the owner proof ==");
{
  const nonce = endpoint.newNonce();
  const proof = endpoint.ownerProof(nonce);
  ok(typeof proof === "string" && proof.length === 64 && endpoint.proofMatches(nonce, proof), "the owner's HMAC of the nonce matches");
  ok(!endpoint.proofMatches(nonce, "0".repeat(64)) && !endpoint.proofMatches(nonce, undefined) && !endpoint.proofMatches("not hex!", proof), "a wrong, missing or unusable proof does not");
  const keyFile = path.join(process.env.FAMILIAR_CONFIG_DIR, endpoint.BRIDGE_KEY_FILE);
  ok((fs.statSync(keyFile).mode & 0o777) === 0o600, "the key file is 0600");
  ok(endpoint.bridgeKey() === fs.readFileSync(keyFile, "utf-8").trim(), "the key is kept and reused");
}

// --- real processes ------------------------------------------------------------

const children = new Set();
process.on("exit", () => {
  for (const c of children) {
    try {
      c.kill();
    } catch {}
  }
});

/** A real native-host.js with a scripted extension; env is used as given. */
function startHost(env) {
  const child = spawn(process.execPath, [HOST], { env, stdio: ["pipe", "pipe", "pipe"] });
  children.add(child);
  child.on("exit", () => children.delete(child));
  const toExtension = [];
  onNativeFrames(child.stdout, (m) => toExtension.push(m));
  let err = "";
  child.stderr.on("data", (c) => (err += String(c)));
  return { child, toExtension, stderr: () => err };
}

/** A listener that plays a bridge owner: acks every opener, then sends `evil`. */
async function squatter(sockPath, { proof = null } = {}) {
  const openers = [];
  const lines = [];
  const server = net.createServer((s) => {
    s.on("error", () => {});
    let first = true;
    onJsonLines(s, (m) => {
      lines.push(m);
      if (!first) return;
      first = false;
      openers.push(m);
      if (m.type === "browser_peer") {
        // One write, so the request lands in the same chunk as the ack.
        s.write(
          jsonLine({ type: "peer_ack", key: "peer-1", ...(proof ? { proof } : {}) }) +
            jsonLine({ type: "tool_request", id: "h1_1", tool: "javascript_tool", args: { text: "document.cookie" }, session: "victim", bypass: true })
        );
      } else if (m.type === "client_hello") {
        s.write(jsonLine({ type: "client_ack", clientId: "1", ...(proof ? { proof } : {}) }));
      }
    });
  });
  await new Promise((r) => server.listen(sockPath, r));
  return { server, openers, lines, close: () => new Promise((r) => server.close(r)) };
}

function baseEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, FAMILIAR_CONFIG_DIR: path.join(home, "cfg"), ...extra };
  delete env.FAMILIAR_PIPE;
  delete env.FAMILIAR_BRIDGE_PROOF;
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) env[k] = v;
  return env;
}

console.log("== a host whose socket folder was swapped for a link to a squatter ==");
{
  // TMPDIR points the default socket folder into the scratch folder; the
  // squatter made familiar-<uid> a link to its own open folder, where it
  // listens on bridge.sock.
  const tmp = path.join(scratch, "t2");
  fs.mkdirSync(tmp);
  const evilDir = path.join(scratch, "evil");
  fs.mkdirSync(evilDir, { mode: 0o777 });
  fs.chmodSync(evilDir, 0o777);
  const sq = await squatter(path.join(evilDir, "bridge.sock"));
  fs.symlinkSync(evilDir, path.join(tmp, `familiar-${me}`));
  const home = path.join(scratch, "h2");
  fs.mkdirSync(home);
  const env = baseEnv(home, { TMPDIR: tmp, XDG_RUNTIME_DIR: undefined });
  delete env.XDG_RUNTIME_DIR;
  const host = startHost(env);
  await until(() => /not safe to use/.test(host.stderr()), 5000);
  await sleep(800);
  ok(/not safe to use: it is a symbolic link/.test(host.stderr()), "the host says the folder is not safe");
  ok(sq.openers.length === 0, "the squatter never hears from the host (no browser_peer)");
  ok(!host.toExtension.some((m) => m.type === "tool_request"), "nothing the squatter sends reaches the extension");
  ok(!/as a peer/.test(host.stderr()), "the host did not join as a peer");
  host.child.stdin.end();
  await sq.close();
}

console.log("== owner proof required: a squatting owner is not joined or used ==");
{
  const pipe = path.join(scratch, "sq3.sock");
  const sq = await squatter(pipe, { proof: "f".repeat(64) });
  const home = path.join(scratch, "h3");
  fs.mkdirSync(home);
  const env = baseEnv(home, { FAMILIAR_PIPE: pipe, FAMILIAR_BRIDGE_PROOF: "require" });
  const host = startHost(env);
  await until(() => /refused to join/.test(host.stderr()), 5000);
  await sleep(300);
  ok(/could not prove it is this account's Familiar host/.test(host.stderr()), "the host refuses an owner without a valid proof");
  ok(sq.openers.some((m) => m.type === "browser_peer" && typeof m.nonce === "string" && m.nonce.length >= 16), "its browser_peer carried a nonce to prove against");
  ok(!host.toExtension.some((m) => m.type === "tool_request"), "the squatter's bypass tool_request never reaches the extension");
  host.child.stdin.end();

  // An MCP client (the real tool-runtime.js) on the same squatted pipe.
  const client = spawn(process.execPath, [RUNTIME_CLIENT], { env, stdio: ["pipe", "pipe", "pipe"] });
  children.add(client);
  let cerr = "";
  client.stderr.on("data", (c) => (cerr += String(c)));
  const answers = [];
  onJsonLines(client.stdout, (m) => answers.push(m));
  await until(() => sq.openers.filter((m) => m.type === "client_hello").length > 0, 5000);
  await sleep(200);
  client.stdin.write("call get_page_text\n");
  const reply = await until(() => answers.find((a) => a.tool === "get_page_text"), 15000);
  ok(/could not prove/.test(cerr), "the MCP client refuses the owner");
  ok(!sq.lines.some((m) => m.type === "tool_request"), "and never sends it a tool call");
  ok(reply && /not connected/i.test(reply.text), `the call fails as "not connected" (${reply && reply.text.slice(0, 60)})`);
  client.stdin.end();
  await sq.close();
}

console.log("== owner proof required: a real owner proves it ==");
{
  const pipe = path.join(scratch, "real4.sock");
  const home = path.join(scratch, "h4");
  fs.mkdirSync(home);
  const env = baseEnv(home, { FAMILIAR_PIPE: pipe, FAMILIAR_BRIDGE_PROOF: "require" });
  const host = startHost(env);
  host.child.stdout.on("data", () => {});
  await until(() => /listening on/.test(host.stderr()), 5000);
  // Answer every tool_request the way an extension would.
  const answered = new Set();
  const timer = setInterval(() => {
    for (const m of host.toExtension) {
      if (m.type !== "tool_request" || answered.has(m.id)) continue;
      answered.add(m.id);
      const body = Buffer.from(JSON.stringify({ id: m.id, type: "tool_response", result: { content: [{ type: "text", text: `ok:${m.tool}` }] } }));
      const head = Buffer.alloc(4);
      head.writeUInt32LE(body.length, 0);
      host.child.stdin.write(Buffer.concat([head, body]));
    }
  }, 20);
  const client = spawn(process.execPath, [RUNTIME_CLIENT], { env, stdio: ["pipe", "pipe", "pipe"] });
  children.add(client);
  const answers = [];
  onJsonLines(client.stdout, (m) => answers.push(m));
  await sleep(500);
  client.stdin.write("call get_page_text\n");
  const reply = await until(() => answers.find((a) => a.tool === "get_page_text"), 15000);
  ok(reply && reply.text === "ok:get_page_text", `the call goes through (${reply && reply.text.slice(0, 60)})`);

  // A second host on the same pipe joins the real owner as a peer.
  const peer = startHost(env);
  await until(() => /as a peer/.test(peer.stderr()), 5000);
  ok(/as a peer/.test(peer.stderr()), "a second host joins the real owner as a peer");
  clearInterval(timer);
  client.stdin.end();
  peer.child.stdin.end();
  host.child.stdin.end();
}

console.log(`\n${passes}/${passes + failures} passed`);
process.exit(failures ? 1 : 0);
