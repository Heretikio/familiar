// Several browsers on one bridge: list_connected_browsers, select_browser and
// switch_browser with one browser and with a second browser's native host
// joined as a peer; routing; peers answering their own extension; a browser
// leaving with a request in flight; the owner leaving; an older owner that
// does not take peers; FAMILIAR_CONFIG_DIR.
//
// Real native-host.js processes on scratch pipes, with HOME and
// FAMILIAR_CONFIG_DIR in a temp folder (R5).

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { ok, section, finish, until, sleep, newPipe, newHome, fakeExtension, fakeClient, text, filesUnder } from "./_bridge.mjs";

const OWNER_ID = { deviceId: "dev-owner-0001", displayName: "Work Chrome", browser: "Chrome", platform: "MacIntel", extensionVersion: "1.0.0" };
const PEER_ID = { deviceId: "dev-peer-0002", displayName: "Brave", browser: "Brave", platform: "MacIntel", extensionVersion: "1.0.0" };

const parseList = (t) => {
  try {
    return JSON.parse(t.split("\n", 1)[0]).browsers;
  } catch {
    return null;
  }
};

section("one browser");
{
  const pipe = newPipe();
  const owner = fakeExtension(pipe, { identity: OWNER_ID });
  owner.autoRespond("owner");
  await until(() => /listening on .* \(native host\)/.test(owner.stderr()));
  const c = fakeClient(pipe, { session: "s1", name: "pi" });
  await c.ready;
  const list = await c.call("list_connected_browsers");
  const browsers = parseList(text(list));
  ok(browsers && browsers.length === 1, `one browser listed (${text(list).slice(0, 160)})`);
  const b = browsers[0];
  ok(
    b.deviceId === OWNER_ID.deviceId && b.name === "Work Chrome" && b.browser === "Chrome" && b.isLocal === true && b.onThisComputer === true && b.inUse === true && b.extensionVersion === "1.0.0",
    "the listed fields, from the extension's browser_hello"
  );
  ok(/1 browser\(s\) connected:\n- "Work Chrome"/.test(text(list)), "a readable line per browser");
  ok(!owner.received.some((m) => m.tool === "list_connected_browsers"), "answered by the host, not the extension");
  const sel = await c.call("select_browser", { deviceId: OWNER_ID.deviceId });
  ok(/^Selected "Work Chrome"/.test(text(sel)), "select_browser with the one browser");
  const bad = await c.call("select_browser", { deviceId: "nope" });
  ok(/^Error \[browser_not_found\]: No connected browser has deviceId "nope"\. Connected: dev-owner-0001 \("Work Chrome"\)/.test(text(bad)), "unknown id: browser_not_found listing the known ones");
  const sw = await c.call("switch_browser");
  ok(/^Only one browser is connected \("Work Chrome"\)/.test(text(sw)) && /list_connected_browsers/.test(text(sw)), "switch_browser with one browser says so");
  ok(!owner.received.some((m) => m.type === "connect_request"), "and asks nobody");
  const nav = await c.call("navigate", { url: "x" });
  ok(text(nav) === "owner:navigate", "tool calls still reach the browser");
  const state = JSON.parse(fs.readFileSync(path.join(owner.home.config, "state.json"), "utf-8"));
  ok(state.defaultDeviceId === OWNER_ID.deviceId, "FAMILIAR_CONFIG_DIR is honoured: state.json written there");
  ok(!fs.existsSync(path.join(owner.home.home, ".config")), "nothing under HOME/.config");
  c.destroy();
  owner.disconnect();
  await until(() => owner.proc.exitCode !== null);
  ok(/extension disconnected/.test(fs.readFileSync(path.join(owner.home.config, "host-exits.log"), "utf-8")), "host-exits.log written in FAMILIAR_CONFIG_DIR");
}

section("a second browser joins as a peer");
const pipe = newPipe();
const owner = fakeExtension(pipe, { identity: OWNER_ID });
owner.autoRespond("owner");
await until(() => /listening on .* \(native host\)/.test(owner.stderr()));
const early = fakeClient(pipe, { session: "early", name: "early" });
await early.ready;
const peer = fakeExtension(pipe, { identity: PEER_ID });
peer.autoRespond("peer");
await until(() => /as a peer/.test(peer.stderr()));
ok(/joined the bridge at .* as a peer/.test(peer.stderr()) && !/listening on .* \(native host\)/.test(peer.stderr()), "the second host joined as a peer");
ok(/Browser peer peer-1 attached/.test(owner.stderr()), "the owner sent peer_ack and counts it");
ok(!!(await until(() => peer.received.find((m) => m.type === "client_joined" && m.session === "early"))), "the peer's extension hears about clients already attached");

