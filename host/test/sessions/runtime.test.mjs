// switch_browser with two browsers, and the MCP server side: client cancel
// through the real tool-runtime.js, the "not connected" text, the
// list_connected_browsers fallback, FAMILIAR_TOOLS / FAMILIAR_HIDE_TOOLS, schemas.
//
// Every process gets a scratch FAMILIAR_PIPE, HOME and FAMILIAR_CONFIG_DIR (R5). No
// MCP server is started: the filter is tested as a function.

import fs from "node:fs";
import path from "node:path";
import { ok, section, finish, until, newPipe, newHome, fakeExtension, fakeClient, text, runNode, lastJson, safeEnv, SCRATCH } from "./_bridge.mjs";

const OWNER_ID = { deviceId: "dev-owner-0001", displayName: "Work Chrome", browser: "Chrome", platform: "MacIntel", extensionVersion: "1.0.0" };
const PEER_ID = { deviceId: "dev-peer-0002", displayName: "Brave", browser: "Brave", platform: "MacIntel", extensionVersion: "1.0.0" };

section("switch_browser with two browsers: the first accept selects");
{
  const pipe = newPipe();
  const owner = fakeExtension(pipe, { identity: OWNER_ID });
  owner.autoRespond("owner");
  await until(() => /listening on .* \(native host\)/.test(owner.stderr()));
  const peer = fakeExtension(pipe, { identity: PEER_ID });
  peer.autoRespond("peer");
  await until(() => /as a peer/.test(peer.stderr()));
  const c = fakeClient(pipe, { session: "S", name: "pi" });
  await c.ready;
  const id = c.nextId();
  c.send({ id, type: "tool_request", tool: "switch_browser", args: {} });
  const reqO = await until(() => owner.received.find((m) => m.type === "connect_request"));
  const reqP = await until(() => peer.received.find((m) => m.type === "connect_request"));
  ok(!!reqO && !!reqP && reqO.requestId === reqP.requestId && reqO.sessionName === "pi", "every browser gets connect_request with the session name");
  peer.send({ type: "connect_accept", requestId: reqP.requestId, deviceId: PEER_ID.deviceId });
  const reply = await until(() => c.received.find((m) => m.id === id));
  ok(/^The user chose "Brave" \(dev-peer-0002\) in the "Use this browser\?" window that opened in each browser\./.test(text(reply)), `the accepting browser is selected, and the result names the window (${text(reply).split("\n")[0]})`);
  ok(!!(await until(() => owner.received.find((m) => m.type === "connect_closed" && m.requestId === reqO.requestId))), "the other browser is told to clear its prompt");
  ok(text(await c.call("navigate", { url: "x" })) === "peer:navigate", "calls now go to the chosen browser");

  section("a browser cannot accept in another browser's name");
  const id2 = c.nextId();
  c.send({ id: id2, type: "tool_request", tool: "switch_browser", args: {} });
  const r2 = await until(() => owner.received.filter((m) => m.type === "connect_request")[1]);
  // The peer claims the owner's device id: the host records who actually answered.
  owner.send({ type: "connect_accept", requestId: r2.requestId, deviceId: PEER_ID.deviceId });
  const reply2 = await until(() => c.received.find((m) => m.id === id2));
  ok(/^The user chose "Work Chrome" \(dev-owner-0001\)/.test(text(reply2)), "the browser that answered is the one selected, whatever id it claims");
  c.destroy();
  peer.kill();
  owner.kill();
}

section("switch_browser with two browsers: nobody answers");
{
  const pipe = newPipe();
  const owner = fakeExtension(pipe, { identity: OWNER_ID, extraEnv: { FAMILIAR_SWITCH_WAIT_MS: "1200" } });
  await until(() => /listening on .* \(native host\)/.test(owner.stderr()));
  const peer = fakeExtension(pipe, { identity: PEER_ID });
  await until(() => /as a peer/.test(peer.stderr()));
  const c = fakeClient(pipe, { session: "S" });
  await c.ready;
  const r = await c.call("switch_browser", {}, 6000);
  ok(/^A small window titled "Use this browser\?" opened in each of the 2 connected browsers \(with a notification where they show\), but nobody chose one within 1 s\. The browsers:/.test(text(r)) && /select_browser/.test(text(r)), `timeout: says the window opened, the list and a pointer to select_browser (${text(r).split("\n")[0]})`);
  ok(/dev-owner-0001/.test(text(r)) && /dev-peer-0002/.test(text(r)), "both device ids listed");
  c.destroy();
  peer.kill();
  owner.kill();
}

section("client cancel through the real tool-runtime.js");
{
  const pipe = newPipe();
  const owner = fakeExtension(pipe, { identity: OWNER_ID });
  await until(() => /listening on .* \(native host\)/.test(owner.stderr()));
  const home = newHome("rt");
  const res = runNode(
    `
    const rt = await import("./tool-runtime.js");
    await rt.init();
    await new Promise((r) => setTimeout(r, 300));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 400);
    const r = await rt.callTool("never_runtime", {}, { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 200));
    console.log(JSON.stringify({ text: r.content[0].text }));
    process.exit(0);
  `,
    safeEnv(pipe, home, { FAMILIAR_SESSION: "rt-session" })
  );
  const out = lastJson(res.out);
  ok(out && out.text === "Error: cancelled by the client", `the call ends as cancelled (${res.out.slice(-200)} ${res.err.slice(-200)})`);
  const req = await until(() => owner.received.find((m) => m.tool === "never_runtime"));
  const cancel = await until(() => owner.received.find((m) => m.type === "tool_cancel"));
  ok(!!req && req.session === "rt-session", "the request reached the browser with the session");
  ok(!!cancel && cancel.id === req.id, `the browser got tool_cancel with the namespaced id (${cancel && cancel.id})`);
  owner.kill();
}

