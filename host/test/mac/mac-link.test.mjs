// host/mac-link.js: where Familiar for Mac's helper and socket are, what can
// be said about it without starting it, and the MCP client that talks to it
// through the helper. A fake helper and a fake app socket stand in for the
// real ones; nothing here reaches the real app.

import fs from "node:fs";
import path from "node:path";
import { ok, section, finish, makeFakeHelper, newSock, fakeApp, SCRATCH, sleep } from "./_fake-mac.mjs";
import { findHelper, installedHelperPath, socketPath, socketPresent, darwinUserTempDir, macStatus, describeMacStatus, MacLink, MacError, NOT_AVAILABLE } from "../../mac-link.js";
import { checkMac } from "../../doctor.js";

section("socket path rules (fm_proto::paths::socket_path)");
{
  ok(socketPath({ FAMILIAR_MAC_SOCK: "/x/y.sock" }, "darwin", () => "/never") === "/x/y.sock", "FAMILIAR_MAC_SOCK wins");
  ok(socketPath({}, "darwin", () => "/var/folders/ab/T/") === "/var/folders/ab/T/familiar-mac/mac.sock", "else the confstr temp folder plus familiar-mac/mac.sock");
  ok(socketPath({ TMPDIR: "/some/tmp/" }, "darwin", () => "/var/folders/ab/T") === "/var/folders/ab/T/familiar-mac/mac.sock", "TMPDIR plays no part when confstr answers");
  ok(socketPath({ TMPDIR: "/some/tmp" }, "darwin", () => null) === "/some/tmp/familiar-mac/mac.sock", "TMPDIR only when confstr cannot be read (the app's own fallback)");
  ok(socketPath({}, "darwin", () => null) === "/tmp/familiar-mac/mac.sock", "then /tmp");
  ok(socketPath({}, "linux", () => "/x") === null, "off macOS without an override: none");
  const fake = (cmd, args) => (cmd === "/usr/bin/getconf" && args[0] === "DARWIN_USER_TEMP_DIR" ? "/var/folders/zz/abc/T/\n" : "");
  ok(darwinUserTempDir(fake) === "/var/folders/zz/abc/T/", "getconf DARWIN_USER_TEMP_DIR, trimmed");
  ok(darwinUserTempDir(() => "relative/path") === null && darwinUserTempDir(() => { throw new Error("no getconf"); }) === null, "an odd or failed answer gives null");
  if (process.platform === "darwin") {
    const real = darwinUserTempDir();
    ok(real === null || path.isAbsolute(real), "on this Mac it is an absolute folder (read only)");
  }
  const s = newSock();
  ok(socketPresent(s) === false && socketPresent(null) === false, "no socket: not present");
  fs.writeFileSync(s, "");
  ok(socketPresent(s) === false, "a plain file is not a socket");
  fs.rmSync(s);
}

section("where the helper is");
{
  const home = fs.mkdtempSync(path.join(SCRATCH, "home-"));
  const env = { HOME: home };
  ok(installedHelperPath(env) === path.join(home, "Applications", "Familiar for Mac.app", "Contents", "Helpers", "familiar-mac"), "~/Applications/Familiar for Mac.app/Contents/Helpers/familiar-mac");
  ok(findHelper(env, "darwin") === null, "not installed: null");
  const p = installedHelperPath(env);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, "#!/bin/sh\n");
  ok(findHelper(env, "darwin") === null, "there but not executable: null");
  fs.chmodSync(p, 0o755);
  ok(findHelper(env, "darwin") === p, "installed: its path");
  ok(findHelper(env, "linux") === null, "off macOS: null");
  const fake = makeFakeHelper();
  ok(findHelper({ ...env, FAMILIAR_MAC_HELPER: fake }, "linux") === fake, "FAMILIAR_MAC_HELPER names it (tests, dev builds)");
  ok(findHelper({ ...env, FAMILIAR_MAC_HELPER: path.join(SCRATCH, "missing") }, "darwin") === null, "a named helper that is missing: null, not the installed one");
}