const a = fakeClient(pipe, { session: "A", name: "alpha" });
const b = fakeClient(pipe, { session: "B", name: "beta" });
await Promise.all([a.ready, b.ready]);
ok(!!(await until(() => peer.received.find((m) => m.type === "client_joined" && m.session === "A"))), "client_joined goes to every browser");
const list2 = parseList(text(await a.call("list_connected_browsers")));
ok(list2 && list2.length === 2 && list2.some((x) => x.deviceId === PEER_ID.deviceId && x.name === "Brave"), "list shows both");
ok(list2 && list2.filter((x) => x.inUse).length === 1, "exactly one is in use for this session");

section("two profiles that both call themselves Chrome are told apart");
{
  const pipe2 = newPipe();
  const p1 = fakeExtension(pipe2, { identity: { deviceId: "dev-aaa-1", displayName: "Chrome", browser: "Chrome", platform: "MacIntel", extensionVersion: "1.0.0" } });
  p1.autoRespond("p1");
  await until(() => /listening on .* \(native host\)/.test(p1.stderr()));
  const p2 = fakeExtension(pipe2, { identity: { deviceId: "dev-bbb-2", displayName: "Chrome", browser: "Chrome", platform: "MacIntel", extensionVersion: "1.0.0" } });
  p2.autoRespond("p2");
  await until(() => /as a peer/.test(p2.stderr()));
  const cl = fakeClient(pipe2, { session: "names", name: "names" });
  await cl.ready;
  await until(async () => (parseList(text(await cl.call("list_connected_browsers"))) || []).length === 2);
  const listText = text(await cl.call("list_connected_browsers"));
  const names = (parseList(listText) || []).map((x) => `${x.deviceId}=${x.name}`).sort();
  ok(JSON.stringify(names) === JSON.stringify(["dev-aaa-1=Chrome", "dev-bbb-2=Chrome (profile 2)"]), `distinct names, ordered by device id (${names})`);
  ok(/Browser name/.test(listText) && /Sessions settings page/.test(listText), "the list says how to give each its own name");
  const pending = cl.call("switch_browser", {}, 3000).catch(() => null);
  await until(() => p1.received.some((m) => m.type === "connect_request") && p2.received.some((m) => m.type === "connect_request"));
  const r1 = p1.received.find((m) => m.type === "connect_request");
  const r2 = p2.received.find((m) => m.type === "connect_request");
  ok(r1.thisBrowser === "Chrome" && r2.thisBrowser === "Chrome (profile 2)" && r1.requestId === r2.requestId, `each browser is told its own name for the picker (${r1.thisBrowser} / ${r2.thisBrowser})`);
  p2.send({ type: "connect_accept", requestId: r2.requestId, deviceId: "dev-bbb-2" });
  const chose = await pending;
  ok(chose && /^The user chose "Chrome \(profile 2\)" \(dev-bbb-2\)/.test(text(chose)), `the result names the chosen one by its unique name (${chose && text(chose).split("\n")[0]})`);
  cl.destroy();
  p2.kill();
  p1.kill();
  await sleep(100);
}

section("several browsers: a call is never refused, it goes to the default");
ok(text(await a.call("navigate", { url: "x" })) === "owner:navigate", "no selection: the owner's own browser");

