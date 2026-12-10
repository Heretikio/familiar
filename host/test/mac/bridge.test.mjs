// The bridge pieces Familiar for Mac uses: clients_list (answered by the
// native host), the client kind it stamps on a familiar-mac client's
// requests, the ppid an MCP server sends in its hello, and the afterCall hook
// host/tools/mac.js uses for native_dialog. Real native-host.js processes on
// scratch pipes, fake extensions and clients (see ../sessions/_bridge.mjs).

import fs from "node:fs";
import path from "node:path";
import { ok, section, finish, until, newPipe, fakeExtension, fakeClient, text, runNode, lastJson, safeEnv, newHome, SCRATCH } from "../sessions/_bridge.mjs";

section("clients_list: every attached client, answered by the host");
{
  const pipe = newPipe();
  const ext = fakeExtension(pipe, { identity: { deviceId: "dev-1", displayName: "Chrome", browser: "Chrome", platform: "MacIntel", extensionVersion: "1.0.0" } });
  ext.autoRespond("ext");
  await until(() => /listening on .* \(native host\)/.test(ext.stderr()));
  const browserServer = fakeClient(pipe, { session: "agent-session-1", name: "pi", pid: 4242, ppid: 4000 });
  await browserServer.ready;
  const macApp = fakeClient(pipe, { session: "agent-session-1", name: null, pid: 5151, ppid: 1, client: "familiar-mac" });
  await macApp.ready;
  const odd = fakeClient(pipe, { session: "s-odd", pid: 7, client: "Not A Kind!" });
  await odd.ready;
  await until(() => ext.received.filter((m) => m.type === "client_joined").length === 3);

  const reply = await macApp.call("clients_list");
  let list = null;
  try {
    list = JSON.parse(text(reply)).clients;
  } catch {}
  ok(Array.isArray(list) && list.length === 3, `three clients listed (${text(reply).slice(0, 200)})`);
  const b = list.find((c) => c.pid === 4242);
  ok(b && b.session === "agent-session-1" && b.name === "pi" && b.ppid === 4000 && b.client === null && b.self === false, "the browser MCP server: session, name, pid, ppid");
  const m = list.find((c) => c.pid === 5151);
  ok(m && m.client === "familiar-mac" && m.self === true, "the asking client is marked self, with its kind");
  ok(list.find((c) => c.pid === 7).client === null, "a kind that is not a short lowercase name is dropped");
  ok(!ext.received.some((x) => x.tool === "clients_list"), "answered by the host, never sent to the browser");
  // An agent's own MCP server (or anything that is not Familiar for Mac)
  // must not read every other session's id, pid and bypass flag.
  const asAgent = await browserServer.call("clients_list");
  ok(asAgent && asAgent.type === "tool_error" && /only to Familiar for Mac/.test(asAgent.error) && !/agent-session-1|4242/.test(JSON.stringify(asAgent)), "asked by an agent's MCP server: refused, nothing listed");
  const asOdd = await odd.call("clients_list");
  ok(asOdd && asOdd.type === "tool_error", "asked by a client whose kind was dropped: refused");

  section("a familiar-mac client's requests carry its kind; nobody can claim it per request");
  await macApp.call("window_map");
  const fromMac = ext.received.filter((x) => x.type === "tool_request" && x.tool === "window_map").pop();
  ok(fromMac && fromMac.client === "familiar-mac" && fromMac.session === "agent-session-1", "window_map from Familiar for Mac reaches the browser as client familiar-mac, in the agent's session");
  browserServer.send({ id: "77", type: "tool_request", tool: "window_map", args: {}, client: "familiar-mac" });
  await until(() => browserServer.received.find((x) => x.id === "77"));
  const spoof = ext.received.filter((x) => x.type === "tool_request" && x.tool === "window_map").pop();
  ok(spoof && !Object.hasOwn(spoof, "client"), "a client field inside a request is dropped");
  browserServer.destroy();
  macApp.destroy();
  odd.destroy();
  ext.disconnect();
  await until(() => ext.proc.exitCode !== null);
}

section("an MCP server says its ppid in client_hello");
{
  const home = newHome("rt");
  const out = runNode(
    `
    const rt = await import("./tool-runtime.js");
    const s = rt.sessionInfo();
    console.log(JSON.stringify({ pid: s.pid === process.pid, ppid: s.ppid === process.ppid }));
    process.exit(0);
  `,
    safeEnv(newPipe(), home)
  );
  const r = lastJson(out.out) || {};
  ok(r.pid === true && r.ppid === true, `pid and ppid (${out.out.slice(0, 80)}${out.err.slice(0, 200)})`);
}

section("afterCall hooks see every finished call and may replace the result");
{
  const fixtures = fs.mkdtempSync(path.join(SCRATCH, "fx-"));
  fs.mkdirSync(path.join(fixtures, "tools"), { recursive: true });
  fs.writeFileSync(
    path.join(fixtures, "tools", "zz-after.js"),
    `export const localTools = {
       after_local: async (args) => ({ content: [{ type: "text", text: "local " + args.word }] }),
       after_broken: async () => ({ content: [{ type: "text", text: "kept" }] })
     };
     export async function afterCall(tool, args, result, ctx) {
       if (tool === "after_local") return { content: [{ type: "text", text: result.content[0].text + " (seen, session " + typeof ctx.session + ")" }] };
       if (tool === "after_broken") throw new Error("hook broke");
       return undefined;
     }
    `
  );
  const out = runNode(
    `
    const rt = await import("./tool-runtime.js");
    const a = await rt.callTool("after_local", { word: "hi" });
    const b = await rt.callTool("after_broken", {});
    console.log(JSON.stringify({ a: a.content[0].text, b: b.content[0].text }));
    process.exit(0);
  `,
    safeEnv(newPipe(), newHome("fx"), { FAMILIAR_TEST_MODULES: fixtures })
  );
  const r = lastJson(out.out) || {};
  ok(r.a === "local hi (seen, session string)", `a hook replaces a result (${out.out.slice(0, 120)})`);
  ok(r.b === "kept" && /afterCall failed: hook broke/.test(out.err), "a hook that throws is skipped and logged; the result is kept");
}

finish();