section("macStatus: never starts the app");
{
  const helper = makeFakeHelper();
  const sock = newSock();
  const env = { ...process.env, FAMILIAR_MAC_HELPER: helper, FAMILIAR_MAC_SOCK: sock };
  const down = await macStatus({ env });
  ok(down.installed === true && down.running === false && down.socketPresent === false && /not running/.test(down.error || ""), `installed, not running (${JSON.stringify(down)})`);
  ok(/^Familiar for Mac: installed, not running/.test(describeMacStatus(down)), describeMacStatus(down));
  const app = await fakeApp(sock, (method) => (method === "familiar/status" ? { version: "0.5.0", grants: { accessibility: true, screen_recording: false } } : { error: { code: -32601, message: "no" } }));
  const up = await macStatus({ env });
  ok(up.running === true && up.version === "0.5.0" && up.grants.accessibility === true && up.grants.screen_recording === false && up.socketPresent === true, "running, with version and grants");
  ok(describeMacStatus(up) === "Familiar for Mac: running 0.5.0, Accessibility granted, Screen Recording not granted", describeMacStatus(up));
  ok(app.hellos[0].kind === "cli" && app.methods().join(",") === "familiar/status", "asked familiar/status as the command line does");
  const none = await macStatus({ env: { HOME: path.join(SCRATCH, "nobody") }, platform: "darwin" });
  ok(none.installed === false && none.running === false, "not installed");
  ok(/^Familiar for Mac: not installed \(optional/.test(describeMacStatus(none)), describeMacStatus(none));
  const garbled = await macStatus({ env, run: async () => ({ stdout: "not json" }) });
  ok(garbled.running === false && /did not print JSON/.test(garbled.error), "output that is not JSON is reported");
  await app.close();

  const row = await checkMac("/nowhere", async () => ({ installed: false, running: false }));
  ok(row.name === "Familiar for Mac" && row.ok === null && /not installed/.test(row.detail), "doctor: not installed is informational");
  const bad = await checkMac("/nowhere", async () => ({ installed: true, running: true, version: "0.5.0", grants: { accessibility: false, screen_recording: false } }));
  ok(bad.ok === false && /Accessibility NOT granted/.test(bad.detail) && /Grant Accessibility/.test(bad.hint), "doctor: running without Accessibility fails with a next step");
  const good = await checkMac("/nowhere", async () => ({ installed: true, running: true, version: "0.5.0", grants: { accessibility: true, screen_recording: true } }));
  ok(good.ok === true && good.hint === null, "doctor: running and granted is ok");
}

section("MacLink: an MCP session through the helper");
{
  const helper = makeFakeHelper();
  const sock = newSock();
  const env = { ...process.env, FAMILIAR_MAC_SOCK: sock };
  const app = await fakeApp(sock, (method, params) => {
    if (method === "tools/call" && params.name === "mac_context") return { content: [{ type: "text", text: "apps: Finder" }] };
    if (method === "familiar/browser/window") return { window: "w5102", dialogs: [] };
    if (method === "slow") return new Promise(() => {});
    return { error: { code: -32601, message: `method "${method}" is not supported` } };
  });
  const link = new MacLink({ helper, env, session: "browser-session-1", sessionName: "pi" });
  const r = await link.callTool("mac_context", {});
  ok(r && r.content[0].text === "apps: Finder", "tools/call relayed to the app and answered");
  ok(app.hellos.length === 1 && app.hellos[0].kind === "mcp", "one hello, as an MCP session");
  ok(app.hellos[0].env.FAMILIAR_SESSION === "browser-session-1" && app.hellos[0].env.FAMILIAR_SESSION_NAME === "pi", "the browser session's id and name reach the app, so both audits share them");
  const w = await link.request("familiar/browser/window", { tab: { tabId: 1 } });
  ok(w.window === "w5102", "a custom method");
  let err = null;
  try {
    await link.request("familiar/nope", {});
  } catch (e) {
    err = e;
  }
  ok(err instanceof MacError && err.kind === "unsupported" && err.code === -32601, "method not found: kind unsupported");
  err = null;
  try {
    await link.request("slow", {}, { timeoutMs: 200 });
  } catch (e) {
    err = e;
  }
  ok(err && /did not answer slow within/.test(err.message), "a request that gets no answer times out");
  const ac = new AbortController();
  const p = link.request("slow", {}, { signal: ac.signal });
  await sleep(50); // sent before it is cancelled
  ac.abort();
  err = null;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  await sleep(100);
  ok(err && err.kind === "cancelled", "cancelled by the caller");
  ok(app.requests.some((q) => q.method === "notifications/cancelled" && q.notification), "and the app hears notifications/cancelled");

  // The helper dies mid-call: the call fails, the next one starts it again.
  const dying = link.request("test/die", {});
  err = null;
  try {
    await dying;
  } catch (e) {
    err = e;
  }
  ok(err && /helper stopped \(exit 3\)/.test(err.message) && /may or may not have happened/.test(err.message), `a helper that exits fails the call plainly (${err && err.message})`);
  const again = await link.callTool("mac_context", {});
  ok(again.content[0].text === "apps: Finder" && app.hellos.length === 2, "the next call starts a new helper");
  link.close();
  await app.close();
}

section("MacLink: not installed, not running");
{
  const missing = new MacLink({ helper: null });
  let err = null;
  try {
    await missing.request("tools/call", {});
  } catch (e) {
    err = e;
  }
  ok(err && err.kind === "unavailable" && err.message.startsWith(NOT_AVAILABLE), `no helper: "${err && err.message}"`);
  const gone = new MacLink({ helper: path.join(SCRATCH, "no-such-helper") });
  err = null;
  try {
    await gone.request("tools/call", {});
  } catch (e) {
    err = e;
  }
  ok(err && err.kind === "unavailable" && err.message.startsWith(NOT_AVAILABLE) && /ENOENT/.test(err.message), `a helper path that does not exist: "${err && err.message}"`);
  const helper = makeFakeHelper();
  const link = new MacLink({ helper, env: { ...process.env, FAMILIAR_MAC_SOCK: newSock() } });
  const r = await link.callTool("mac_context", {});
  ok(r.isError === true && /app_not_running/.test(r.content[0].text), "app not running: the helper's own app_not_running result comes back");
  link.close();
}

finish();
