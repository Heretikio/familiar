#!/usr/bin/env node
// host/endpoint.js: the bridge address on each platform, the environment and
// config overrides, odd user names, accounts without a user record, the
// socket-folder helpers and the shared "dropped" error text.
//
// Pure in-process checks: process.platform, os.userInfo, os.tmpdir and
// process.getuid are swapped for the duration of one case and put back.
//
// Run: node host/test/endpoint.test.mjs

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-endpoint-test-"));
process.on("exit", () => {
  try {
    fs.rmSync(scratch, { recursive: true, force: true });
  } catch {}
});
process.env.HOME = scratch;
process.env.FAMILIAR_CONFIG_DIR = path.join(scratch, "config");
delete process.env.FAMILIAR_PIPE;

const endpoint = await import("../endpoint.js");
const { getPipePath, socketDir, configDir, prepareSocketDir, restrictSocket, removeLeftoverSocket, BRIDGE_LOST_ERROR } = endpoint;

let passes = 0;
let failures = 0;
const ok = (cond, message) => {
  cond ? passes++ : failures++;
  console.log((cond ? "  PASS " : "  FAIL ") + message);
};

/** Run fn with some process / os properties replaced, then restore them. */
function withEnv({ platform, userInfo, tmpdir, getuid, env = {} }, fn) {
  const saved = {
    platform: Object.getOwnPropertyDescriptor(process, "platform"),
    userInfo: os.userInfo,
    tmpdir: os.tmpdir,
    getuid: process.getuid,
    env: {}
  };
  try {
    if (platform) Object.defineProperty(process, "platform", { value: platform, configurable: true });
    if (userInfo) os.userInfo = userInfo;
    if (tmpdir) os.tmpdir = tmpdir;
    if (getuid !== undefined) process.getuid = getuid;
    for (const [k, v] of Object.entries(env)) {
      saved.env[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return fn();
  } finally {
    Object.defineProperty(process, "platform", saved.platform);
    os.userInfo = saved.userInfo;
    os.tmpdir = saved.tmpdir;
    process.getuid = saved.getuid;
    for (const [k, v] of Object.entries(saved.env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const PIPE_PREFIX = "\\\\.\\pipe\\";

console.log("== Windows: a named pipe per user ==");
{
  const p = withEnv({ platform: "win32" }, () => getPipePath());
  ok(p.startsWith(PIPE_PREFIX), `starts with the pipe namespace (${p})`);
  const tail = p.slice(PIPE_PREFIX.length);
  ok(tail.length > 0 && !/[\\/]/.test(tail), "the pipe name is one non-empty component");
}

console.log("== POSIX: a short socket path in a private folder ==");
{
  const p = withEnv({ platform: "linux" }, () => getPipePath());
  const dir = withEnv({ platform: "linux" }, () => socketDir());
  ok(path.isAbsolute(p) && p.endsWith(".sock"), `absolute and ends in .sock (${p})`);
  ok(path.dirname(p) === dir && path.basename(p) === "bridge.sock", "bridge.sock inside socketDir()");
  ok(Buffer.byteLength(p) < 104, `under the unix socket length limit (${Buffer.byteLength(p)} bytes)`);
  const longTmp = "/var/folders/zq/9x8w7v6u5t4s3r2q1p0onmlkjihg0000gn/T";
  const lp = withEnv({ platform: "darwin", tmpdir: () => longTmp, env: { TMPDIR: longTmp } }, () => getPipePath());
  ok(lp.startsWith(longTmp + "/") && Buffer.byteLength(lp) < 104, `still short with a macOS-style temp folder (${Buffer.byteLength(lp)} bytes)`);
}

if (process.platform !== "win32") {
  console.log("== the socket folder avoids a shared /tmp where it can ==");
  // Linux: the session's runtime folder, when it is this account's and private.
  const run = path.join(scratch, "run-user");
  fs.mkdirSync(run, { mode: 0o700 });
  fs.chmodSync(run, 0o700);
  const viaXdg = withEnv({ platform: "linux", tmpdir: () => "/tmp", env: { XDG_RUNTIME_DIR: run } }, () => socketDir());
  ok(path.dirname(viaXdg) === run, `linux: $XDG_RUNTIME_DIR is used (${viaXdg})`);
  const open = path.join(scratch, "run-open");
  fs.mkdirSync(open, { mode: 0o777 });
  fs.chmodSync(open, 0o777);
  const notXdg = withEnv({ platform: "linux", tmpdir: () => "/tmp", env: { XDG_RUNTIME_DIR: open } }, () => socketDir());
  ok(path.dirname(notXdg) === "/tmp", "linux: a runtime folder open to others is not used");
  const noXdg = withEnv({ platform: "linux", tmpdir: () => "/tmp", env: { XDG_RUNTIME_DIR: undefined } }, () => socketDir());
  ok(path.dirname(noXdg) === "/tmp", "linux without it: the temp folder (checked before use, see below)");
  if (process.platform === "darwin") {
    // macOS without TMPDIR (ssh, some launchers): os.tmpdir() would be /tmp.
    const noTmp = withEnv({ tmpdir: () => "/tmp", env: { TMPDIR: undefined } }, () => socketDir());
    ok(!noTmp.startsWith("/tmp/") && /familiar-/.test(path.basename(noTmp)), `macOS without TMPDIR: the per-user temp folder, not /tmp (${path.dirname(noTmp) === "/tmp" ? "/tmp" : "per-user"})`);
  }
}

console.log("== odd user names are made safe ==");
{
  const odd = () => ({ username: "CORP\\Jane Doe/../x", uid: -1, gid: -1, shell: null, homedir: scratch });
  const win = withEnv({ platform: "win32", userInfo: odd }, () => getPipePath());
  const tail = win.slice(PIPE_PREFIX.length);
  ok(!/[\\/ ]/.test(tail), `pipe name without separators or spaces (${tail})`);
  const posixDir = withEnv({ platform: "linux", userInfo: odd, getuid: null }, () => socketDir());
  const folder = path.basename(posixDir);
  ok(!/[\\/ ]/.test(folder) && folder.startsWith("familiar-"), `socket folder named from the cleaned user name (${folder})`);
  const posixPipe = withEnv({ platform: "linux", userInfo: odd, getuid: null }, () => getPipePath());
  ok(path.basename(posixPipe) === "bridge.sock" && path.dirname(posixPipe) === posixDir, "the socket file is bridge.sock in that folder");
}

console.log("== an account without a user record still gets one stable address ==");
{
  const throwing = () => {
    throw new Error("no passwd entry");
  };
  for (const platform of ["win32", "linux", "darwin"]) {
    const a = withEnv({ platform, userInfo: throwing, getuid: null, env: { USER: undefined, USERNAME: undefined } }, () => getPipePath());
    const b = withEnv({ platform, userInfo: throwing, getuid: null, env: { USER: undefined, USERNAME: undefined } }, () => getPipePath());
    ok(typeof a === "string" && a.length > 0 && a === b, `${platform}: same non-empty address twice (${a})`);
  }
  const fromEnv = withEnv({ platform: "win32", userInfo: throwing, env: { USER: "pat", USERNAME: undefined } }, () => getPipePath());
  ok(fromEnv.endsWith("-pat"), `falls back to USER (${fromEnv})`);
}

console.log("== FAMILIAR_PIPE wins everywhere ==");
for (const platform of ["win32", "linux", "darwin"]) {
  const p = withEnv({ platform, env: { FAMILIAR_PIPE: "/custom/bridge.sock" } }, () => getPipePath());
  ok(p === "/custom/bridge.sock", `${platform}: ${p}`);
}

console.log("== config.json can move the pipe; a broken one is ignored ==");
{
  fs.mkdirSync(configDir(), { recursive: true });
  const cfg = path.join(configDir(), "config.json");
  fs.writeFileSync(cfg, JSON.stringify({ pipe: path.join(scratch, "from-config.sock") }));
  ok(withEnv({ platform: "linux" }, () => getPipePath()) === path.join(scratch, "from-config.sock"), "pipe from config.json");
  ok(withEnv({ platform: "linux", env: { FAMILIAR_PIPE: "/env/wins.sock" } }, () => getPipePath()) === "/env/wins.sock", "FAMILIAR_PIPE still beats config.json");
  fs.writeFileSync(cfg, "{ not json");
  ok(withEnv({ platform: "linux" }, () => getPipePath()).endsWith("bridge.sock"), "unreadable config.json: the default");
  fs.rmSync(cfg);
}

console.log("== config folder ==");
ok(configDir() === process.env.FAMILIAR_CONFIG_DIR, "FAMILIAR_CONFIG_DIR is the config folder");
ok(withEnv({ env: { FAMILIAR_CONFIG_DIR: undefined } }, () => configDir()) === path.join(os.homedir(), ".config", "familiar"), "default under ~/.config");

if (process.platform !== "win32") {
  console.log("== socket folder and stale sockets (POSIX) ==");
  const tmp = path.join(scratch, "t");
  fs.mkdirSync(tmp);
  withEnv({ tmpdir: () => tmp, env: { TMPDIR: tmp, XDG_RUNTIME_DIR: undefined } }, () => {
    prepareSocketDir();
    const st = fs.statSync(socketDir());
    ok(st.isDirectory() && (st.mode & 0o777) === 0o700, "socket folder created with mode 0700");
    fs.chmodSync(socketDir(), 0o755);
    prepareSocketDir();
    ok((fs.statSync(socketDir()).mode & 0o777) === 0o700, "an existing folder is tightened to 0700");
  });

  const dead = path.join(scratch, "dead.sock");
  fs.writeFileSync(dead, "");
  await removeLeftoverSocket(dead);
  ok(!fs.existsSync(dead), "a socket file nobody answers on is removed");

  const live = path.join(scratch, "live.sock");
  const server = net.createServer((s) => s.on("error", () => {}));
  await new Promise((r) => server.listen(live, r));
  restrictSocket(live);
  ok((fs.statSync(live).mode & 0o777) === 0o600, "restrictSocket makes the socket 0600");
  await removeLeftoverSocket(live);
  ok(fs.existsSync(live), "a socket that accepts is left alone");
  await new Promise((r) => server.close(r));
  await removeLeftoverSocket(path.join(scratch, "missing.sock"));
  ok(true, "a missing path is fine");
}

console.log("== the dropped-request text ==");
ok(/outcome is unknown/.test(BRIDGE_LOST_ERROR) && /never resend it unchecked/.test(BRIDGE_LOST_ERROR), "names the unknown outcome and warns against resending");
ok(/screenshot|read the page/.test(BRIDGE_LOST_ERROR), "tells the agent how to check first");
ok(!BRIDGE_LOST_ERROR.includes("\u2014"), "no em dash");

console.log(`\n${passes}/${passes + failures} passed`);
process.exit(failures ? 1 : 0);
