// End to end through the real service worker (background.js with the slot
// line): in ask mode a navigate to a new site returns permission_required
// after the timeout and never reaches chrome.tabs.update.
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";
import { familiar } from "../../extension/familiar/registry.js";

const w = await bootWorker({
  tabs: [{ id: 1, windowId: 1, url: "https://a.test/", groupId: 10 }],
  groups: [{ id: 10, title: "MCP" }],
  local: { familiar_config_v1: { permission_mode: "ask", permission_prompt_timeout_s: 5 } }
});

section("the permissions module installed from its slot");
ok(familiar.modules().some((m) => m.name === "permissions" && m.ok), "familiar.modules() lists permissions as installed");
const cfg = await w.request("get_config", {});
const keys = JSON.parse(cfg.content[0].text).recognizedKeys;
ok(keys.permission_mode && keys.untrusted_content_markers && keys.injection_flagging, "get_config lists the permission settings");

section("ask mode: navigate to a new site");
w.chrome._reset();
const t0 = Date.now();
const r = await w.request("navigate", { url: "https://new.test/", tabId: 1 }, { timeoutMs: 15000 });
const elapsed = Date.now() - t0;
const text = r.content ? r.content[0].text : JSON.stringify(r);
ok(text.startsWith("Error [permission_required]: Waiting for the user to approve navigation on new.test in the browser."), `permission_required (${text.split("\n")[0]})`);
ok(elapsed >= 4500 && elapsed < 9000, `returned after the 5 s timeout (${elapsed} ms)`);
ok(!w.chrome._calls.some((c) => c.name === "tabs.update"), "chrome.tabs.update was never called");
const created = w.chrome._calls.filter((c) => c.name === "windows.create");
ok(created.length === 1 && created[0].args[0].type === "popup" && created[0].args[0].url.endsWith("/permissions/prompt.html"), "one prompt window");
const pending = await w.chrome.storage.session.get("familiar_perm_pending_v1");
ok(pending.familiar_perm_pending_v1.prompts.length === 1, "the prompt stays pending in storage.session");
const summary = familiar.getOverride("permissionSummary")();
ok(summary.mode === "ask" && summary.pending === 1, "permissionSummary reports it");

done();
process.exit(process.exitCode || 0);
