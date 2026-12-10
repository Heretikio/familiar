// Familiar for Mac from the browser side (its DESIGN 10.3): what the
// browser tools can do through the companion app on macOS.
//
//   computer { input: "os" }  a real OS click, scroll or keystroke for a tab,
//                             for sites that ignore the browser's own input
//   browser_ui                read and press the browser's own interface around
//                             a tab: permission bubbles, extension popups,
//                             native dialogs and sheets (print, the file chooser)
//   native_dialog             a browser tool that fails while a native dialog
//                             covers its tab says so, naming the Mac window
//   browser_status            gains a line about Familiar for Mac
//
// Everything goes through one Familiar for Mac session per MCP server
// process (host/mac-link.js spawns the app's signed helper as an MCP
// client), carrying this server's session id so both audits share it.
//
// The browser facts come from the extension first (os_input_target and
// window_map, extension/familiar/sessions/window-map.js), so a tab must be
// this session's, and real OS input passes the same permission checks as the
// computer call it stands for. The tools and the input param are listed only
// when Familiar for Mac is installed.
//
// What Familiar for Mac answers (custom methods, not listed tools):
//   familiar/browser/window { browser, window, tab }
//       -> { window: "w<id>" | null, pid, dialogs: [{ window, role, title }] }
//   familiar/browser/input  { browser, window, tab, action, coordinate, text,
//                             modifiers, scroll_direction, scroll_amount }
//       -> an MCP tool result
// plus its listed tools mac_read (with scope "window"), mac_find, mac_press
// and mac_set_value.

import { MacLink, MacError, NOT_AVAILABLE, findHelper, socketPath, socketPresent, macStatus, describeMacStatus } from "../mac-link.js";

const OS_POINTER_ACTIONS = new Set(["left_click", "right_click", "double_click", "triple_click", "hover", "scroll"]);
const OS_KEY_ACTIONS = new Set(["type", "key"]);
const UI_ACTIONS = ["read", "find", "press", "set_value"];
// What a browser_ui action is checked as, by the permissions gate.
const UI_CHECK_AS = { read: "screenshot", find: "screenshot", press: "left_click", set_value: "type" };
// Tools whose failure is never blamed on a native dialog.
const NO_DIALOG_CHECK = new Set(["browser_ui", "browser_status", "tabs_context_mcp", "tabs_create_mcp", "tabs_close_mcp", "debug_timings", "get_config", "set_config"]);

const INSTALL_HINT = "Install it with familiar-mac setup, or start it from ~/Applications. Without it, use the browser tools alone (computer without input \"os\").";

let link = null;

// The refs browser_ui may press or set: those the last successful read or
// find of a native dialog, sheet or popup over the window listed. A read of
// the browser window itself (toolbar, address bar, tab strip, the page in
// front) clears them, so a ref from there can never be pressed: typing in the
// address bar would skip every navigate check, and the tab strip reaches the
// person's tabs and Familiar's own pages.
let pressable = new Set();

/** The one Familiar for Mac session of this process, or null when it is not installed. */
function macLink(ctx) {
  if (link && !link.closed) return link;
  const helper = findHelper();
  if (!helper) return null;
  link = new MacLink({ helper, session: ctx && ctx.session ? String(ctx.session) : null, sessionName: process.env.FAMILIAR_SESSION_NAME || null });
  return link;
}

/** Stop the helper (tests; the helper also leaves when this process does). */
export function closeMacLink() {
  if (link) link.close();
  link = null;
}

// --- results -----------------------------------------------------------------

const textOf = (r) => (r && Array.isArray(r.content) && r.content[0] && typeof r.content[0].text === "string" ? r.content[0].text : "");

function errorResult(code, message, hint) {
  return { content: [{ type: "text", text: `Error [${code}]: ${message}${hint ? `\nNext step: ${hint}` : ""}` }], isError: true };
}

const isErrorish = (r) => !r || r.isError === true || /^Error\b/.test(textOf(r));

/** The JSON a browser fact call answered, or null when it answered an error. */
function factsOf(r) {
  if (isErrorish(r)) return null;
  try {
    return JSON.parse(textOf(r));
  } catch {
    return null;
  }
}

function notInstalled() {
  return errorResult("mac_unavailable", `${NOT_AVAILABLE}.`, INSTALL_HINT);
}

