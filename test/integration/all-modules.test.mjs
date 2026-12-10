// Integration: the real service worker with every package's slot filled.
// Every module installs, every tool name of the standard browser tool set exists in
// the extension and in the MCP server's list, and the wrappers of all
// packages run together on one call. Chrome mock only, no host process.
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";
import { familiar } from "../../extension/familiar/registry.js";

const OFFICIAL = [
  "tabs_context_mcp", "tabs_create_mcp", "tabs_close_mcp", "navigate", "computer", "read_page", "find",
  "form_input", "get_page_text", "javascript_tool", "read_console_messages", "read_network_requests",
  "resize_window", "file_upload", "upload_image", "gif_creator", "browser_batch", "list_connected_browsers",
  "select_browser", "switch_browser", "shortcuts_list", "shortcuts_execute"
];
// Answered by the native host or the MCP server, not by the extension.
const HOST_ANSWERED = new Set(["list_connected_browsers", "select_browser", "switch_browser"]);

const ended = [];
familiar.on("session:ended", (p) => ended.push(p));

const w = await bootWorker({
  tabs: [{ id: 1, windowId: 1, url: "https://a.test/", title: "A test page", groupId: 10 }],
  groups: [{ id: 10, title: "MCP" }]
});

section("every package module installs");
const mods = familiar.modules();
for (const name of ["agent", "permissions", "media", "panel", "shortcuts", "sessions"]) {
  const m = mods.find((x) => x.name === name);
  ok(m && m.ok === true, `${name} installed (${JSON.stringify(m)})`);
}

section("official tool names");
for (const name of OFFICIAL) {
  if (HOST_ANSWERED.has(name)) continue;
  ok(!!familiar.core.toolHandlers[name], `extension handles ${name}`);
}
const { TOOLS } = await import("../../host/tool-definitions.js");
const listed = new Set(TOOLS.map((t) => t.name));
for (const name of OFFICIAL) ok(listed.has(name), `MCP server lists ${name}`);

section("get_config lists settings of every package");
const cfg = JSON.parse((await w.request("get_config", {})).content[0].text).recognizedKeys;
for (const key of ["read_page_max_chars", "permission_mode", "upload_roots", "shortcut_runner", "session_isolation", "js_dialogs"]) {
  ok(cfg[key] !== undefined, `${key} is a recognized setting`);
}

section("defaults: no prompt, no domain blocklist");
const ctx = await w.request("tabs_context_mcp", {}, { clientId: "1", session: "S1" });
ok(!ctx.isError && /tabId/.test(JSON.stringify(ctx.content)), "tabs_context_mcp answers for an MCP session");
ok(familiar.config().permission_mode === "skip", "permission_mode defaults to skip");
ok(!familiar.config().site_policy || JSON.stringify(familiar.config().site_policy).indexOf("evil") === -1, "no built-in site blocklist");

done();
process.exit(process.exitCode || 0);
