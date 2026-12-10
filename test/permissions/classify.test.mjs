// What permission each tool call needs.
import { ok, section, done } from "../_harness.mjs";
import { classify, isProtectedKey, isAlwaysProtectedKey, ALWAYS_PROTECTED, MODE_PROTECTED } from "../../extension/familiar/permissions/classify.js";

const t = (tool, args) => classify(tool, args).type;

section("computer actions");
for (const a of ["screenshot", "zoom", "scroll", "scroll_to", "hover", "wait"]) ok(t("computer", { action: a }) === "read", `computer ${a} is read`);
for (const a of ["left_click", "right_click", "double_click", "triple_click", "left_click_drag"]) ok(t("computer", { action: a }) === "click", `computer ${a} is click`);
for (const a of ["type", "insert_text", "key"]) ok(t("computer", { action: a }) === "type", `computer ${a} is type`);
ok(t("computer", { action: "diag_input", coordinate: [5, 5] }) === "click", "diag_input (not in the schema, but it presses the mouse) is gated as a click");
ok(t("computer", { action: "nonsense" }) === "click" && t("computer", {}) === "click", "a computer action classify does not know is gated as a click, never waved through");
ok(classify("computer", { action: "left_click" }).mutating === true && classify("computer", { action: "screenshot" }).mutating === false, "mutating flag");

section("tools");
const table = {
  navigate: "navigate",
  tabs_create_mcp: "navigate",
  read_page: "read",
  get_page_text: "read",
  find: "read",
  read_console_messages: "read",
  read_network_requests: "read",
  form_input: "type",
  handle_dialog: "click",
  file_upload: "upload",
  upload_image: "upload",
  javascript_tool: "script",
  update_plan: "plan",
  shortcuts_save: "shortcut",
  tabs_context_mcp: "none",
  tabs_close_mcp: "none",
  get_config: "none",
  debug: "none",
  debug_timings: "none",
  resize_window: "none",
  set_tab_focus: "none",
  shortcuts_list: "none",
  shortcuts_execute: "none",
  browser_batch: "none",
  switch_browser: "none",
  select_browser: "none",
  list_connected_browsers: "none",
  retranscribe_recording: "none",
  a_tool_nobody_has_heard_of: "none"
};
for (const [tool, type] of Object.entries(table)) ok(t(tool, { tabId: 1 }) === type, `${tool} is ${type}`);

section("context-dependent classes");
ok(t("javascript_tool", { tabId: 1, run_id: "js-abcdef1234" }) === "read" && t("javascript_tool", { tabId: 1, read_store: true }) === "read" && t("javascript_tool", { tabId: 1, store_key: "k" }) === "read", "javascript_tool reading a kept run or saved values is a read");
ok(t("javascript_tool", { tabId: 1, text: "x()", run_id: "js-abcdef1234" }) === "script", "with code in text it is a script, whatever else is passed");
ok(t("gif_creator", { action: "export", coordinate: [1, 2], tabId: 1 }) === "upload", "gif_creator export with a coordinate is upload");
ok(t("gif_creator", { action: "export", download: true, tabId: 1 }) === "none", "gif_creator export as a download is none");
ok(t("gif_creator", { action: "start_recording", tabId: 1 }) === "none", "gif_creator recording is none");
for (const tool of ["wait_for", "browser_status", "downloads_list"]) {
  ok(t(tool, { tabId: 3 }) === "read" && t(tool, {}) === "none", `${tool} is read with a tabId, else none`);
}
ok(t("wait_for", { tabId: "3" }) === "read" && t("wait_for", { tabId: "" }) === "none" && t("wait_for", { tabId: "abc" }) === "none", "a tab id written as a string counts as a tab");
ok(t("set_config", { key: "upload_roots" }) === "settings", "set_config on a protected key is settings");
ok(t("set_config", { key: "humanize" }) === "none", "set_config on another key is none");
ok(t("computer", undefined) === "click" && t("navigate", null) === "navigate", "missing args do not throw");

section("protected keys");
for (const k of ["upload_block_credentials", "upload_roots", "upload_blocked_dirs", "upload_allow_hardlinks", "upload_max_mb", "protect_own_pages", "navigate_file_urls"]) {
  ok(isAlwaysProtectedKey(k), `${k} is always protected`);
}
for (const k of ["permission_mode", "permission_mode_panel", "site_policy", "permission_prompt_timeout_s", "permission_sensitive_actions", "sensitive_words", "domain_change_check", "untrusted_content_markers", "untrusted_reminder", "injection_flagging", "injection_llm_check", "session_isolation", "js_dialogs"]) {
  ok(isProtectedKey(k) && !isAlwaysProtectedKey(k), `${k} is mode-protected`);
}
ok(!isProtectedKey("humanize") && !isProtectedKey("audit_mode"), "other keys are not protected");
ok(ALWAYS_PROTECTED.length === 9 && MODE_PROTECTED.length === 13 && isAlwaysProtectedKey("safety_profile") && isAlwaysProtectedKey("navigate_javascript_urls"), "list sizes, the profile and the javascript: URL gate included");

done();