/** A failure talking to Familiar for Mac, as a tool result an agent can act on. */
function macFailure(e, method) {
  const msg = String((e && e.message) || e);
  if (e instanceof MacError && e.kind === "unavailable") return errorResult("mac_unavailable", msg, INSTALL_HINT);
  if (/app_not_running/.test(msg)) return errorResult("mac_unavailable", `${NOT_AVAILABLE}: ${msg}`, INSTALL_HINT);
  if (e instanceof MacError && e.kind === "unsupported") {
    return errorResult("mac_outdated", `This Familiar for Mac does not answer ${method} yet (${msg}).`, "Update it with familiar-mac update, then repeat the call.");
  }
  if (e instanceof MacError && e.kind === "cancelled") return errorResult("cancelled", "The call was cancelled.");
  return errorResult("mac_failed", `Familiar for Mac: ${msg}`, "Run familiar-mac doctor to see what is wrong.");
}

/** A tool result from Familiar for Mac, with app_not_running made plain. */
function fromMac(result) {
  const t = textOf(result);
  if (result && result.isError && /\bapp_not_running\b/.test(t)) {
    return errorResult("mac_unavailable", `${NOT_AVAILABLE}. It said: ${t.replace(/^Error \[app_not_running\]:\s*/, "")}`, INSTALL_HINT);
  }
  return result && Array.isArray(result.content) ? result : { content: [{ type: "text", text: JSON.stringify(result) }] };
}

async function macRequest(ctx, method, params) {
  const l = macLink(ctx);
  if (!l) return { failed: notInstalled() };
  try {
    return { value: await l.request(method, params, { signal: ctx && ctx.signal }) };
  } catch (e) {
    return { failed: macFailure(e, method) };
  }
}

async function macTool(ctx, name, args) {
  const r = await macRequest(ctx, "tools/call", { name, arguments: args });
  return r.failed || fromMac(r.value);
}

/** The browser facts Familiar for Mac matches a window by. */
const targetOf = (facts) => ({ browser: facts.browser, window: facts.window, tab: facts.tab });

/**
 * The text blocks after the facts in a check's result: notes for the agent
 * (the tab was brought forward, tabs not put back after a reload), passed on
 * with Familiar for Mac's result instead of being dropped with the JSON.
 */
function notesOf(checked) {
  if (!checked || !Array.isArray(checked.content)) return [];
  return checked.content.slice(1).filter((c) => c && c.type === "text" && typeof c.text === "string" && c.text);
}

/** result with extra text blocks (or lines) after its own. */
function withNotes(result, notes) {
  const blocks = notes.filter(Boolean).map((n) => (typeof n === "string" ? { type: "text", text: n } : n));
  if (!blocks.length || !result || !Array.isArray(result.content)) return result;
  return { ...result, content: [...result.content, ...blocks] };
}

// The browser's own input checks what it did (extension/background.js): a
// click reports what took focus, type and insert_text refuse when nothing
// takes text and read the field back. Real OS input goes around the page, so
// none of that runs; its result says so rather than leave the agent to read
// the missing lines as good news.
const OS_CLICK_NOTE =
  "Note: real OS input, so there is no Focus line: Familiar did not read what the click focused.";
const OS_TEXT_NOTE =
  "Note: real OS input: Familiar did not check what had focus before typing, nor read the field back afterwards " +
  "(those checks cover the browser's own input). Before treating the text as entered, look: take a screenshot or read the page.";
const CLIPBOARD_LETTERS = { v: "paste", c: "copy", x: "cut" };

/** The clipboard note for a key sequence sent as real OS input, or "". */
export function osClipboardNote(sequence, modifiers = "") {
  const extra = String(modifiers || "").toLowerCase().split("+").map((p) => p.trim()).filter(Boolean);
  const used = new Set();
  for (const combo of String(sequence || "").split(/\s+/).filter(Boolean)) {
    const parts = [...extra, ...combo.toLowerCase().split("+").map((p) => p.trim()).filter(Boolean)];
    const key = parts[parts.length - 1];
    const mods = new Set(parts.slice(0, -1));
    const cmdOrCtrl = ["cmd", "command", "meta", "ctrl", "control"].some((m) => mods.has(m));
    if (cmdOrCtrl && Object.hasOwn(CLIPBOARD_LETTERS, key)) used.add(CLIPBOARD_LETTERS[key]);
    else if (key === "insert" && mods.has("shift")) used.add("paste");
    else if (key === "insert" && (mods.has("ctrl") || mods.has("control"))) used.add("copy");
  }
  const notes = [];
  if (used.has("paste")) {
    notes.push(
      "Note: a paste shortcut sent as real OS input pastes whatever the system clipboard holds at that moment. Familiar never sets the clipboard, " +
        'and every other app on the computer shares it, so what landed can be stale or unrelated. For known text use type, or insert_text without input "os".'
    );
  }
  if (used.has("copy") || used.has("cut")) notes.push("Note: copy and cut sent as real OS input write to the system clipboard, which every other app on the computer shares.");
  return notes.join(" ");
}

