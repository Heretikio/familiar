// End to end through the real service worker: a request from the native host
// reaches built-in tools and fork tools alike, through fork wrappers, with the
// session the host attached to it.
import { ok, section, done } from "./_harness.mjs";
import { bootWorker } from "./_worker.mjs";
import { familiar, text } from "../extension/familiar/registry.js";

// Registered before the worker boots, exactly as a slot line would.
const seen = [];
familiar.defineTool("seam_probe", async (args, meta) => text(`probe ${args.n} from ${meta.session}/${meta.clientId}`), "test");
familiar.wrapTools({
  id: "seam-test",
  order: 500,
  wrap: (name, next) => async (args, meta) => {
    seen.push(`${name}:${meta && meta.session}`);
    return next(args, meta);
  }
});
let goneSession = null;
familiar.onNativeMessage("client_gone", (m) => { goneSession = m.session; });
let connects = 0;
familiar.on("native:connect", () => { connects++; });

const w = await bootWorker({
  tabs: [{ id: 1, windowId: 1, url: "https://a.test/", groupId: 10 }],
  groups: [{ id: 10, title: "MCP" }]
});

section("the worker boots and finalizes the registry");
ok(familiar.finalized === true, "familiar.finalize ran");
ok(connects === 1, "native:connect was emitted when the worker opened its port");
ok(typeof familiar.core.cdp === "function" && typeof familiar.core.takeScreenshot === "function", "core exposes the worker's helpers");
ok(familiar.core.toolHandlers.seam_probe !== undefined, "a fork tool sits in toolHandlers next to the built-ins");

section("requests reach built-in and fork tools with their session");
const cfg = await w.request("get_config", {}, { clientId: "2", session: "sess-A" });
ok(/recognizedKeys/.test(cfg.content[0].text), "a built-in tool answers");
const probe = await w.request("seam_probe", { n: 7 }, { clientId: "2", session: "sess-A" });
ok(probe.content[0].text === "probe 7 from sess-A/2", `a fork tool answers and sees its meta (${probe.content[0].text})`);
ok(seen.includes("get_config:sess-A") && seen.includes("seam_probe:sess-A"), "the wrapper saw both calls");
const ctx = await w.request("tabs_context_mcp", {});
ok(/tabId 1/.test(ctx.content[0].text), "tab context comes from the mocked tab group");
const unknown = await w.request("no_such_tool", {});
ok(/Unknown tool: no_such_tool/.test(unknown.error || ""), "an unknown tool is still a tool_error");

section("internal calls and host messages");
const viaCall = await familiar.call("seam_probe", { n: 1 }, { source: "panel", session: "panel" });
ok(viaCall.content[0].text === "probe 1 from panel/undefined", "familiar.call runs a tool from inside the extension");
w.fromHost({ type: "client_gone", clientId: "2", session: "sess-A" });
ok(goneSession === "sess-A", "a host message claimed by a module is delivered to it");

section("config registered by a module is visible to get_config");
familiar.registerConfig("seam_test_flag", { description: "test only", default: "off" });
const cfg2 = await w.request("get_config", {});
ok(JSON.parse(cfg2.content[0].text).recognizedKeys.seam_test_flag === "test only", "get_config lists the setting");
ok(familiar.config(1).seam_test_flag === "off", "its default applies");

done();
process.exit(process.exitCode || 0);
