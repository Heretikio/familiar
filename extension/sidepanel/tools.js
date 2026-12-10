// The tools the side panel's model sees, and how each maps to worker tools.
//
// The panel does not hand a small model the MCP schemas: there are too many of
// them, they are nested, and they ask for a tabId the model would have to
// track. It offers a short flat set instead. The panel fills in tabId (the tab
// it is attached to). toWorkerCalls() is pure and validates arguments, so a
// bad call becomes a short error the model can act on, never an exception.

import { oneLine, TITLE_MAX, URL_MAX } from "./prompt.js";

const S = (description, extra = {}) => ({ type: "string", description, ...extra });
const N = (description, extra = {}) => ({ type: "number", description, ...extra });
const B = (description) => ({ type: "boolean", description });

/** Every model tool. `when` limits a tool to a config flag. */
export const MODEL_TOOLS = [
  {
    name: "open_url",
    description: "Open a web address in the current tab, or in a new tab with new_tab true. Also accepts 'back' and 'forward'.",
    parameters: { url: S("http(s) address, or 'back' / 'forward'"), new_tab: B("open in a new tab (default false)") },
    required: ["url"]
  },
  {
    name: "read_page",
    description: "List the page's elements with refs to act on. interactive_only (default true) lists only buttons, links and fields.",
    parameters: { interactive_only: B("only interactive elements (default true)") },
    required: []
  },
  {
    name: "get_text",
    description: "Read the main text of the page.",
    parameters: {},
    required: []
  },
  {
    name: "find",
    description: "Find elements matching a short description, such as 'search box' or 'Sign in button'. Returns refs.",
    parameters: { query: S("what to look for") },
    required: ["query"]
  },
  {
    name: "click",
    description: "Click an element by ref (preferred), or at x, y in the viewport. double true double-clicks.",
    parameters: { ref: S("element ref such as ref_12"), x: N("x in pixels"), y: N("y in pixels"), double: B("double-click (default false)") },
    required: []
  },
  {
    name: "type_text",
    description: "Type text, into the element ref if given (it is clicked first). submit true presses Enter afterwards.",
    parameters: { text: S("text to type"), ref: S("element ref to type into"), submit: B("press Enter after typing (default false)") },
    required: ["text"]
  },
  {
    name: "fill",
    description: "Set a form field, select box or checkbox by ref to a value.",
    parameters: { ref: S("element ref"), value: S("the value (true or false for a checkbox)") },
    required: ["ref", "value"]
  },
  {
    name: "press_key",
    description: "Press keys, such as 'Enter', 'Escape', 'Tab' or 'ctrl+a'. Separate several keys with spaces.",
    parameters: { keys: S("key or key combination") },
    required: ["keys"]
  },
  {
    name: "scroll",
    description: "Scroll the page up, down, left or right. amount is 1 to 10 (default 3).",
    parameters: { direction: S("up, down, left or right", { enum: ["up", "down", "left", "right"] }), amount: N("1 to 10 (default 3)") },
    required: ["direction"]
  },
  {
    name: "wait",
    description: "Wait for the page, up to 10 seconds.",
    parameters: { seconds: N("seconds to wait, at most 10") },
    required: ["seconds"]
  },
  {
    name: "screenshot",
    description: "Take a screenshot of the tab to look at it.",
    parameters: {},
    required: [],
    when: "vision"
  },
  {
    name: "tabs",
    description: "Manage tabs: action list, new (opens and switches to a new tab), close (tabId), or use (switch to tabId from the list).",
    parameters: { action: S("list, new, close or use", { enum: ["list", "new", "close", "use"] }), tabId: N("tab id for close or use") },
    required: ["action"]
  },
  {
    name: "run_javascript",
    description: "Run JavaScript in the page and return its result. Use only when the other tools cannot do it.",
    parameters: { code: S("JavaScript expression or statements; the last value is returned") },
    required: ["code"],
    when: "allowJavascript"
  }
];

/** The model tools offered under this config. */
export function modelTools(config = {}) {
  return MODEL_TOOLS.filter((t) => !t.when || config[t.when] === true);
}

export function modelToolNames(config = {}) {
  return modelTools(config).map((t) => t.name);
}

/** OpenAI function-calling schemas for native tool mode. */
export function openAiTools(config = {}) {
  return modelTools(config).map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: { type: "object", properties: t.parameters, required: t.required }
    }
  }));
}