section("a call that times out is cancelled in the browser too");
{
  const pipe = newPipe();
  const owner = fakeExtension(pipe, { identity: OWNER_ID });
  await until(() => /listening on .* \(native host\)/.test(owner.stderr()));
  // A fixture module gives one tool a short time limit (the real ones are 60 s and more).
  const mods = path.join(SCRATCH, "timeout-mods");
  fs.mkdirSync(path.join(mods, "tools"), { recursive: true });
  fs.writeFileSync(path.join(mods, "tools", "short.js"), "export const timeouts = { never_short: 400 };\n");
  const res = runNode(
    `
    const rt = await import("./tool-runtime.js");
    await rt.init();
    await new Promise((r) => setTimeout(r, 300));
    const r = await rt.callTool("never_short", {});
    await new Promise((r) => setTimeout(r, 200));
    console.log(JSON.stringify({ text: r.content[0].text }));
    process.exit(0);
  `,
    safeEnv(pipe, newHome("to"), { FAMILIAR_TEST_MODULES: mods })
  );
  const out = lastJson(res.out);
  ok(out && /^Error: Tool request timed out/.test(out.text), `the call ends as timed out (${res.out.slice(-200)} ${res.err.slice(-200)})`);
  const req = await until(() => owner.received.find((m) => m.tool === "never_short"));
  const cancel = await until(() => owner.received.find((m) => m.type === "tool_cancel"));
  ok(!!req && !!cancel && cancel.id === req.id, `the browser got tool_cancel for it (${cancel && cancel.id})`);
  owner.kill();
}

section("no browser: the error says where to look");
{
  const pipe = path.join(SCRATCH, "nobody.sock");
  const res = runNode(
    `
    const rt = await import("./tool-runtime.js");
    await rt.init();
    const [nav, list] = await Promise.all([rt.callTool("navigate", { url: "x" }), rt.callTool("list_connected_browsers", {})]);
    console.log(JSON.stringify({ nav: nav.content[0].text, list: list.content[0].text }));
    process.exit(0);
  `,
    safeEnv(pipe, newHome("nb")),
    40000
  );
  const out = lastJson(res.out) || {};
  ok(/^Error: Familiar is not connected to any browser\./.test(out.nav || ""), `starts with the not-connected sentence (${(out.nav || res.err).slice(0, 120)})`);
  ok(/ask the user to do that, and do not launch a separate browser yourself/.test(out.nav || ""), "tells an agent to ask the user, not to start its own browser");
  ok((out.nav || "").includes(pipe) && /no native host is listening/.test(out.nav || ""), "names the pipe and that nothing listens");
  ok(/node \S*host\/doctor\.js/.test(out.nav || ""), "points at host/doctor.js");
  ok((out.list || "").startsWith('{"browsers":[]}') && /extension is not reachable/.test(out.list || ""), "list_connected_browsers still answers in its usual shape");
}

section("FAMILIAR_TOOLS and FAMILIAR_HIDE_TOOLS (the filter, without starting a server)");
{
  process.env.FAMILIAR_PIPE = path.join(SCRATCH, "unused.sock");
  process.env.FAMILIAR_CONFIG_DIR = path.join(SCRATCH, "cfg-inproc");
  const { filterTools } = await import("../../tool-runtime.js");
  const { TOOLS, toolsAsJsonSchemaList } = await import("../../tool-definitions.js");
  const names = (l) => l.map((t) => t.name);
  ok(filterTools(TOOLS, {}).length === TOOLS.length, "default: every tool");
  ok(JSON.stringify(names(filterTools(TOOLS, { FAMILIAR_TOOLS: "navigate, computer ,read_page" }))) === JSON.stringify(names(TOOLS).filter((n) => ["navigate", "computer", "read_page"].includes(n))), "FAMILIAR_TOOLS keeps only the named tools");
  const hidden = names(filterTools(TOOLS, { FAMILIAR_HIDE_TOOLS: "debug,debug_timings" }));
  ok(!hidden.includes("debug") && !hidden.includes("debug_timings") && hidden.length === TOOLS.length - 2, "FAMILIAR_HIDE_TOOLS leaves the named ones out");
  ok(JSON.stringify(names(filterTools(TOOLS, { FAMILIAR_TOOLS: "navigate,debug", FAMILIAR_HIDE_TOOLS: "debug" }))) === '["navigate"]', "both: hide wins");

  section("schemas");
  const list = toolsAsJsonSchemaList();
  const get = (n) => list.find((t) => t.name === n);
  ok(!!get("list_connected_browsers") && !!get("browser_status"), "new tools are listed");
  ok(JSON.stringify(get("select_browser").inputSchema.required) === '["deviceId"]', "select_browser requires deviceId");
  const nav = get("navigate").inputSchema;
  ok(JSON.stringify(nav.required) === '["url"]' && nav.properties.tabId && nav.properties.force && nav.properties.force.type === "boolean", "navigate: url required, tabId optional, force");
  ok(!!get("computer").inputSchema.properties.coordinate, "computer untouched");
  const { timeouts } = await import("../../tools/sessions.js");
  ok(timeouts.switch_browser === 110000, "switch_browser has a 110 s timeout");
}

finish();
