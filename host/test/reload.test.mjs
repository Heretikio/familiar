#!/usr/bin/env node
// doctor --reload end to end through a real native host: the request reaches
// the extension as reload_extension (not as a tool), the reload_ack comes back
// to doctor, and doctor waits until a browser answers get_config again and
// compares its build with the checkout. Also: no confirmation gives a clear
// failure with a next step, and build-files.json lists every extension file.
//
// Run: node host/test/reload.test.mjs

import { ok, section, finish, until, sleep, newPipe, fakeExtension } from "./sessions/_bridge.mjs";
import { requestReload, reloadExtension } from "../doctor.js";
import { localBuild, listExtensionFiles, readList, readStamp } from "../build-list.js";

const expected = await localBuild();

section("build-files.json covers the extension folder");
ok(JSON.stringify(listExtensionFiles()) === JSON.stringify(readList()), "up to date (run node host/build-list.js after adding or removing a file)");
ok(readStamp() === expected, `the build stamp in familiar/build-id.js matches the files (${readStamp()} vs ${expected}; run node host/build-list.js after any change to the extension)`);
ok(/^[0-9a-f]{12}$/.test(expected), `a 12-character build id (${expected})`);

section("a reload through the bridge");
{
  const pipe = newPipe();
  let ext = fakeExtension(pipe);
  const seen = [];
  const answerAs = (e, build) =>
    e.onMessage((m) => {
      seen.push(m);
      if (m.type === "reload_extension") {
        e.send({ id: m.id, type: "reload_ack", result: { reloading: true, version: "1.0.0", build: "oldbuild0000" } });
        // The browser restarts the extension, which starts a new native host.
        setTimeout(() => {
          e.disconnect();
          ext = fakeExtension(pipe);
          answerAs(ext, expected);
        }, 100);
      }
      if (m.type === "tool_request" && m.tool === "get_config") {
        e.send({ id: m.id, type: "tool_response", result: { content: [{ type: "text", text: JSON.stringify({ build: { version: "1.0.0", build } }) }] } });
      }
      if (m.type === "tool_request" && m.tool === "list_connected_browsers") {
        e.send({ id: m.id, type: "tool_response", result: { content: [{ type: "text", text: '{"browsers":[]}' }] } });
      }
    });
  answerAs(ext, "oldbuild0000");
  await until(() => /listening on .* \(native host\)/.test(ext.stderr()));
  const r = await reloadExtension({ pipe, waitMs: 20000, pollMs: 300 });
  const req = seen.find((m) => m.type === "reload_extension");
  ok(!!req && !("tool" in req) && /^h\d+_doctor-reload$/.test(req.id), `the extension got reload_extension, not a tool request (${JSON.stringify(req)})`);
  ok(r.ok && r.before.build === "oldbuild0000", `the old build was confirmed (${JSON.stringify(r.before)})`);
  ok(r.after && r.after.build === expected && r.matches === true, `the new build answered and matches the checkout (${JSON.stringify(r.after)})`);
  ext.kill();
}