/** What the result of real OS input should add about the checks it did not get. */
function osNote(action, a) {
  if (action === "left_click" || action === "double_click" || action === "triple_click") return OS_CLICK_NOTE;
  if (action === "type") return OS_TEXT_NOTE;
  if (action === "key") return osClipboardNote(a.text, a.modifiers);
  return "";
}

// --- computer { input: "os" } ------------------------------------------------------

async function osInput(args, ctx) {
  const { input: _input, ...a } = args;
  const action = a.action;
  if (!OS_POINTER_ACTIONS.has(action) && !OS_KEY_ACTIONS.has(action)) {
    return errorResult(
      "invalid_args",
      `input "os" works with ${[...OS_POINTER_ACTIONS, ...OS_KEY_ACTIONS].join(", ")}; not with ${String(action).slice(0, 30)}.`,
      "Leave input out for this action."
    );
  }
  if (OS_POINTER_ACTIONS.has(action)) {
    const c = a.coordinate;
    if (!Array.isArray(c) || c.length !== 2 || !c.every((n) => Number.isFinite(Number(n)))) {
      return errorResult(
        "invalid_args",
        `input "os" with ${action} needs coordinate [x, y] in viewport pixels; a ref is not enough.`,
        "Take a screenshot (or use find) to get the point, then repeat with coordinate."
      );
    }
  }
  if (OS_KEY_ACTIONS.has(action) && (typeof a.text !== "string" || !a.text)) {
    return errorResult("invalid_args", `input "os" with ${action} needs text.`);
  }
  if (!findHelper()) return notInstalled();
  // The same checks a computer call with this action gets (session, site
  // rules, prompts), and the facts Familiar for Mac needs.
  const check = { tabId: a.tabId, action };
  if (Array.isArray(a.coordinate)) check.coordinate = a.coordinate.map(Number);
  if (typeof a.text === "string") check.text = a.text;
  const checked = await ctx.callExtension("os_input_target", check);
  const facts = factsOf(checked);
  if (!facts) return checked;
  const params = { ...targetOf(facts), action };
  if (check.coordinate) params.coordinate = check.coordinate;
  if (typeof a.text === "string") params.text = a.text;
  if (typeof a.modifiers === "string" && a.modifiers) params.modifiers = a.modifiers;
  if (action === "scroll") {
    params.scroll_direction = a.scroll_direction || "down";
    params.scroll_amount = Number.isFinite(Number(a.scroll_amount)) ? Number(a.scroll_amount) : 3;
  }
  const notes = notesOf(checked);
  const r = await macRequest(ctx, "familiar/browser/input", params);
  if (r.failed) return withNotes(r.failed, notes);
  const result = fromMac(r.value);
  return withNotes(result, isErrorish(result) ? notes : [...notes, osNote(action, a)]);
}

// --- browser_ui --------------------------------------------------------------------

function dialogLine(dialogs) {
  if (!Array.isArray(dialogs) || !dialogs.length) return "";
  const list = dialogs
    .slice(0, 5)
    .map((d) => `${d.window}${d.title ? ` "${String(d.title).replace(/\s+/g, " ").slice(0, 60)}"` : ""}${d.role ? ` (${String(d.role).slice(0, 20)})` : ""}`)
    .join(", ");
  return `Native dialogs over this window: ${list}. Read one with browser_ui action "read" and window set to its id.`;
}

/** Every m<n> ref in a result's text blocks. */
function refsIn(result) {
  const out = new Set();
  for (const c of (result && Array.isArray(result.content) ? result.content : [])) {
    if (c && c.type === "text" && typeof c.text === "string") for (const m of c.text.matchAll(/\bm\d+\b/g)) out.add(m[0]);
  }
  return out;
}