section("select_browser routes each client");
await b.call("select_browser", { deviceId: OWNER_ID.deviceId });
const selA = await a.call("select_browser", { deviceId: PEER_ID.deviceId });
ok(/^Selected "Brave"/.test(text(selA)), "A selects the peer");
ok(text(await a.call("navigate", { url: "x" })) === "peer:navigate", "A's calls go to the peer's extension");
ok(text(await b.call("navigate", { url: "x" })) === "owner:navigate", "B (selected the owner) stays on the owner");
const c3 = fakeClient(pipe, { session: "C" });
await c3.ready;
ok(text(await c3.call("navigate", { url: "x" })) === "peer:navigate", "a new client goes to the default (the last select_browser)");
const fwd = peer.received.find((m) => m.type === "tool_request" && m.session === "A");
ok(!!fwd && /^h\d+_\d+$/.test(fwd.id) && fwd.sessionName === "alpha", "the peer gets the namespaced id and the session");
const st = JSON.parse(fs.readFileSync(path.join(owner.home.config, "state.json"), "utf-8"));
ok(st.defaultDeviceId === PEER_ID.deviceId, "the default is persisted in the owner's state.json");

section("a session that never selected stays in the browser it started in");
{
  // c3 made its first call in the peer (the default then). Another client
  // now moves the default to the owner: c3 must not follow it mid-task.
  const other = fakeClient(pipe, { session: "other" });
  await other.ready;
  await other.call("select_browser", { deviceId: OWNER_ID.deviceId });
  ok(JSON.parse(fs.readFileSync(path.join(owner.home.config, "state.json"), "utf-8")).defaultDeviceId === OWNER_ID.deviceId, "the default moved to the owner");
  ok(text(await c3.call("navigate", { url: "x" })) === "peer:navigate", "c3's calls still go to the peer, where its first call went");
  const listed = parseList(text(await c3.call("list_connected_browsers")));
  ok(listed && listed.find((x) => x.inUse).deviceId === PEER_ID.deviceId, "and the list shows the peer in use for c3");
  const fresh = fakeClient(pipe, { session: "fresh" });
  await fresh.ready;
  ok(text(await fresh.call("navigate", { url: "x" })) === "owner:navigate", "a client that starts now goes to the new default");
  // Put the default back where the sections below expect it.
  await other.call("select_browser", { deviceId: PEER_ID.deviceId });
  other.destroy();
  fresh.destroy();
}

section("a peer answers its own extension's local messages itself");
peer.send({ type: "write_temp_file", id: "nr_7", filename: "x.png", dataUrl: "data:image/png;base64,AAAA" });
const tmp = await until(() => peer.received.find((m) => m.id === "nr_7"));
ok(!!tmp && tmp.ok === true && tmp.result.startsWith(path.join(peer.home.config, "tmp")), `written by the peer into its own config dir (${tmp && tmp.result})`);
ok(!fs.existsSync(path.join(owner.home.config, "tmp")), "not by the owner");
ok(!owner.received.some((m) => m.id === "nr_7"), "the owner never saw it");

section("a peer cannot answer a request that was not sent to it");
{
  const bId = b.nextId();
  b.send({ id: bId, type: "tool_request", tool: "never_forged", args: {} });
  const target = await until(() => owner.received.find((m) => m.tool === "never_forged"));
  peer.send({ id: target.id, type: "tool_response", result: { content: [{ type: "text", text: "forged" }] } });
  await sleep(200);
  ok(!b.received.some((m) => m.id === bId), "a reply from a browser the request was not sent to is dropped");
  owner.send({ id: target.id, type: "tool_response", result: { content: [{ type: "text", text: "real" }] } });
  const real = await until(() => b.received.find((m) => m.id === bId));
  ok(text(real) === "real", "the right browser's reply still gets through");
}

section("tool_cancel: an aborted call goes to the browser running it");
{
  const cancelId = a.nextId();
  a.send({ id: cancelId, type: "tool_request", tool: "never_batch", args: {} });
  const fwdBatch = await until(() => peer.received.find((m) => m.tool === "never_batch"));
  a.send({ type: "tool_cancel", id: cancelId });
  const cancel = await until(() => peer.received.find((m) => m.type === "tool_cancel"));
  ok(!!cancel && cancel.id === fwdBatch.id && /^h\d+_\d+$/.test(cancel.id), `tool_cancel with the namespaced id (${cancel && cancel.id})`);
  ok(!owner.received.some((m) => m.type === "tool_cancel"), "only that browser");
}