section("every connected browser is reloaded, the bridge owner last");
{
  const pipe = newPipe();
  const order = [];
  const browsersNow = new Map();
  // A fake browser that says hello with its build and, on reload_extension,
  // acknowledges, drops its host and comes back with the new build.
  const start = (deviceId, name, build) => {
    const e = fakeExtension(pipe, { identity: { deviceId, displayName: name, browser: "Chrome", platform: "MacIntel", extensionVersion: "1.0.0", build } });
    browsersNow.set(deviceId, e);
    e.onMessage((m) => {
      if (m.type === "reload_extension") {
        order.push(deviceId);
        e.send({ id: m.id, type: "reload_ack", result: { reloading: true, version: "1.0.0", build } });
        setTimeout(() => {
          e.disconnect();
          setTimeout(() => start(deviceId, name, expected), 300);
        }, 100);
      }
      if (m.type === "tool_request" && m.tool === "get_config") {
        e.send({ id: m.id, type: "tool_response", result: { content: [{ type: "text", text: JSON.stringify({ build: { version: "1.0.0", build } }) }] } });
      }
    });
    return e;
  };
  const owner = start("dev-owner-a", "Chrome work", "oldbuilda000");
  await until(() => /listening on .* \(native host\)/.test(owner.stderr()));
  const peer = start("dev-peer-b", "Chrome home", "oldbuildb000");
  await until(() => /as a peer/.test(peer.stderr()));
  await sleep(300);
  const r = await reloadExtension({ pipe, waitMs: 20000, pollMs: 300 });
  ok(r.browsers.length === 2 && JSON.stringify(order) === JSON.stringify(["dev-peer-b", "dev-owner-a"]), `both reloaded, the owner last (${order})`);
  const by = (id) => r.browsers.find((x) => x.deviceId === id);
  ok(by("dev-owner-a").before.build === "oldbuilda000" && by("dev-peer-b").before.build === "oldbuildb000", "each browser's before build");
  ok(r.ok && by("dev-owner-a").after.build === expected && by("dev-peer-b").after.build === expected && r.matches === true, `each came back with the checkout's build (${JSON.stringify(r.browsers.map((x) => [x.name, x.after]))})`);
  const { renderReloadForTest } = await import("../doctor.js");
  const text = renderReloadForTest(r);
  ok(/Chrome home \(dev-peer-b\): before version 1\.0\.0 build oldbuildb000, now version 1\.0\.0 build /.test(text) && /Chrome work \(dev-owner-a\): before/.test(text), `one line per browser with name, before and after (${text.split("\n").slice(2, 4).join(" / ")})`);
  for (const e of browsersNow.values()) e.kill();
  await sleep(200);
}

