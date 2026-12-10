// End to end through the real service worker with default settings: no call
// is blocked or delayed and no prompt window opens (acceptance 2), except for
// loosening a protected setting (the default profile is "standard").
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";

const w = await bootWorker({
  tabs: [{ id: 1, windowId: 1, url: "https://a.test/", groupId: 10 }],
  groups: [{ id: 10, title: "MCP" }]
});

section("defaults: act without asking");
w.chrome._reset();
const t0 = Date.now();
const nav = await w.request("navigate", { url: "https://anything.test/", tabId: 1 }, { timeoutMs: 15000 });
ok(w.chrome._calls.some((c) => c.name === "tabs.update" && c.args[1].url === "https://anything.test/"), "navigate reached chrome.tabs.update");
ok(!nav.content[0].text.startsWith("Error"), "no error");
const plan = await w.request("update_plan", { domains: ["anything.test"], approach: ["Look around"] });
ok(/No approval needed: permission_mode is skip\./.test(plan.content[0].text), "update_plan needs no approval");
const humanize = await w.request("set_config", { key: "humanize", value: false });
ok(/^Set humanize/.test(humanize.content[0].text), "an ordinary setting changes");
ok(!w.chrome._calls.some((c) => c.name === "windows.create"), "no prompt window opened");
ok(Date.now() - t0 < 12000, "nothing waited on a prompt");

section("the standard profile (default): loosening an always-protected setting asks");
await w.request("set_config", { key: "permission_prompt_timeout_s", value: 5 });
let r = await w.request("set_config", { key: "upload_allow_hardlinks", value: true }, { timeoutMs: 15000 });
ok(r.content[0].text.startsWith("Error [permission_required]"), "upload_allow_hardlinks needs approval even in skip mode");
ok(w.chrome._calls.filter((c) => c.name === "windows.create").length === 1, "and that opens the prompt window");
r = await w.request("set_config", { key: "upload_max_mb", value: 5 });
ok(/^Set upload_max_mb/.test(r.content[0].text) && w.chrome._calls.filter((c) => c.name === "windows.create").length === 1, "lowering a limit needs no approval");
r = await w.request("set_config", { key: "safety_profile", value: "strict" });
ok(/^Set safety_profile/.test(r.content[0].text), "moving to a stricter profile needs no approval");
r = await w.request("set_config", { key: "safety_profile", value: null });
ok(/^Set safety_profile/.test(r.content[0].text) && w.chrome._calls.filter((c) => c.name === "windows.create").length === 1, "the session may undo its own move to a stricter profile");
await w.request("set_config", { key: "permission_prompt_timeout_s", value: null });

done();
process.exit(process.exitCode || 0);