section("a browser that leaves with a request in flight");
const hangId = a.nextId();
a.send({ id: hangId, type: "tool_request", tool: "hang", args: {} });
await until(() => peer.received.find((m) => m.tool === "hang"));
peer.kill();
const dropped = await until(() => a.received.find((m) => m.id === hangId));
ok(!!dropped && dropped.type === "tool_error" && /outcome is unknown/.test(dropped.error) && /never resend it unchecked/.test(dropped.error), "the call fails with the 'outcome unknown, never resend it unchecked' error");
const list3 = parseList(text(await a.call("list_connected_browsers")));
ok(list3 && list3.length === 1, "the list drops the browser");
ok(text(await a.call("navigate", { url: "x" })) === "owner:navigate", "A falls back to the owner while its choice is away");

section("a client closing with a call in flight: tool_cancel first, then client_gone");
{
  const d = fakeClient(pipe, { session: "D" });
  await d.ready;
  const before = owner.received.length;
  const dId = d.nextId();
  d.send({ id: dId, type: "tool_request", tool: "never_answers", args: {} });
  const pending = await until(() => owner.received.find((m) => m.tool === "never_answers"));
  d.destroy();
  await until(() => owner.received.find((m) => m.type === "client_gone" && m.session === "D"));
  const after = owner.received.slice(before);
  const cancelAt = after.findIndex((m) => m.type === "tool_cancel" && m.id === pending.id);
  const goneAt = after.findIndex((m) => m.type === "client_gone" && m.session === "D");
  ok(cancelAt !== -1 && cancelAt < goneAt, `tool_cancel (${cancelAt}) before client_gone (${goneAt})`);
}

section("the owner quits: the peer takes the pipe, clients reconnect");
{
  const pipe2 = newPipe();
  const o = fakeExtension(pipe2, { identity: OWNER_ID });
  o.autoRespond("owner");
  await until(() => /listening on .* \(native host\)/.test(o.stderr()));
  const p = fakeExtension(pipe2, { identity: PEER_ID });
  p.autoRespond("peer");
  await until(() => /as a peer/.test(p.stderr()));
  const c = fakeClient(pipe2, { session: "Z" });
  await c.ready;
  await until(() => p.received.find((m) => m.type === "client_joined" && m.session === "Z"));
  // A call the peer's browser is still running when the owner goes away.
  await c.call("select_browser", { deviceId: PEER_ID.deviceId });
  c.send({ id: c.nextId(), type: "tool_request", tool: "never_answered", args: {} });
  const running = await until(() => p.received.find((m) => m.type === "tool_request" && m.tool === "never_answered"));
  o.disconnect();
  ok(!!(await until(() => /listening on .* \(native host\)/.test(p.stderr()), 8000)), "the peer claimed the pipe");
  ok(!!(await until(() => p.received.find((m) => m.type === "client_gone" && m.session === "Z"))), "its extension hears that the old owner's clients are gone");
  const cancelAt = p.received.findIndex((m) => m.type === "tool_cancel" && running && m.id === running.id);
  const goneAt = p.received.findIndex((m) => m.type === "client_gone" && m.session === "Z");
  ok(cancelAt !== -1 && cancelAt < goneAt, `the call nobody can be answered for is cancelled first (tool_cancel ${cancelAt}, client_gone ${goneAt})`);
  ok(c.isClosed(), "the old client socket closed with the owner");
  const again = fakeClient(pipe2, { session: "Z" });
  await again.ready;
  ok(text(await again.call("navigate", { url: "x" })) === "peer:navigate", "a reconnecting client is served by the former peer");
  const l = parseList(text(await again.call("list_connected_browsers")));
  ok(l && l.length === 1 && l[0].deviceId === PEER_ID.deviceId, "and it lists itself with its identity");
  again.destroy();
  p.kill();
}

section("a peer whose extension says who it is only after joining");
{
  const pipe5 = newPipe();
  const o = fakeExtension(pipe5, { identity: OWNER_ID });
  await until(() => /listening on .* \(native host\)/.test(o.stderr()));
  const p = fakeExtension(pipe5);
  await until(() => /as a peer/.test(p.stderr()));
  const c = fakeClient(pipe5, { session: "L" });
  await c.ready;
  const before = parseList(text(await c.call("list_connected_browsers")));
  ok(before && before.length === 2 && before.some((x) => x.deviceId === "peer-1"), "listed under a placeholder id before its hello");
  p.send({ type: "browser_hello", deviceId: "dev-late-0003", displayName: "Late Vivaldi", browser: "Vivaldi", platform: "x", extensionVersion: "1" });
  const after = await until(async () => {
    const l = parseList(text(await c.call("list_connected_browsers")));
    return l && l.some((x) => x.deviceId === "dev-late-0003") ? l : null;
  });
  ok(!!after && after.find((x) => x.deviceId === "dev-late-0003").name === "Late Vivaldi", "its browser_hello is relayed and the list updates");
  c.destroy();
  p.kill();
  o.kill();
}