section("an owner whose host restarts, older hosts and an older peer (scripted bridge)");
{
  const { BRIDGE_LOST_ERROR } = await import("../endpoint.js");
  const A = { deviceId: "dev-a", name: "Chrome", ownsBridge: true, extensionVersion: "1.0.0", build: "unknown" };
  const B = { deviceId: "dev-b", name: "Chrome (profile 2)", ownsBridge: false, extensionVersion: "1.0.0", build: "unknown" };
  const C = { deviceId: "dev-c", name: "Chrome (profile 3)", ownsBridge: false, extensionVersion: "1.0.0", build: "unknown" };
  // The lists the bridge gives while the owner's host restarts: down, then
  // only the peers, then everyone again. No hello times, no builds (old hosts).
  const lists = [[A, B, C], null, [B, C], [B, C], [A, B, C]];
  let n = 0;
  const ask = async () => {
    const l = lists[Math.min(n++, lists.length - 1)];
    return l ? { answered: true, browsers: l, build: null } : { answered: false, error: "ENOENT", browsers: null };
  };
  const reload = async (_pipe, _ms, deviceId) =>
    deviceId === "dev-b" ? { ok: false, error: BRIDGE_LOST_ERROR } : deviceId === "dev-c" ? { ok: false, error: "the extension did not confirm within 15 s" } : { ok: true, ack: { version: "1.0.0", build: "olda" } };
  const r = await reloadExtension({ pipe: "unused", ask, reload, waitMs: 3000, pollMs: 10 });
  const by = (id) => r.browsers.find((x) => x.deviceId === id);
  ok(by("dev-a").ok === true && by("dev-a").after, "the owner, missing while its host restarted and listed again, counts as back");
  ok(by("dev-b").ok === false && /reload it once by hand on chrome:\/\/extensions/.test(by("dev-b").error) && !/screenshot|read the page/.test(by("dev-b").error), `a peer whose link closed and never left: told to reload by hand, in doctor's words (${by("dev-b").error})`);
  ok(by("dev-c").ok === false && /older Familiar code/.test(by("dev-c").error), "a peer that does not know the request: the same advice");
  const { renderReloadForTest } = await import("../doctor.js");
  const text = renderReloadForTest(r);
  ok(!/screenshot|read the page|outcome is unknown/.test(text), "the report has no tool-call wording");
  ok(/Chrome \(dev-a\): before .*olda, now .*\(the bridge did not report its build/.test(text), `an unknown build after is said plainly (${text.split("\n").find((l) => /dev-a/.test(l))})`);

  // A peer whose answer was lost but which did reload (it left the list and came back).
  let m = 0;
  const lists2 = [[A, B], [A], [A, B]];
  const ask2 = async () => ({ answered: true, browsers: lists2[Math.min(m++, lists2.length - 1)], build: null });
  const reload2 = async (_p, _ms, deviceId) => (deviceId === "dev-b" ? { ok: false, error: BRIDGE_LOST_ERROR } : { ok: true, ack: { build: "x" } });
  const r2 = await reloadExtension({ pipe: "unused", ask: ask2, reload: reload2, waitMs: 3000, pollMs: 10 });
  const b2 = r2.browsers.find((x) => x.deviceId === "dev-b");
  ok(b2.ok === true && /its answer was lost when it went down, but it came back/.test(b2.note), "a lost answer from a peer that came back is fine, and noted");
}

section("a reloaded owner the list never shows coming back is asked itself");
{
  // The host that took over the bridge keeps no hello times or builds, and
  // the owner never dropped out of a list doctor saw.
  const O = { deviceId: "dev-o", name: "Chrome", ownsBridge: true, inUse: true, extensionVersion: "1.0.0", build: "unknown" };
  const ask = async () => ({ answered: true, browsers: [O], build: null });
  const reload = async () => ({ ok: true, ack: { version: "1.0.0", build: "oldbuild" } });
  const restored = [];
  const r = await reloadExtension({
    pipe: "unused", ask, reload, waitMs: 1600, pollMs: 50,
    buildOfDevice: async (_p, id) => (id === "dev-o" ? { version: "1.0.0", build: expected } : null),
    restore: async (_p, id) => restored.push(id)
  });
  // (one browser without hello times is checked through get_config as before; make it two)
  ok(r.browsers.length === 1, "one browser");
  const P = { deviceId: "dev-p", name: "Chrome (profile 2)", ownsBridge: false, inUse: false, extensionVersion: "1.0.0", build: "unknown" };
  const ask2 = async () => ({ answered: true, browsers: [P, O], build: null });
  const asked = [];
  const r2 = await reloadExtension({
    pipe: "unused", ask: ask2, reload, waitMs: 1600, pollMs: 50,
    buildOfDevice: async (_p, id) => (asked.push(id), id === "dev-o" ? { version: "1.0.0", build: expected } : { version: "1.0.0", build: "oldbuild" }),
    restore: async (_p, id) => restored.push(id)
  });
  const o = r2.browsers.find((x) => x.deviceId === "dev-o");
  const p2 = r2.browsers.find((x) => x.deviceId === "dev-p");
  ok(o.ok === true && o.after.build === expected, `the owner, asked itself, is back on the new build (${JSON.stringify(o.after)})`);
  ok(p2.ok === false && /did not come back/.test(p2.error), "one still on the old build is not counted as back");
  ok(asked.includes("dev-o") && asked.includes("dev-p") && restored.at(-1) === "dev-o", "each was asked, and the default browser put back afterwards");
}

section("Firefox is compared with the dist/firefox build, Chrome with the extension folder");
{
  const fx = "f0f0f0f0f0f0";
  const C = { deviceId: "dev-c", name: "Chrome", browser: "Chrome", ownsBridge: true, inUse: true, extensionVersion: "1.0.0", build: "oldc", connectedAt: 1 };
  const F = { deviceId: "dev-f", name: "Firefox", browser: "Firefox", ownsBridge: false, inUse: false, extensionVersion: "1.0.0", build: "oldf", connectedAt: 1 };
  let n = 0;
  const ask = async () => (n++ === 0 ? { answered: true, browsers: [C, F], build: null } : { answered: true, browsers: [{ ...C, build: expected, connectedAt: Date.now() + 1000 }, { ...F, build: fx, connectedAt: Date.now() + 1000 }], build: null });
  const reload = async () => ({ ok: true, ack: { version: "1.0.0" } });
  const r = await reloadExtension({ pipe: "unused", ask, reload, waitMs: 3000, pollMs: 10, firefoxBuildId: async () => fx });
  ok(r.ok && r.matches === true && r.browsers.every((x) => x.matches === true), `both match their own build (${JSON.stringify(r.browsers.map((x) => [x.name, x.after && x.after.build, x.expected]))})`);
  const { renderReloadForTest } = await import("../doctor.js");
  const text = renderReloadForTest(r);
  ok(!/\[FAIL\]/.test(text) && text.includes(`every browser runs this checkout's build (Firefox ${fx}, Chrome ${expected})`), `no false FAIL for Firefox (${text.split("\n").slice(2).join(" / ")})`);
  let m = 0;
  const askOld = async () => (m++ === 0 ? { answered: true, browsers: [C, F], build: null } : { answered: true, browsers: [{ ...C, build: expected, connectedAt: Date.now() + 1000 }, { ...F, build: "abcabcabcabc", connectedAt: Date.now() + 1000 }], build: null });
  const r2 = await reloadExtension({ pipe: "unused", ask: askOld, reload, waitMs: 3000, pollMs: 10, firefoxBuildId: async () => fx });
  const text2 = renderReloadForTest(r2);
  ok(r2.matches === false && /\[FAIL\] Firefox .*not this checkout's f0f0f0f0f0f0/.test(text2) && /firefox\/build\.sh/.test(text2), `Firefox on another build is still caught, with the build.sh step (${text2.split("\n").filter((l) => /FAIL|Next/.test(l)).join(" / ")})`);
}

section("an extension that does not know the request");
{
  const pipe = newPipe();
  const ext = fakeExtension(pipe);
  await until(() => /listening on .* \(native host\)/.test(ext.stderr()));
  const r = await requestReload(pipe, 1500);
  ok(!r.ok && /did not confirm/.test(r.error), `no confirmation is a failure (${r.error})`);
  ext.kill();
  await sleep(100);
}

section("the host answers each heartbeat");
{
  // The worker drops a port whose host answered heartbeats and then went
  // quiet, so the host must keep answering them.
  const pipe = newPipe();
  const ext = fakeExtension(pipe);
  await until(() => /listening on .* \(native host\)/.test(ext.stderr()));
  ext.send({ type: "heartbeat", t: 12345 });
  await until(() => ext.received.some((m) => m.type === "heartbeat_ack"));
  const ack = ext.received.find((m) => m.type === "heartbeat_ack");
  ok(ack && ack.t === 12345, `heartbeat_ack with the same t (${JSON.stringify(ack)})`);
  ext.kill();
  await sleep(100);
}

section("the silence watchdog does not count the computer's sleep");
if (process.platform !== "win32") {
  // A host whose own timers stopped (here SIGSTOP stands in for system
  // sleep) must not take the time asleep for an extension that went silent.
  const env = { FAMILIAR_WATCHDOG_EVERY_MS: "100", FAMILIAR_SILENCE_LIMIT_MS: "600" };
  const pipe = newPipe();
  const ext = fakeExtension(pipe, { extraEnv: env });
  await until(() => /listening on .* \(native host\)/.test(ext.stderr()));
  ext.send({ type: "heartbeat", t: 1 });
  ext.send({ type: "heartbeat", t: 2 });
  await sleep(150);
  ext.proc.kill("SIGSTOP");
  await sleep(1500);
  ext.proc.kill("SIGCONT");
  await sleep(200);
  ok(ext.proc.exitCode === null && ext.proc.signalCode === null, "after 1.5 s stopped, the host is still running");
  ext.send({ type: "heartbeat", t: 3 });
  await sleep(300);
  ok(ext.proc.exitCode === null, "and keeps running once the extension is heard again");
  // A real silence while the host runs still ends it.
  await until(() => ext.proc.exitCode !== null, 3000);
  ok(ext.proc.exitCode !== null && /watchdog: no message from the extension/.test(ext.stderr()), "a real silence of more than 600 ms still ends it");
  await sleep(100);
}

section("nothing on the pipe");
{
  const r = await reloadExtension({ pipe: newPipe(), waitMs: 1000 });
  ok(!r.ok && /not confirmed/.test(r.error) && /Start the browser/.test(r.hint), `says what to do (${r.error} / ${r.hint})`);
}

finish();