/** The same list as text, for JSON tool mode's system prompt. */
export function toolsAsText(config = {}) {
  return modelTools(config)
    .map((t) => {
      const args = Object.entries(t.parameters).map(([k, p]) => `${k}${t.required.includes(k) ? "" : "?"}: ${p.type}`);
      return `- ${t.name}(${args.join(", ")}): ${t.description}`;
    })
    .join("\n");
}

// --- argument helpers: tolerant of what a small model sends ---------------

function present(v) {
  return v !== undefined && v !== null && v !== "";
}

function toNumber(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function toBool(v, dflt) {
  if (v === true || v === "true" || v === 1 || v === "yes") return true;
  if (v === false || v === "false" || v === 0 || v === "no") return false;
  return dflt;
}

/** "ref_3", "3", 3, "[ref_3]" -> "ref_3". null when it does not look like a ref. */
export function normalizeRef(v) {
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return `ref_${v}`;
  if (typeof v !== "string") return null;
  const s = v.trim().replace(/^\[|\]$/g, "").trim();
  if (/^\d+$/.test(s)) return `ref_${s}`;
  if (/^[A-Za-z][\w-]{0,63}$/.test(s)) return s;
  return null;
}

function bad(message) {
  return { error: message };
}

const NEEDS_TAB = new Set(["open_url", "read_page", "get_text", "find", "click", "type_text", "fill", "press_key", "scroll", "wait", "screenshot", "run_javascript"]);

/**
 * toWorkerCalls(name, args, ctx) -> [{ tool, args, newTabFromPrevious? }] or { error }
 *
 * ctx: { tabId, config, maxChars, sessionTabs, viewport }
 *   sessionTabs: tab ids tabs_context_mcp listed for this session (for "use")
 *   viewport:    { width, height } when known (for scroll)
 * Pure: no I/O, no throw.
 */
export function toWorkerCalls(name, rawArgs, ctx = {}) {
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
  const config = ctx.config || {};
  const offered = modelToolNames(config);
  if (!MODEL_TOOLS.some((t) => t.name === name)) {
    return bad(`Unknown tool "${oneLine(name, 40)}". Use one of: ${offered.join(", ")}.`);
  }
  if (name === "screenshot" && config.vision !== true) return bad("screenshot is not available because vision is off. Use read_page or find.");
  if (name === "run_javascript" && config.allowJavascript !== true) return bad("run_javascript is turned off in the settings. Use the other tools.");
  const tabId = ctx.tabId;
  const newTab = name === "open_url" && toBool(args.new_tab ?? args.newTab, false);
  if (NEEDS_TAB.has(name) && !newTab && (typeof tabId !== "number" || !Number.isInteger(tabId))) {
    return bad("No tab is attached. Use open_url with new_tab true, or tabs with action new, or ask the user to click 'Use this tab'.");
  }
  const maxChars = Math.max(1000, Number(ctx.maxChars) || 20000);

  switch (name) {
    case "open_url": {
      const url = args.url ?? args.href ?? args.link ?? args.address;
      if (typeof url !== "string" || !url.trim()) return bad('open_url needs url, for example {"url": "https://example.com"}.');
      const u = url.trim();
      if (u !== "back" && u !== "forward") {
        const scheme = (u.match(/^([a-z][a-z0-9+.-]*):/i) || [])[1];
        // A bare "host:port" parses as a scheme; only real schemes are refused.
        if (scheme && !/^https?$/i.test(scheme) && !/^[a-z0-9.-]+:\d+/i.test(u)) {
          return bad(`open_url only opens http and https addresses (got ${scheme}:).`);
        }
      }
      if (newTab) return [{ tool: "tabs_create_mcp", args: {} }, { tool: "navigate", args: { url: u }, newTabFromPrevious: true }];
      return [{ tool: "navigate", args: { url: u, tabId } }];
    }
    case "read_page": {
      const interactive = toBool(args.interactive_only ?? args.interactiveOnly, true);
      return [{ tool: "read_page", args: { tabId, filter: interactive ? "interactive" : "all", max_chars: maxChars } }];
    }
    case "get_text":
      return [{ tool: "get_page_text", args: { tabId, max_chars: maxChars } }];
    case "find": {
      const q = args.query ?? args.text ?? args.q ?? args.description;
      if (typeof q !== "string" || !q.trim()) return bad('find needs query, for example {"query": "search box"}.');
      return [{ tool: "find", args: { tabId, query: q.trim().slice(0, 200) } }];
    }
    case "click": {
      const action = toBool(args.double, false) ? "double_click" : "left_click";
      if (present(args.ref)) {
        const ref = normalizeRef(args.ref);
        if (!ref) return bad(`click: "${oneLine(String(args.ref), 40)}" is not a ref. Use a ref from read_page or find, such as ref_12.`);
        return [{ tool: "computer", args: { tabId, action, ref } }];
      }
      let x = toNumber(args.x);
      let y = toNumber(args.y);
      if ((x === null || y === null) && Array.isArray(args.coordinate)) {
        x = toNumber(args.coordinate[0]);
        y = toNumber(args.coordinate[1]);
      }
      if (x === null || y === null) return bad("click needs ref (from read_page or find), or both x and y.");
      if (x < 0 || y < 0) return bad("click: x and y must be 0 or more.");
      return [{ tool: "computer", args: { tabId, action, coordinate: [Math.round(x), Math.round(y)] } }];
    }
    case "type_text": {
      const text = args.text ?? args.value;
      if (typeof text !== "string" && typeof text !== "number") return bad('type_text needs text, for example {"text": "hello", "ref": "ref_4"}.');
      const s = String(text);
      if (!s) return bad("type_text: text is empty.");
      const calls = [];
      if (present(args.ref)) {
        const ref = normalizeRef(args.ref);
        if (!ref) return bad(`type_text: "${oneLine(String(args.ref), 40)}" is not a ref. Use a ref from read_page or find.`);
        calls.push({ tool: "computer", args: { tabId, action: "left_click", ref } });
      }
      calls.push({ tool: "computer", args: { tabId, action: "type", text: s } });
      if (toBool(args.submit, false)) calls.push({ tool: "computer", args: { tabId, action: "key", text: "Enter" } });
      return calls;
    }
    case "fill": {
      if (!present(args.ref)) return bad('fill needs ref and value, for example {"ref": "ref_5", "value": "Paris"}.');
      const ref = normalizeRef(args.ref);
      if (!ref) return bad(`fill: "${oneLine(String(args.ref), 40)}" is not a ref. Use a ref from read_page or find.`);
      if (args.value === undefined || args.value === null) return bad("fill needs value.");
      const v = typeof args.value === "boolean" || typeof args.value === "number" ? args.value : String(args.value);
      return [{ tool: "form_input", args: { tabId, ref, value: v } }];
    }
    case "press_key": {
      const keys = args.keys ?? args.key ?? args.text;
      if (typeof keys !== "string" || !keys.trim()) return bad('press_key needs keys, for example {"keys": "Enter"}.');
      return [{ tool: "computer", args: { tabId, action: "key", text: keys.trim() } }];
    }
    case "scroll": {
      const dir = String(args.direction ?? args.dir ?? "down").toLowerCase().trim();
      if (!["up", "down", "left", "right"].includes(dir)) return bad("scroll: direction must be up, down, left or right.");
      let amount = toNumber(args.amount);
      amount = amount === null ? 3 : Math.min(10, Math.max(1, Math.round(amount)));
      const vp = ctx.viewport && ctx.viewport.width > 0 && ctx.viewport.height > 0 ? ctx.viewport : null;
      // Without a known viewport, a point that is inside any normal window.
      const coordinate = vp ? [Math.round(vp.width / 2), Math.round(vp.height / 2)] : [400, 300];
      return [{ tool: "computer", args: { tabId, action: "scroll", coordinate, scroll_direction: dir, scroll_amount: amount } }];
    }
    case "wait": {
      let s = toNumber(args.seconds ?? args.duration ?? args.time);
      if (s === null) return bad('wait needs seconds, for example {"seconds": 2}.');
      s = Math.min(10, Math.max(0.1, s));
      return [{ tool: "computer", args: { tabId, action: "wait", duration: s } }];
    }
    case "screenshot":
      return [{ tool: "computer", args: { tabId, action: "screenshot" } }];
    case "tabs": {
      const action = String(args.action ?? "").toLowerCase().trim();
      if (action === "list") return [{ tool: "tabs_context_mcp", args: {} }];
      if (action === "new") return [{ tool: "tabs_create_mcp", args: {}, switchToNew: true }];
      const id = toNumber(args.tabId ?? args.tab_id ?? args.id);
      if (action === "close") {
        if (id === null) return bad('tabs close needs tabId, for example {"action": "close", "tabId": 12}.');
        return [{ tool: "tabs_close_mcp", args: { tabId: id } }];
      }
      if (action === "use") {
        if (id === null) return bad('tabs use needs tabId from tabs list, for example {"action": "use", "tabId": 12}.');
        const allowed = Array.isArray(ctx.sessionTabs) ? ctx.sessionTabs : [];
        if (!allowed.includes(id)) {
          return bad(`Tab ${id} is not one of this chat's tabs${allowed.length ? ` (${allowed.join(", ")})` : ""}. Only the user can hand the chat another tab, with 'Use this tab'.`);
        }
        return [{ tool: "(use)", args: { tabId: id } }];
      }
      return bad("tabs: action must be list, new, close or use.");
    }
    case "run_javascript": {
      const code = args.code ?? args.script ?? args.js;
      if (typeof code !== "string" || !code.trim()) return bad("run_javascript needs code.");
      return [{ tool: "javascript_tool", args: { tabId, action: "javascript_exec", text: code } }];
    }
  }
  return bad(`Unknown tool "${oneLine(name, 40)}".`);
}

// --- running a model tool against the worker ------------------------------

/** The tabs listed in a tabs_context_mcp result's first JSON line. */
export function parseTabContext(text) {
  // The JSON line is first in tabs_context_mcp, after a status line in
  // tabs_create_mcp and tabs_close_mcp.
  for (const line of String(text || "").split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const j = JSON.parse(line);
      if (j && Array.isArray(j.availableTabs)) return j.availableTabs.filter((t) => t && Number.isInteger(t.tabId));
    } catch {}
  }
  return null;
}