async function browserUi(args, ctx) {
  const a = args || {};
  const action = a.action || "read";
  if (!UI_ACTIONS.includes(action)) return errorResult("invalid_args", `action must be one of ${UI_ACTIONS.join(", ")}.`);
  if ((action === "press" || action === "set_value") && !(typeof a.ref === "string" && /^m\d+$/.test(a.ref))) {
    return errorResult("invalid_args", `${action} needs ref, an element ref like "m12" from browser_ui read or find.`, "Call browser_ui with action \"read\" first.");
  }
  if (action === "set_value" && (a.value === undefined || a.value === null)) return errorResult("invalid_args", "set_value needs value.");
  if (action === "find" && !(typeof a.query === "string" && a.query.trim())) return errorResult("invalid_args", "find needs query.");
  if ((action === "press" || action === "set_value") && !pressable.has(a.ref)) {
    return errorResult(
      "not_supported",
      `${a.ref} is not a control of a native dialog, sheet or popup that browser_ui read last. browser_ui presses and sets only those; the browser window's own toolbar, address bar, tab strip and the page are off limits.`,
      'Read the dialog first (browser_ui action "read" with window set to the id read listed), then press a ref from that read. For the page, use the page tools.'
    );
  }
  if (!findHelper()) return notInstalled();

  const check = { tabId: a.tabId, action: UI_CHECK_AS[action], need_visible: false };
  if (action === "set_value") check.text = String(a.value);
  const checked = await ctx.callExtension("os_input_target", check);
  const facts = factsOf(checked);
  if (!facts) return checked;

  const notes = notesOf(checked);
  const found = await macRequest(ctx, "familiar/browser/window", targetOf(facts));
  if (found.failed) return withNotes(found.failed, notes);
  const win = found.value || {};
  if (!win.window) {
    return errorResult(
      "window_not_found",
      `Familiar for Mac could not find the ${facts.browser && facts.browser.name ? facts.browser.name : "browser"} window that holds tab ${facts.tab.tabId}.`,
      "Make sure the window is open and not minimized (set_tab_focus with focus_window: true), then repeat."
    );
  }
  const dialogs = Array.isArray(win.dialogs) ? win.dialogs : [];
  const allowed = new Set([win.window, ...dialogs.map((d) => d && d.window).filter(Boolean)]);
  let target = win.window;
  if (a.window !== undefined && a.window !== null && a.window !== "") {
    if (!allowed.has(a.window)) {
      return errorResult(
        "invalid_args",
        `window ${String(a.window).slice(0, 20)} is not this tab's browser window or one of its dialogs (${[...allowed].join(", ")}).`,
        "Leave window out, or pass an id browser_ui read listed."
      );
    }
    target = a.window;
  }

  let result;
  if (action === "read") result = await macTool(ctx, "mac_read", { window: target, scope: "window", filter: a.filter || "interactive" });
  else if (action === "find") result = await macTool(ctx, "mac_find", { query: a.query, window: target });
  else if (action === "press") result = await macTool(ctx, "mac_press", { ref: a.ref });
  else result = await macTool(ctx, "mac_set_value", { ref: a.ref, value: a.value });

  if ((action === "read" || action === "find") && !isErrorish(result)) {
    // A dialog named by the caller (a sheet shares its window's id, so the
    // id alone is not enough: it must be listed as a dialog and asked for).
    const fromDialog = a.window !== undefined && a.window !== null && a.window !== "" && dialogs.some((d) => d && d.window === target);
    pressable = fromDialog ? refsIn(result) : new Set();
  }

  const note = action === "read" || action === "find" ? dialogLine(dialogs) : "";
  if (!note || isErrorish(result)) return withNotes(result, notes);
  return withNotes({ ...result, content: [{ type: "text", text: note }, ...result.content] }, notes);
}

// --- browser_status ----------------------------------------------------------------

async function browserStatus(args, ctx) {
  const r = await ctx.callExtension("browser_status", args || {});
  let line;
  try {
    line = describeMacStatus(await macStatus());
  } catch (e) {
    line = `Familiar for Mac: could not be checked (${(e && e.message) || e})`;
  }
  if (!r || !Array.isArray(r.content) || isErrorish(r)) return r;
  const first = r.content.findIndex((c) => c && c.type === "text");
  if (first === -1) return r;
  const content = r.content.slice();
  content[first] = { ...content[first], text: `${content[first].text}\n${line}` };
  return { ...r, content };
}

// --- native dialogs ------------------------------------------------------------------

/**
 * A browser tool failed on a tab: if Familiar for Mac is running and sees a
 * native dialog over that tab's window, say so and name the window. Never
 * starts Familiar for Mac for this.
 */
