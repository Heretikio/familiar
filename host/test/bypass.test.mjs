#!/usr/bin/env node
// Dangerous bypass mode on the host side: the MCP server's launch flag (or
// FAMILIAR_DANGEROUSLY_BYPASS) goes into its client_hello; the native host tells
// the extension in client_joined and stamps bypass on that client's requests
// only; a client that did not say so in its hello cannot add it to a request.
//
// Run: node host/test/bypass.test.mjs

import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const { ok, section, finish, until, newPipe, newHome, fakeExtension, fakeClient, safeEnv, HOST_DIR } = await import("./sessions/_bridge.mjs");
const { bypassRequested } = await import("../tool-runtime.js");

section("legacy OCIC_* environment variables");
{
  const { adoptLegacyEnv } = await import("../legacy-env.js");
  const env = { OCIC_SESSION: "pi", OCIC_PIPE: "/x", FAMILIAR_PIPE: "/y" };
  const adopted = adoptLegacyEnv(env);
  ok(env.FAMILIAR_SESSION === "pi" && env.FAMILIAR_PIPE === "/y" && adopted.join() === "OCIC_SESSION", "an old name fills the new one only when the new one is unset");
  ok(bypassRequested(["node", "x"], { OCIC_DANGEROUSLY_BYPASS: "1" }), "OCIC_DANGEROUSLY_BYPASS still turns bypass on");
}

section("the launch flag");
ok(bypassRequested(["node", "mcp-server.js", "--dangerously-bypass"], {}) && bypassRequested(["node", "x"], { FAMILIAR_DANGEROUSLY_BYPASS: "1" }), "flag or env turns it on");
ok(!bypassRequested(["node", "x"], {}) && !bypassRequested(["node", "x"], { FAMILIAR_DANGEROUSLY_BYPASS: "0" }), "off otherwise");

const pipe = newPipe();
const ext = fakeExtension(pipe);
ext.autoRespond("ext");
await until(() => /listening on .* \(native host\)/.test(ext.stderr()));

section("the native host stamps bypass per client, from the hello only");
{
  const normal = fakeClient(pipe, { session: "plain" });
  await normal.ready;
  const id = normal.nextId();
  normal.send({ id, type: "tool_request", tool: "read_page", args: {}, bypass: true });
  await until(() => normal.received.find((m) => m.id === id));
  const fwd = ext.received.find((m) => m.type === "tool_request" && m.session === "plain");
  ok(!!fwd && fwd.bypass === undefined, "a request cannot ask for bypass on its own");
  const joinedPlain = ext.received.find((m) => m.type === "client_joined" && m.session === "plain");
  ok(!!joinedPlain && joinedPlain.bypass === undefined, "a normal client joins without it");

  const danger = fakeClient(pipe, { session: "wild", bypass: true });
  await danger.ready;
  await danger.call("read_page", {});
  const fwd2 = ext.received.find((m) => m.type === "tool_request" && m.session === "wild");
  ok(!!fwd2 && fwd2.bypass === true, "a client that said so in its hello gets bypass on its requests");
  ok(ext.received.some((m) => m.type === "client_joined" && m.session === "wild" && m.bypass === true), "and the extension hears it when the client joins");
  normal.close();
  danger.close();
}

section("a client cannot take another session's id, or one of the browser's own");
{
  const first = fakeClient(pipe, { session: "held-session" });
  await first.ready;
  await first.call("read_page", {});
  const thief = fakeClient(pipe, { session: "held-session" });
  await thief.ready;
  await until(() => thief.received.find((m) => m.type === "client_refused") && thief.isClosed());
  const said = thief.received.find((m) => m.type === "client_refused");
  ok(!!said && /already held by a connected client/.test(said.error) && thief.isClosed(), `a second client with a live session's id is refused and closed (${said && said.error})`);
  ok(ext.received.filter((m) => m.type === "client_joined" && m.session === "held-session").length === 1, "the extension never hears it join");
  const mac = fakeClient(pipe, { session: "held-session", client: "familiar-mac" });
  await mac.ready;
  const fromMac = await mac.call("read_page", {});
  ok(!!fromMac && !mac.received.some((m) => m.type === "client_refused"), "Familiar for Mac may join the session of the agent it serves");
  const mac2 = fakeClient(pipe, { session: "held-session", client: "familiar-mac" });
  await mac2.ready;
  await until(() => mac2.received.find((m) => m.type === "client_refused") && mac2.isClosed());
  ok(mac2.received.some((m) => m.type === "client_refused"), "but only one Familiar for Mac client per session");
  mac.close();
  for (const id of ["panel:7", "PANEL:7", "schedule:sc_1", "shortcuts:manual", "client-3"]) {
    const c = fakeClient(pipe, { session: id });
    await c.ready;
    await until(() => c.received.find((m) => m.type === "client_refused") && c.isClosed());
    ok(c.received.some((m) => m.type === "client_refused" && /reserved/.test(m.error)), `${id} is reserved for the browser`);
  }
  // Wait for the first client itself to be gone: Familiar for Mac's client
  // above left the same session, and its client_gone must not count.
  const firstAck = first.received.find((m) => m.type === "client_ack");
  first.close();
  await until(() => ext.received.some((m) => m.type === "client_gone" && m.session === "held-session" && firstAck && m.clientId === firstAck.clientId));
  const again = fakeClient(pipe, { session: "held-session" });
  await again.ready;
  const r = await again.call("read_page", {});
  ok(!!r && !again.received.some((m) => m.type === "client_refused"), "once the first client is gone, the same id is taken again (a restart with a pinned FAMILIAR_SESSION)");
  again.close();
}

section("mcp-server.js --dangerously-bypass");
{
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(HOST_DIR, "mcp-server.js"), "--dangerously-bypass"],
    env: safeEnv(pipe, newHome("byp"), { FAMILIAR_SESSION: "byp-session" }),
    stderr: "pipe"
  });
  let err = "";
  transport.stderr && transport.stderr.on("data", (c) => (err += String(c)));
  const client = new Client({ name: "familiar-bypass-test", version: "0.0.0" });
  await client.connect(transport);
  await client.callTool({ name: "read_page", arguments: { tabId: 3 } });
  const fwd = ext.received.find((m) => m.type === "tool_request" && m.session === "byp-session");
  ok(!!fwd && fwd.bypass === true, "the server's requests carry bypass");
  ok(/DANGEROUS BYPASS MODE/.test(err), "and it says so on stderr");
  await client.close();
}

ext.kill();
finish();