/** Text of a result's text blocks joined. */
function resultText(result) {
  return ((result && result.content) || [])
    .filter((c) => c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

function isError(result) {
  if (!result) return true;
  if (result.isError === true) return true;
  const head = resultText(result).trim().split("\n", 1)[0];
  return (
    /^Error\b/.test(head) ||
    /is not in the MCP group\.?$/.test(head) ||
    /^(Could not|Failed to|Invalid URL:|No element found|Unknown (tool|computer action)|Nothing closed: none of the tabs|No tab to close:)\b/.test(head) ||
    /\bis required for\b/.test(head)
  );
}

const UNTRUSTED_OPEN = "<untrusted_page_content>";
const UNTRUSTED_CLOSE = "</untrusted_page_content>";

/**
 * Put page text inside exactly one untrusted wrapper: this one.
 *
 * The text may already carry a wrapper from the permissions package, or a
 * forged one written by the page. The two cannot be told apart here, so
 * neither is trusted: a leading opening tag is dropped, every other tag is
 * defused, and the whole text goes inside a fresh wrapper. Nothing a page
 * writes can then close the wrapper early or sit outside it.
 */
export function wrapUntrusted(text) {
  let s = String(text || "");
  s = s.replace(/^\s*<untrusted_page_content\b[^>\n]*>[ \t]*\n?/i, "");
  s = s.replace(/<(\s*\/?\s*untrusted_page_content)/gi, "&lt;$1");
  return `${UNTRUSTED_OPEN}\n${s}\n${UNTRUSTED_CLOSE}`;
}

function cut(text, max) {
  const s = String(text || "");
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n[cut at ${max} characters]`;
}

function tabLines(tabs, currentId) {
  if (!tabs.length) return "No tabs in this chat's group.";
  return tabs
    .map((t) => `tabId ${t.tabId}${t.tabId === currentId ? " (current)" : ""}: "${oneLine(t.title || "Untitled", TITLE_MAX)}" "${oneLine(t.url || "", URL_MAX)}"`)
    .join("\n");
}

const PAGE_TEXT_TOOLS = new Set(["read_page", "get_text", "find", "run_javascript"]);
// Results of the other tools are short status lines. They can still carry a
// little page text (the element that was hit, a change summary), so they are
// capped: a page cannot push a long text at the model through a click.
const STATUS_MAX = 2000;

/**
 * Run one model tool call: map it, run the worker calls in order, and turn the
 * outcome into one result for the model.
 *
 * runModelTool({ name, args, ctx, callWorker }) -> { content, isError, invalidArgs, tabChanged }
 *   callWorker(tool, args) -> Promise<result>   (the bridge; never rejects)
 *   ctx is the panel's attachment state and is updated in place:
 *     ctx.tabId changes on tabs new / use / open_url new_tab,
 *     ctx.viewport is learned from read_page.
 *   ctx.onTabChange(tabId) is called when the tab changes.
 */
export async function runModelTool({ name, args, ctx, callWorker }) {
  const c = ctx || {};
  const maxChars = Math.max(1000, Number(c.maxChars) || 20000);
  const tabsAction = name === "tabs" && args ? String(args.action || "").toLowerCase().trim() : "";
  // "use" may only pick a tab the session already has: ask the worker which.
  if (tabsAction === "use") {
    const listed = await callWorker("tabs_context_mcp", {});
    c.sessionTabs = (parseTabContext(resultText(listed)) || []).map((t) => t.tabId);
  }
  const mapped = toWorkerCalls(name, args, c);
  if (!Array.isArray(mapped)) {
    return { content: [{ type: "text", text: `Error [invalid_args]: ${mapped.error}` }], isError: true, invalidArgs: true };
  }
  let last = null;
  let tabChanged = false;
  const notes = [];
  for (let i = 0; i < mapped.length; i++) {
    const step = mapped[i];
    if (step.tool === "(use)") {
      c.tabId = step.args.tabId;
      tabChanged = true;
      if (typeof c.onTabChange === "function") c.onTabChange(c.tabId);
      last = { content: [{ type: "text", text: `Now using tab ${c.tabId}.` }] };
      continue;
    }
    const wargs = { ...step.args };
    if (step.newTabFromPrevious) {
      if (typeof c.tabId !== "number") return { content: [{ type: "text", text: "Error [no_tab]: The new tab was not created." }], isError: true };
      wargs.tabId = c.tabId;
    }
    const result = await callWorker(step.tool, wargs);
    last = result;
    if (isError(result)) {
      const prefix = mapped.length > 1 ? `Step ${i + 1} of ${mapped.length} (${step.tool}) failed. ` : "";
      const t = resultText(result) || "Error: the tool failed without a message.";
      let text;
      if (name === "run_javascript" && !/^Error \[/.test(t)) {
        // The exception text comes from the page.
        text = `Error: the script failed.\n${wrapUntrusted(cut(t, STATUS_MAX))}`;
      } else {
        // A structured error keeps its first line intact so codes stay matchable.
        text = cut(/^Error \[/.test(t) ? t + (prefix ? `\n(${prefix.trim()})` : "") : prefix + t, STATUS_MAX);
      }
      return { content: [{ type: "text", text }], isError: true, tabChanged };
    }
    if (step.tool === "tabs_create_mcp") {
      const m = resultText(result).match(/Tab ID:\s*(\d+)/);
      if (m) {
        c.tabId = Number(m[1]);
        tabChanged = true;
        if (typeof c.onTabChange === "function") c.onTabChange(c.tabId);
        notes.push(`Opened tab ${c.tabId} and switched to it.`);
      }
    }
    if (step.tool === "tabs_close_mcp" && step.args.tabId === c.tabId) {
      c.tabId = null;
      tabChanged = true;
      if (typeof c.onTabChange === "function") c.onTabChange(null);
    }
    if (step.tool === "read_page") {
      const vp = resultText(result).match(/Viewport:\s*(\d+)x(\d+)/);
      if (vp) c.viewport = { width: Number(vp[1]), height: Number(vp[2]) };
    }
  }

  // Shape the final result for the model.
  let text = resultText(last);
  const images = ((last && last.content) || []).filter((x) => x && x.type === "image" && typeof x.data === "string");
  if (name === "tabs" && tabsAction !== "use") {
    const tabs = parseTabContext(text);
    if (!tabs && /^No MCP tab group exists/.test(text)) {
      text = "This chat has no tabs yet. Use tabs with action new, or open_url with new_tab true.";
    } else if (tabs) {
      const head = text.split("\n", 1)[0];
      const status = head.startsWith("{") ? "" : oneLine(head, 300);
      text = [notes.length ? notes.join(" ") : status, tabLines(tabs, c.tabId)].filter(Boolean).join("\n");
    } else {
      text = [notes.join(" "), oneLine(text, 400)].filter(Boolean).join("\n");
    }
  } else if (name === "open_url") {
    const first = text.split("\n", 1)[0];
    text = [notes.join(" "), oneLine(first, 400)].filter(Boolean).join("\n");
  } else if (name === "type_text") {
    text = text.split("\n", 1)[0] + (mapped.length > 1 ? ` (${mapped.map((m) => m.args.action).join(", then ")})` : "");
  } else if (PAGE_TEXT_TOOLS.has(name)) {
    text = wrapUntrusted(cut(text, maxChars));
  } else {
    text = cut(notes.length ? `${notes.join(" ")}\n${text}` : text, STATUS_MAX);
  }
  const content = [{ type: "text", text: cut(text, maxChars + 200) }];
  for (const im of images) content.push({ type: "image", data: im.data, mimeType: im.mimeType || "image/jpeg" });
  return { content, isError: false, tabChanged };
}