export async function afterCall(toolName, args, result, ctx) {
  if (NO_DIALOG_CHECK.has(toolName)) return undefined;
  const tabId = args && Number.isInteger(args.tabId) ? args.tabId : null;
  if (tabId === null || (!isErrorish(result) && !/timed out/i.test(textOf(result)))) return undefined;
  if (!findHelper() || !socketPresent(socketPath())) return undefined;
  const facts = factsOf(await ctx.callExtension("window_map", { tabId }));
  if (!facts || !facts.tab) return undefined;
  const l = macLink(ctx);
  let win;
  try {
    win = await l.request("familiar/browser/window", targetOf(facts), { timeoutMs: 5000, signal: ctx && ctx.signal });
  } catch {
    return undefined;
  }
  const dialogs = win && Array.isArray(win.dialogs) ? win.dialogs.filter((d) => d && d.window) : [];
  if (!dialogs.length) return undefined;
  const d = dialogs[0];
  const what = `${d.title ? `"${String(d.title).replace(/\s+/g, " ").slice(0, 80)}"` : "a dialog"}${d.role ? ` (${String(d.role).slice(0, 20)})` : ""}`;
  const was = textOf(result).replace(/^Error(?: \[[a-z_]+\])?:\s*/, "").split("\n", 1)[0].slice(0, 200);
  return errorResult(
    "native_dialog",
    `A native dialog of the browser, ${what}, is open over tab ${tabId}, and browser tools cannot reach it. (${toolName} said: ${was})`,
    `use familiar-mac mac_read ${d.window} to answer it, or browser_ui with tabId ${tabId} and window "${d.window}".`
  );
}

// --- schemas -----------------------------------------------------------------------

export function extendTools(api) {
  if (!findHelper()) return;
  const z = api.z;
  api.addParams("computer", {
    input: z
      .enum(["browser", "os"])
      .optional()
      .describe(
        'Where the input comes from. "browser" (default): the browser\'s own input, which also works on background tabs. ' +
          '"os": a real macOS click, scroll or keystroke through Familiar for Mac, for sites that ignore the browser\'s input. ' +
          "With os the tab must be the one its window shows (a tab behind this group's own tabs is brought forward), the real pointer may move, and only the click actions, hover, scroll, type and key work; pointer actions need coordinate. " +
          "The page-side checks of browser input (the Focus line after a click, type's focus check and read back) do not run with os: confirm with a screenshot."
      )
  });
  api.addTool({
    name: "browser_ui",
    description:
      "Read and press the browser's own dialogs around a tab, which the page tools cannot reach: the print sheet, the operating system's file chooser and other native dialogs and popups over the window. " +
      'Works through Familiar for Mac. Start with action "read": it lists the window\'s controls and any native dialog over the window (w<id>); read that dialog with window set to its id, then press or set_value a ref (m<n>) from that read. ' +
      "Only refs from a dialog read can be pressed or set: the window's own toolbar, address bar and tab strip cannot. The window must show one of this session's tabs, and it refuses windows where one of Familiar's own pages is open; Familiar's permission prompts are for the user.",
    paramShape: {
      tabId: z.number().describe("A tab of this session; browser_ui works on the browser window that holds it."),
      action: z
        .enum(["read", "find", "press", "set_value"])
        .optional()
        .describe("read (default) lists controls with refs; find looks for controls matching query; press presses ref; set_value sets ref to value."),
      window: z.string().optional().describe('A native dialog\'s window id ("w5103") that read listed, to read or search it instead of the browser window.'),
      query: z.string().optional().describe("Words to look for, for find."),
      ref: z.string().optional().describe('Element ref like "m12" from read or find, for press and set_value.'),
      value: z.union([z.string(), z.number(), z.boolean()]).optional().describe("The value for set_value: text, a number, or true/false for a checkbox."),
      filter: z.enum(["interactive", "auto", "all"]).optional().describe("For read: interactive (default) keeps controls only, auto drops layout noise, all keeps everything.")
    }
  });
}

export const timeouts = {
  // Familiar for Mac may start first (up to 10 s), then read or act.
  browser_ui: 120000
};

export const localTools = {
  async computer(args, ctx) {
    const a = args || {};
    if (a.input === "os") return osInput(a, ctx);
    if (a.input !== undefined && a.input !== null && a.input !== "browser") {
      return errorResult("invalid_args", 'input must be "browser" or "os".');
    }
    const { input: _drop, ...rest } = a;
    return ctx.callExtension("computer", rest);
  },
  browser_ui: browserUi,
  browser_status: browserStatus
};
