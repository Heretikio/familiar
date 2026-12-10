// Familiar fork, permissions: what kind of permission a tool call needs.
//
// Pure. classify(tool, args) -> { type, mutating }. A tool name this file
// does not know is type "none" (allowed): the gate must never block a tool
// it cannot reason about, and composite tools are checked item by item when
// they call their items through familiar.call.

export const TYPES = ["none", "navigate", "read", "click", "type", "upload", "script", "plan", "settings", "shortcut"];

const COMPUTER_READ = new Set(["screenshot", "zoom", "scroll", "scroll_to", "hover", "wait"]);
const COMPUTER_CLICK = new Set(["left_click", "right_click", "double_click", "triple_click", "left_click_drag"]);
const COMPUTER_TYPE = new Set(["type", "insert_text", "key"]);

const READ_TOOLS = new Set(["read_page", "get_page_text", "find", "read_console_messages", "read_network_requests"]);
// Read tools from other packages that only touch a page when given a tab.
const READ_WITH_TAB = new Set(["wait_for", "wait_for_selector", "browser_status", "downloads_list"]);

/**
 * Settings that are checks on by default. An agent that read a hostile page
 * could switch them off with one set_config call, so changing one always
 * needs the user's approval, in every mode, skip included.
 */
export const ALWAYS_PROTECTED = [
  "safety_profile",
  "navigate_javascript_urls",
  "upload_block_credentials",
  "upload_roots",
  "upload_blocked_dirs",
  "upload_allow_hardlinks",
  "upload_max_mb",
  "protect_own_pages",
  "navigate_file_urls"
];

/** Settings that need approval only while some mode asks before acting. */
export const MODE_PROTECTED = [
  "permission_mode",
  "permission_mode_panel",
  "site_policy",
  "permission_prompt_timeout_s",
  "permission_sensitive_actions",
  "sensitive_words",
  "domain_change_check",
  "untrusted_content_markers",
  "untrusted_reminder",
  "injection_flagging",
  "injection_llm_check",
  "session_isolation",
  // Integration: "accept" would answer every confirm() dialog unseen, which
  // walks past the gate on handle_dialog.
  "js_dialogs"
];

const PROTECTED = new Set([...ALWAYS_PROTECTED, ...MODE_PROTECTED]);

export function isProtectedKey(key) {
  return PROTECTED.has(key);
}

export function isAlwaysProtectedKey(key) {
  return ALWAYS_PROTECTED.includes(key);
}

/**
 * The tab a call names, or null. Any string a tool might turn into a tab id
 * with Number() ("12", " 12", "0x10") is read as that number: other packages'
 * tools accept such strings, and a tab id the gate did not recognise would
 * be a call it lets through without looking at the tab's site.
 */
export function tabIdOf(args) {
  let v = args ? args.tabId : undefined;
  if (typeof v === "string" && v.trim() !== "") v = Number(v);
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}

const hasTab = (args) => tabIdOf(args) !== null;

export function classify(tool, args = {}) {
  const a = args || {};
  switch (tool) {
    case "navigate":
    case "tabs_create_mcp":
      return { type: "navigate", mutating: true };
    case "computer": {
      const action = a.action;
      if (COMPUTER_READ.has(action)) return { type: "read", mutating: false };
      if (COMPUTER_CLICK.has(action)) return { type: "click", mutating: true };
      if (COMPUTER_TYPE.has(action)) return { type: "type", mutating: true };
      // Any other action is gated as a click. The built-in has at least one
      // that is not in the published schema ("diag_input" presses the mouse
      // and taps at a coordinate), and browser_batch passes an item's input
      // through unchecked, so "not listed" must not mean "not gated".
      return { type: "click", mutating: true };
    }
    case "form_input":
      return { type: "type", mutating: true };
    case "handle_dialog":
      return { type: "click", mutating: true };
    case "file_upload":
    case "upload_image":
      return { type: "upload", mutating: true };
    case "gif_creator":
      // Export with a coordinate drops the file onto the page: an upload.
      // Every other action only records or downloads, which the page never sees.
      if (a.action === "export" && Array.isArray(a.coordinate)) return { type: "upload", mutating: true };
      return { type: "none", mutating: false };
    case "javascript_tool":
      // Reading what is kept for the tab (a finished run's value, saved
      // values) runs nothing in the page: a read, like get_page_text.
      if (!(typeof a.text === "string" && a.text.trim()) && (a.run_id || a.read_store === true || a.read_store === "true" || a.store_key)) return { type: "read", mutating: false };
      return { type: "script", mutating: true };
    case "update_plan":
      return { type: "plan", mutating: false };
    case "set_config":
      return isProtectedKey(a.key) ? { type: "settings", mutating: true } : { type: "none", mutating: true };
    case "shortcuts_save":
      return { type: "shortcut", mutating: true };
    default:
      if (READ_TOOLS.has(tool)) return { type: "read", mutating: false };
      if (READ_WITH_TAB.has(tool)) return hasTab(a) ? { type: "read", mutating: false } : { type: "none", mutating: false };
      return { type: "none", mutating: false };
  }
}

/**
 * An action name as plain words. The name comes from the caller and is
 * printed in prompts and errors, so anything but a short plain name is
 * replaced by the fallback.
 */
function oneWord(action, fallback) {
  return typeof action === "string" && /^[a-z_]{1,30}$/.test(action) ? action.replace(/_/g, " ") : fallback;
}

/** Plain words for a call, used in prompts and errors: "click", "navigation"... */
export function describeAction(tool, args = {}, type = classify(tool, args).type) {
  const a = args || {};
  switch (type) {
    case "navigate": {
      if (tool === "tabs_create_mcp") return "opening a tab";
      const word = typeof a.url === "string" ? a.url.trim().toLowerCase() : "";
      return word === "back" || word === "forward" ? `going ${word}` : "navigation";
    }
    case "read":
      return tool === "computer" ? oneWord(a.action, "reading") : `reading the page (${tool})`;
    case "click":
      return tool === "handle_dialog" ? "answering a dialog" : oneWord(a.action, "click");
    case "type":
      return tool === "form_input" ? "filling a form field" : a.action === "key" ? "a key press" : "typing";
    case "upload":
      return tool === "gif_creator" ? "dropping a GIF onto the page" : "a file upload";
    case "script":
      return "running JavaScript";
    case "plan":
      return "a plan";
    case "settings":
      return `changing the setting ${a.key}`;
    case "shortcut":
      return "saving a shortcut";
    default:
      return tool;
  }
}