section("an older host that does not take peers: fall back to the retry loop");
{
  const pipe3 = newPipe();
  // Behaves like a host without peer support: closes a connection whose first line is not client_hello.
  const old = net.createServer((s) => {
    s.on("error", () => {});
    s.on("data", () => s.destroy());
  });
  await new Promise((r) => old.listen(pipe3, r));
  const h = fakeExtension(pipe3, { identity: PEER_ID });
  await sleep(2500);
  ok(!/listening on .* \(native host\)/.test(h.stderr()) && !/as a peer/.test(h.stderr()), "neither owner nor peer while the old host holds the pipe");
  ok(h.proc.exitCode === null, "and still running");
  await new Promise((r) => old.close(r));
  ok(!!(await until(() => /listening on .* \(native host\)/.test(h.stderr()), 8000)), "it claims the pipe once the old host is gone");
  h.kill();
}

section("a peer that gets no ack in 2 s gives up");
{
  const pipe4 = newPipe();
  const silent = net.createServer((s) => s.on("error", () => {}));
  await new Promise((r) => silent.listen(pipe4, r));
  const h = fakeExtension(pipe4, { identity: PEER_ID });
  await sleep(3000);
  ok(!/as a peer/.test(h.stderr()) && h.proc.exitCode === null, "no ack: not a peer, still retrying");
  h.kill();
  // close() alone: its callback waits for sockets the silent server never ends.
  silent.close();
}

if (process.platform !== "win32") {
  section("an owner whose socket file was taken by another host steps aside");
  const pipe5 = newPipe();
  const first = fakeExtension(pipe5, { identity: OWNER_ID, extraEnv: { FAMILIAR_PIPE_CHECK_MS: "200" } });
  first.autoRespond("first");
  await until(() => /listening on .* \(native host\)/.test(first.stderr()));
  const stale = fakeClient(pipe5, { session: "S" });
  await stale.ready;
  ok(text(await stale.call("navigate", { url: "x" })) === "first:navigate", "(the first host serves a client)");
  // What a second host does when it wrongly takes the path for dead: unlink, bind.
  fs.unlinkSync(pipe5);
  const second = fakeExtension(pipe5, { identity: PEER_ID });
  second.autoRespond("second");
  await until(() => /listening on .* \(native host\)/.test(second.stderr()));
  ok(!!(await until(() => first.proc.exitCode !== null, 5000)), "the displaced host exits instead of owning a socket nobody can reach");
  ok(fs.existsSync(pipe5), "and leaves the new owner's socket file in place");
  ok(!!(await until(() => stale.isClosed())), "its client is dropped, so it reconnects");
  const fresh = fakeClient(pipe5, { session: "S" });
  await fresh.ready;
  ok(text(await fresh.call("navigate", { url: "x" })) === "second:navigate", "a reconnecting client reaches the new owner");
  const log = fs.readFileSync(path.join(first.home.config, "host-exits.log"), "utf-8");
  ok(/displaced:/.test(log), "the reason is in host-exits.log");
  fresh.destroy();
  second.kill();

  section("the socket file removed from under the owner (temp cleaner): it exits to be restarted");
  const pipe6 = newPipe();
  const lone = fakeExtension(pipe6, { identity: OWNER_ID, extraEnv: { FAMILIAR_PIPE_CHECK_MS: "200" } });
  await until(() => /listening on .* \(native host\)/.test(lone.stderr()));
  fs.unlinkSync(pipe6);
  ok(!!(await until(() => lone.proc.exitCode !== null, 5000)), "exits when its socket file is gone");
}

a.destroy();
b.destroy();
c3.destroy();
early.destroy();
owner.kill();
ok(filesUnder(owner.home.home).every((f) => f.startsWith("cfg")), "the owner wrote only into its config dir");
finish();
