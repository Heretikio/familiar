// Familiar fork, permissions: the gate in front of every tool (order 800),
// the set_config protection, the shortcuts_save prompt and update_plan.
//
// Two rules shape everything here:
//   1. A decision the user made is remembered and never asked twice.
//   2. A call never hangs on a prompt nobody sees: it waits at most
//      permission_prompt_timeout_s (5 to 40 s) and then returns an error
//      that says exactly what the user has to do.
//
// In skip mode with no deny or ask rules (the default) the gate reads the
// config and calls the tool: no tab lookup, no storage read, no prompt.

import { decide, effectiveMode, anyModeAsks, oneLine, hashString, pageHost, resolveNavigate, isDataUrl, sitelessLabel } from "./engine.js";
import { classify, describeAction, isProtectedKey, isAlwaysProtectedKey, tabIdOf } from "./classify.js";
import { validatePlanDomains, planText, planKey } from "./plan.js";
import { PROFILE_KEY, activeProfile, gateDefault, isGateKey, isLoosening, profileOf } from "../profile.js";

export const DEFAULT_SENSITIVE_WORDS =
  "buy, purchase, pay, order, checkout, subscribe, delete, remove, send, submit, publish, post, confirm, transfer, sign, authorize, authorise, accept, agree, unsubscribe, cancel";

const SENSITIVE_FIELD =
  /pass(?:word|wd|code|phrase)?|\bpwd\b|card.?(?:num|no\b|number)|\bcc.?(?:num|number|csc|cvv)|cvv|cvc|\bcsc\b|security.?code|\bssn\b|social.?sec|\botp\b|one.?time|\btotp\b|\b2fa\b|\bmfa\b|verification.?code|auth.?code|\bpin\b/i;

const PROBE_LIMIT_MS = 1500;

/** The session a call belongs to, as a stable string. */
export function sessionKey(meta) {
  const m = meta || {};
  if (m.session) return String(m.session);
  if (m.clientId) return `client-${m.clientId}`;
  return String(m.source || "unknown");
}

export function parseWords(str) {
  const src = typeof str === "string" ? str : DEFAULT_SENSITIVE_WORDS;
  return src
    .split(/[,\n]/)
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The first sensitive word found in text as a whole word, or null. */
export function findSensitiveWord(text, words) {
  const t = typeof text === "string" ? text : "";
  if (!t) return null;
  for (const w of words) {
    if (new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRe(w)}($|[^\\p{L}\\p{N}_])`, "iu").test(t)) return w;
  }
  return null;
}

/** Luhn check, for typed text that looks like a card number. */
function luhn(digits) {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/** Typed text that is itself a secret: a card number or a US SSN. */
export function valueLooksSecret(value) {
  if (typeof value !== "string" && typeof value !== "number") return false;
  const s = String(value).trim();
  if (/^\d{3}-\d{2}-\d{4}$/.test(s)) return true;
  if (/^[\d -]{13,23}$/.test(s)) {
    const digits = s.replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return true;
  }
  return false;
}

/** A described element (pointInfo's hit) that looks like a secret field. */
export function fieldLooksSensitive(hit) {
  if (!hit) return false;
  const a = hit.attrs || {};
  if (String(a.type || "").toLowerCase() === "password") return true;
  const hay = [a.name, a.id, a["aria-label"], a["data-testid"], a["data-test"]].filter(Boolean).join(" ");
  return SENSITIVE_FIELD.test(hay);
}

/**
 * Whether an action is sensitive. target is what describeTarget found (or
 * null: an element that cannot be described is treated as not sensitive).
 * Returns { sensitive, why }.
 */
export function assessSensitive(type, tool, args, target, words) {
  const a = args || {};
  if (type === "upload") return { sensitive: true, why: "a file upload" };
  if (type === "script") return { sensitive: true, why: "running JavaScript on the page" };
  if (type === "click") {
    if (tool === "handle_dialog") {
      const d = target && target.dialog;
      // The tool itself also reads the string "true" as true.
      const accepting = a.action === "accept" || a.accept === true || a.accept === "true";
      const w = accepting && d ? findSensitiveWord(d.message, words) : null;
      return w ? { sensitive: true, why: `accepting a dialog that mentions "${w}"` } : { sensitive: false, why: "" };
    }
    const hit = target && target.hit;
    if (!hit) return { sensitive: false, why: "" };
    const attrs = hit.attrs || {};
    const submit = String(attrs.type || "").toLowerCase() === "submit" ? "submit" : "";
    const w = findSensitiveWord([hit.text, attrs["aria-label"], submit].filter(Boolean).join(" | "), words);
    return w ? { sensitive: true, why: `a click on an element that says "${w}"` } : { sensitive: false, why: "" };
  }
  if (type === "type") {
    const typed = tool === "form_input" ? a.value : a.action === "type" || a.action === "insert_text" ? a.text : null;
    if (valueLooksSecret(typed)) return { sensitive: true, why: "typing what looks like a card number or SSN" };
    if (target && fieldLooksSensitive(target.hit)) return { sensitive: true, why: "typing into a password, card, code or ID field" };
    return { sensitive: false, why: "" };
  }
  return { sensitive: false, why: "" };
}

/** Fingerprint of one exact call: tool, action, ref or coordinate, value hash. */
export function fingerprint(tool, args) {
  const a = args || {};
  // Both, when a call gives both: the computer tool acts at the coordinate
  // then, so an approval for (ref, point A) must not also cover (ref, point B).
  const where = JSON.stringify([typeof a.ref === "string" ? a.ref : null, Array.isArray(a.coordinate) ? a.coordinate : null]);
  const what = a.text ?? a.value ?? a.code ?? a.text_to_type ?? a.paths ?? a.imageId ?? a.url ?? "";
  return hashString(JSON.stringify([tool, a.action || "", where, a.start_coordinate || null, hashString(JSON.stringify(what))]));
}

/** Plain-words element label for the prompt: role or tag, and its own text. */
export function elementLabel(target) {
  if (!target) return "";
  if (target.dialog) return `${oneLine(target.dialog.type || "", 20)} dialog "${oneLine(target.dialog.message, 200)}"`;
  if (target.offscreen) return "an element that is off screen (not checked yet)";
  const h = target.hit;
  if (!h) return "";
  const a = h.attrs || {};
  const kind = oneLine(a.role || (a.type && h.tag === "input" ? `${h.tag} ${a.type}` : h.tag) || "element", 30);
  const text = oneLine(h.text || a["aria-label"] || a.name || "", 80);
  return text ? `${kind} "${text}"` : kind;
}

/**
 * A long text for the prompt: the start of it, and how long it really is.
 * The user approves the whole thing, so a text that does not fit must say so;
 * otherwise the part that matters could be put past the cut.
 */
export function excerpt(value, max, quote = '"') {
  const full = oneLine(value === undefined || value === null ? "" : String(value), Infinity);
  const shown = `${quote}${oneLine(full, max)}${quote}`;
  return full.length > max ? `${shown} (${full.length} characters in all, only the start is shown)` : shown;
}

/** What the extension itself can say about the call (no model text). */
export function callDetail(tool, args) {
  const a = args || {};
  if (tool === "navigate" || tool === "tabs_create_mcp") return a.url ? `URL "${oneLine(a.url, 200)}"` : "";
  if (tool === "javascript_tool") {
    if (!(typeof a.text === "string" && a.text.trim()) && a.run_id) return `Reads the result of script run ${excerpt(a.run_id, 40)}`;
    if (!(typeof a.text === "string" && a.text.trim()) && (a.read_store || a.store_key)) return "Reads the values scripts saved for this tab";
    return `Code ${excerpt(a.text ?? a.code ?? "", 600)}`;
  }
  if (tool === "form_input") {
    if (typeof a.value === "boolean") return `Sets the field to ${a.value}`;
    return `Sets a value of ${String(a.value ?? "").length} character(s)`;
  }
  if (tool === "computer" && a.action === "type") return `Types ${String(a.text ?? "").length} character(s)`;
  if (tool === "computer" && a.action === "insert_text") return `Inserts ${String(a.text ?? "").length} character(s)`;
  if (tool === "computer" && a.action === "key") return `Keys "${oneLine(a.text ?? "", 60)}"`;
  if (tool === "computer" && Array.isArray(a.coordinate)) return `At (${a.coordinate.map(Number).join(", ")})`;
  if (tool === "file_upload") return `Files ${oneLine((Array.isArray(a.paths) ? a.paths : []).join(", "), 200)}`;
  return "";
}

export function promptTimeoutMs(cfg) {
  const s = Number(cfg && cfg.permission_prompt_timeout_s);
  const v = Number.isFinite(s) ? Math.min(40, Math.max(5, s)) : 30;
  return v * 1000;
}

function capitalize(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function withLimit(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    })
  ]);
}

/**
 * createGate(familiar, { store, prompts, timeoutMs })
 * timeoutMs overrides permission_prompt_timeout_s (tests only).
 */
export function createGate(familiar, { store, prompts, timeoutMs = null, chromeApi = null }) {
  const chromeRef = () => chromeApi || globalThis.chrome;
  const lastHost = new Map(); // `${session}|${tabId}` -> host at the last allowed mutating action

  const core = () => familiar.core || {};
  const debugLog = (detail, extra) => {
    try {
      const c = core();
      if (typeof c.debugLog === "function") c.debugLog("tool", `permissions ${detail}`, extra);
    } catch {}
  };

  async function configReady() {
    const h = core().configHydrated;
    if (h && typeof h.then === "function") await h;
  }

  // Security settings are read without a tab id, so a per-tab override
  // cannot weaken them.
  const readConfig = () => familiar.config();
  const waitMs = (cfg) => (timeoutMs !== null ? timeoutMs : promptTimeoutMs(cfg));

  // --- results ---------------------------------------------------------------

  function blocked(host, rule, cfg) {
    if (rule === "deny") {
      return familiar.error("site_blocked", `${host} is on your blocked list.`, "Ask the user to change it in the Familiar Permissions settings if this site should be allowed.");
    }
    return familiar.error(
      "site_blocked",
      `${host} is not on your allowed list (site_policy is ${cfg.site_policy}).`,
      "Ask the user to add it as allowed in the Familiar Permissions settings."
    );
  }

  function denied(action, host) {
    const where = host ? ` on ${host}` : "";
    return familiar.error("permission_denied", `The user declined ${action}${where}. Do not retry without asking the user.`);
  }

  function required(action, host, planHint) {
    const where = host ? ` on ${host}` : "";
    let hint = "Ask the user to answer the Familiar permission prompt, then call this tool again.";
    if (planHint) hint += " update_plan can approve several sites at once.";
    return familiar.error("permission_required", `Waiting for the user to approve ${action}${where} in the browser. The prompt is still open.`, hint);
  }

  function history(entry) {
    store.addHistory(entry).catch?.(() => {});
  }

  function prependNote(result, note) {
    if (!note) return result;
    const r = familiar.normalizeResult(result);
    const content = r.content.slice();
    const i = content.findIndex((b) => b && b.type === "text");
    if (i === -1) content.unshift({ type: "text", text: note });
    // A failed call keeps its first line (callers that stop on the first
    // error read it there); the note goes after it.
    else if (familiar.isErrorResult(r)) content[i] = { ...content[i], text: `${content[i].text}\n${note}` };
    else content[i] = { ...content[i], text: `${note}\n${content[i].text}` };
    return { ...r, content };
  }

  // --- the target element ----------------------------------------------------

  async function contentMessage(tabId, message) {
    const c = core();
    if (typeof c.sendContentMessage !== "function") return null;
    try {
      return await withLimit(c.sendContentMessage(tabId, message), PROBE_LIMIT_MS);
    } catch {
      return null;
    }
  }

  /**
   * Describe what a click or typing will hit, with the content script's
   * existing messages. Only called after the tab passed the group check.
   * Returns { hit }, { dialog }, { offscreen: true } or null.
   *
   * A ref that is scrolled out of view cannot be described where it is
   * (pointInfo only sees the viewport), and the tool itself scrolls it
   * into view before it clicks. So when mayScroll is true (this session may
   * already act on the site, and scrolling is such an action) the element is
   * scrolled into view here, the same way the tool is about to. Otherwise
   * nothing on the page is moved and the answer is { offscreen: true }: the
   * caller checks again once the site is approved. Without this, every
   * "Buy" or "Delete" button below the fold would skip the sensitive check.
   */
  async function describeTarget(tool, args, tabId, type, mayScroll) {
    if (tabId === null) return null;
    const a = args || {};
    if (tool === "handle_dialog") {
      const ds = familiar.getOverride("dialogState");
      if (!ds) return null;
      try {
        const d = await ds(tabId);
        return d ? { dialog: { type: d.type, message: d.message } } : null;
      } catch {
        return null;
      }
    }
    let point = null;
    // The built-in computer resolves a ref only when the call has no
    // coordinate: with both, it acts at the coordinate and ignores the ref.
    // The element looked at here must be the one the tool will hit, or a
    // call could name a harmless ref and click a "Buy" button by coordinate.
    const refFirst = tool === "form_input" || (tool === "computer" && !a.coordinate);
    if (typeof a.ref === "string" && refFirst) {
      let r = await contentMessage(tabId, { type: "getRefCoordinates", ref: a.ref, scrollIntoView: false });
      let res = r && r.result;
      if (res && res.reachable === false) {
        if (!mayScroll) return { offscreen: true };
        r = await contentMessage(tabId, { type: "getRefCoordinates", ref: a.ref });
        res = r && r.result;
        if (!res || res.reachable === false) return { offscreen: true };
      }
      if (res && Number.isFinite(res.x) && Number.isFinite(res.y)) point = { x: res.x, y: res.y };
    }
    if (!point && tool === "computer") {
      const c = a.action === "left_click_drag" && Array.isArray(a.start_coordinate) ? a.start_coordinate : a.coordinate;
      // The tool reads c[0] and c[1] whatever else the list holds, so a list
      // of three is the same point here too.
      if (Array.isArray(c) && c.length >= 2 && Number.isFinite(Number(c[0])) && Number.isFinite(Number(c[1]))) point = { x: Number(c[0]), y: Number(c[1]) };
      else if (type === "type") {
        // Typing goes to the focused field, usually the one clicked last.
        const cur = core().pointerPosByTab && core().pointerPosByTab.get(tabId);
        if (cur && Number.isFinite(cur.x) && Number.isFinite(cur.y)) point = { x: cur.x, y: cur.y };
      }
    }
    if (!point) return null;
    const r = await contentMessage(tabId, { type: "pointInfo", x: point.x, y: point.y });
    const hit = r && r.result && r.result.hit;
    return hit ? { hit } : null;
  }

  // --- one prompt, bounded wait ------------------------------------------------

  /**
   * Open (or join) a prompt and wait. Returns the decision or null on timeout.
   * until (a clock time) is set when this call already waited on an earlier
   * prompt: the two waits together stay inside the one time limit.
   */
  async function ask(spec, cfg, until = null) {
    const { prompt, created } = await prompts.open(spec);
    debugLog(`prompt ${created ? "opened" : "joined"} ${spec.kind} ${spec.host || ""}`, { promptId: prompt.id, summary: spec.summary || "", session: spec.session });
    const ms = until === null ? waitMs(cfg) : Math.max(0, until - Date.now());
    const d = await prompts.wait(prompt.id, ms);
    if (d === null && created) {
      history({ host: spec.host, tool: spec.tool, action: spec.action, summary: spec.summary, decision: "timeout", session: spec.sessionName || spec.session });
    }
    return d;
  }

  function sessionLabel(meta, sess) {
    const m = meta || {};
    if (m.sessionName) return oneLine(m.sessionName, 80);
    if (m.source === "panel") return "side panel";
    return oneLine(sess, 80);
  }

  // --- the action gate ---------------------------------------------------------

  function wrapAction(name, next) {
    // os_input_target (sessions/window-map.js) hands Familiar for Mac the
    // tab for real OS input: it is checked exactly like the computer call
    // whose input it is, prompts and the look at the element under the
    // point included.
    const tool = name === "os_input_target" ? "computer" : name;
    return async (args, meta) => {
      // Dangerous bypass mode: no permission prompts, no site rules.
      if (familiar.isBypass(meta)) return next(args, meta);
      const a = args || {};
      const cls = classify(tool, a);
      if (cls.type === "none" || cls.type === "plan" || cls.type === "settings") return next(args, meta);
      await configReady();
      const cfg = readConfig();
      if (!store.loaded) await store.ready;
      const mode = effectiveMode(cfg, meta);
      if (cls.type === "shortcut") return mode === "skip" ? next(args, meta) : shortcutGate(a, meta, next, cfg);
      // The default path: nothing to check, nothing awaited.
      if (mode === "skip" && cfg.site_policy !== "allowlist" && cfg.domain_change_check === "off" && !store.hasRestrictiveRules()) {
        return next(args, meta);
      }
      return gated(tool, a, meta, next, cls, cfg, mode);
    };
  }

  async function gated(name, args, meta, next, cls, cfg, mode, recheck = null) {
    // The whole call, a second look included, waits on the user at most once
    // the configured time: the host gives a tool 60 seconds in all.
    const until = recheck ? recheck.until : Date.now() + waitMs(cfg);
    const sess = sessionKey(meta);
    const tabId = tabIdOf(args);
    // A tabId that is there but is not a whole number ([12], true, 1.5) names
    // a tab this gate cannot look up, while a handler that coerces the value
    // itself could still act on one. Never let that through unchecked.
    if (tabId === null && args.tabId !== undefined && args.tabId !== null) {
      return familiar.error("invalid_args", "tabId must be a whole number.", "Use tabs_context_mcp to list your tabs.");
    }
    // Where a navigate call lands. Which reading applies depends on whether
    // the built-in navigate is still in place (see resolveNavigate).
    let nav = null;
    if (cls.type === "navigate" && typeof args.url === "string") {
      nav = resolveNavigate(args.url, { builtin: !familiar.original(name) });
      if (nav.history) nav = null; // back / forward: the tab's current host
    }
    const navUrl = nav ? args.url : null;
    // What is handed to the tool: the same call, with the url in the one form
    // the host was read from when the typed form could be read two ways.
    const callArgs = nav && nav.url !== args.url ? { ...args, url: nav.url } : args;

    let tabHost = null;
    let tabUrl = "";
    if (tabId !== null) {
      // R1: never look at (or probe) a tab outside the group.
      if (typeof core().isInGroup === "function" && !(await core().isInGroup(tabId))) {
        return familiar.text(`Tab ${tabId} is not in the MCP group.`);
      }
      if (navUrl === null) {
        try {
          const tab = await chromeRef().tabs.get(tabId);
          tabUrl = (tab && (tab.url || tab.pendingUrl)) || "";
          tabHost = pageHost(tabUrl);
        } catch {
          tabHost = null;
        }
      }
    }
    let host = nav ? nav.host : tabHost;
    // True when host is a label for a page without a site, not a host name.
    let siteless = false;
    if (!host) {
      // about:, chrome:, file: and extension pages have no host: the gate
      // allows them (the sessions package guards file: and the extension's own pages).
      // Two calls are the exception, because each can send the tab to any
      // site by itself, past the deny list, the allowlist and the prompt:
      // JavaScript run on such a page (location = ..., fetch, window.open on
      // about:blank), and a navigation to a data: URL, which brings its own
      // markup and script. They are judged like a site of their own, under a
      // fixed label, and can only ever be allowed once.
      const dataNav = cls.type === "navigate" && nav !== null && isDataUrl(args.url);
      const script = cls.type === "script" && tabId !== null;
      if (!dataNav && !script) return next(callArgs, meta);
      host = dataNav ? "data: page" : sitelessLabel(tabUrl);
      siteless = true;
    }
    // A host name may contain characters such as a double quote (the URL
    // parser allows them), and a page picks where it redirects to, so every
    // host that is printed goes through oneLine (R4).
    const shown = oneLine(host, 200);

    const ruleObj = store.ruleFor(host);
    const rule = ruleObj ? ruleObj.decision : null;
    const planApproved = store.planCovers(sess, host);
    const sensitiveGate = mode !== "skip" && cfg.permission_sensitive_actions === true;
    const action = describeAction(name, args, cls.type);
    const summary = oneLine(args.action_summary || "", 200);
    const base = { mode, sitePolicy: cfg.site_policy, rule, planApproved, type: cls.type, sensitiveGate };

    let decision = decide({ ...base, sensitive: false });
    if (decision === "deny") {
      history({ host, tool: name, action, summary, decision: "blocked", session: sessionLabel(meta, sess) });
      debugLog(`blocked ${name} on ${shown}`, { summary, session: sess });
      if (siteless) {
        return familiar.error(
          "site_blocked",
          `${capitalize(action)} on ${shown} is not allowed while site_policy is ${cfg.site_policy}: a page without a site can send the tab to any site.`,
          "Open one of the allowed sites and work there."
        );
      }
      return blocked(shown, rule, cfg);
    }

    // Site change check: the tab is on another host than at the last action.
    let note = "";
    let moved = null;
    let moveAsk = false;
    const lhKey = tabId !== null ? `${sess}|${tabId}` : null;
    if ((cls.type === "click" || cls.type === "type") && lhKey && cfg.domain_change_check !== "off") {
      const prev = lastHost.get(lhKey);
      if (prev && prev !== host) {
        moved = { from: prev, to: host };
        if (cfg.domain_change_check === "warn") note = `Note: this tab moved from ${oneLine(prev, 200)} to ${shown} since your last action.`;
        else if (cfg.domain_change_check === "ask") moveAsk = rule !== "allow" && !planApproved;
      }
    }

    // May this session already act on the site (so that scrolling a target
    // into view to look at it is itself allowed)? Never on an "ask" site,
    // where every action is the user's call, and not while the user is about
    // to be asked about a site change.
    const siteOpen = (decision === "allow" && !moveAsk) || (rule !== "ask" && store.hasHostGrant(sess, host));
    let target;
    let described = false;
    const getTarget = async () => {
      if (!described) {
        described = true;
        target = cls.type === "click" || cls.type === "type" ? await describeTarget(name, args, tabId, cls.type, siteOpen) : null;
      }
      return target;
    };

    let sens = { sensitive: false, why: "" };
    if (sensitiveGate && ["click", "type", "upload", "script"].includes(cls.type)) {
      sens = assessSensitive(cls.type, name, args, await getTarget(), parseWords(cfg.sensitive_words));
      decision = decide({ ...base, sensitive: sens.sensitive });
    }
    if (moveAsk && decision === "allow") decision = "prompt";

    // An "ask" rule means every action is asked about, so its grants are
    // single runs, like a sensitive action's.
    const single = sens.sensitive || rule === "ask" || siteless;
    const fp = single ? fingerprint(name, args) : null;

    if (decision === "prompt") {
      if (store.isDeclined(sess, host)) {
        debugLog(`declined recently ${name} on ${shown}`, { session: sess });
        return denied(action, shown);
      }
      if (!single && store.hasHostGrant(sess, host)) decision = "allow";
      else if (single && store.consumeGrant(sess, host, fp)) decision = "allow";
    }

    const run = async () => {
      if (lhKey && cls.mutating) lastHost.set(lhKey, host);
      debugLog(`allowed ${name} on ${shown}`, { summary, session: sess });
      return prependNote(await next(callArgs, meta), note);
    };

    if (decision === "allow") return run();

    // Prompt.
    const t = await getTarget();
    const offers = single ? ["once", "decline"] : ["once", "always", "decline"];
    const planHint = mode === "plan" && !(meta && meta.source === "panel");
    const spec = {
      key: single ? `${sess}|${host}|${fp}` : `${sess}|${host}`,
      kind: "action",
      session: sess,
      sessionName: sessionLabel(meta, sess),
      source: (meta && meta.source) || "",
      host,
      tool: name,
      action,
      type: cls.type,
      headline: `${capitalize(action)} on ${shown}`,
      shownHost: shown,
      element: elementLabel(t),
      detail: callDetail(name, args),
      summary,
      sensitive: sens.sensitive,
      why: sens.sensitive
        ? sens.why
        : rule === "ask"
          ? `${shown} is on your ask-every-time list`
          : siteless
            ? "a page without a site can send the tab to any site by itself"
            : "",
      moved: moved ? { from: oneLine(moved.from, 200), to: shown } : null,
      single,
      fp,
      offers,
      hint: planHint ? "The agent can also ask for several sites at once with a plan (update_plan)." : ""
    };
    const d = await ask(spec, cfg, until);
    if (d === null) return required(action, shown, planHint);
    if (d === "decline") return denied(action, shown);
    if (single && !store.consumeGrant(sess, host, fp)) {
      // Another call that shared this prompt used the one run it granted.
      await prompts.open({ ...spec });
      return required(action, shown, planHint);
    }
    // The site was approved without the target having been looked at (it was
    // off screen). Now that the site is open to this session, go through the
    // gate once more: it scrolls the target into view and asks again if the
    // target turns out to be sensitive.
    if (!single && !recheck && sensitiveGate && t && t.offscreen) return gated(name, args, meta, next, cls, cfg, mode, { until });
    return run();
  }

  // --- protected settings ------------------------------------------------------

  function currentValue(key, tabId) {
    try {
      const eff = core().resolvedSettings ? core().resolvedSettings(tabId === null ? undefined : tabId) : {};
      return eff && eff[key] !== undefined ? eff[key] : null;
    } catch {
      return null;
    }
  }

  /** A setting value as the prompt shows it (JSON, like the new value). */
  function showValue(v) {
    return v === undefined ? "null" : JSON.stringify(v);
  }

  /** The value stored in exactly this scope (all tabs, or one tab's own override), or null. */
  function storedValue(key, tabId) {
    try {
      const st = core().settingsStore;
      if (st && st.default) {
        const from = tabId === null ? st.default : st.byTab && st.byTab[String(tabId)];
        const v = from ? from[key] : undefined;
        return v === undefined ? null : v;
      }
    } catch {}
    return currentValue(key, tabId);
  }

  /**
   * What key would be in effect in that scope after it is set to value (null
   * clears it), with the safety profile applied: the before and after of a
   * change, for deciding whether it loosens anything. For safety_profile the
   * profile itself is compared.
   */
  function effectiveAfter(key, tabId, value, profile) {
    if (key === PROFILE_KEY) return profileOf(value);
    if (value !== null) return value;
    if (tabId !== null) {
      const global = storedValue(key, null);
      if (global !== null) return global;
    }
    return isGateKey(key) ? gateDefault(key, profile) : typeof familiar.configDefault === "function" ? familiar.configDefault(key, profile) : null;
  }

  // Changes a session made safer, so it can put them back without a prompt:
  // "<session>|<key>|<scope>" -> { from, to } (stored values). Undoing your
  // own tightening only returns to what the user already had.
  const tightened = new Map();

  function wrapSettings(next) {
    return async (args, meta) => {
      const a = args || {};
      const key = a.key;
      if (typeof key !== "string" || !isProtectedKey(key)) return next(args, meta);
      // Dangerous bypass mode: any setting, without a prompt. (The bypass
      // toggle itself is refused before this, in familiar/bypass.js.)
      if (familiar.isBypass(meta)) return next(args, meta);
      await configReady();
      const cfg = readConfig();
      if (!store.loaded) await store.ready;
      const always = isAlwaysProtectedKey(key);
      const value = a.value === undefined ? null : a.value;
      // The built-in set_config writes a per-tab value for ANY tabId that is
      // not null or undefined, so the scope is read the same way here.
      const tabId = a.tabId === undefined || a.tabId === null ? null : a.tabId;
      // Setting a value it already has changes nothing: no prompt.
      if (JSON.stringify(currentValue(key, tabId)) === JSON.stringify(value)) return next(args, meta);
      const sess = sessionKey(meta);
      const scopeKey = `${sess}|${key}|${tabId === null ? "*" : String(tabId)}`;

      const profile = activeProfile(core().settingsStore ? core().settingsStore.default : cfg);
      // Making things safer never needs approval. The change is remembered so
      // the same session can undo it later without a prompt.
      const before = key === PROFILE_KEY ? profile : (() => {
        const own = storedValue(key, tabId);
        return own !== null ? own : effectiveAfter(key, tabId, null, profile);
      })();
      const after = effectiveAfter(key, tabId, value, profile);
      if (!isLoosening(key, before, after)) {
        const was = storedValue(key, tabId);
        const res = await next(args, meta);
        if (!familiar.isErrorResult(res)) {
          const rec = tightened.get(scopeKey);
          if (rec) rec.to = value;
          else tightened.set(scopeKey, { from: was, to: value });
        }
        return res;
      }
      // The open profile asks about nothing, except loosening a check it
      // keeps on (ALWAYS_PROTECTED: protect_own_pages, and any the user
      // turned on). Without this, one set_config from an agent that read a
      // hostile page switched protect_own_pages off unasked, which opened
      // Familiar's own pages (and with them the bypass toggle) to tools.
      if (profile === "open" && !always) return next(args, meta);
      const undo = tightened.get(scopeKey);
      if (undo && JSON.stringify(undo.from) === JSON.stringify(value) && JSON.stringify(storedValue(key, tabId)) === JSON.stringify(undo.to)) {
        tightened.delete(scopeKey);
        return next(args, meta);
      }

      // Loosening. Standard asks for the checks it always protected, and for
      // the permission settings while a mode asks; strict asks for every one.
      if (profile !== "strict" && !always && !anyModeAsks(cfg)) return next(args, meta);
      const action = `changing the setting ${key}`;
      const fp = hashString(JSON.stringify(["set_config", key, value, tabId]));
      if (store.isDeclined(sess, `settings:${key}`)) return denied(action, "");
      if (store.consumeGrant(sess, "settings", fp)) return next(args, meta);
      const shown = oneLine(JSON.stringify(value), 120);
      // What is in effect now in that scope: its own value, else what the
      // profile and the all-tabs value give it, marked as the default.
      const own = storedValue(key, tabId);
      const inherited = tabId !== null && storedValue(key, null) !== null ? "set for all tabs" : "default";
      const current = own !== null ? showValue(own) : `${showValue(effectiveAfter(key, tabId, null, profile))} (${inherited})`;
      const spec = {
        key: `${sess}|settings|${fp}`,
        kind: "settings",
        session: sess,
        sessionName: sessionLabel(meta, sess),
        source: (meta && meta.source) || "",
        host: "",
        tool: "set_config",
        action,
        type: "settings",
        headline: `Change the setting ${key} to ${shown}`,
        setting: {
          key,
          value: excerpt(JSON.stringify(value), 600, ""),
          current: oneLine(current, 300),
          scope: tabId === null ? "all tabs" : `tab ${oneLine(String(tabId), 20)}`,
          always
        },
        why:
          profile === "strict"
            ? "This change makes Familiar less strict, and the safety profile is strict."
            : always
              ? "This change loosens a safety check of the standard profile."
              : "Permission settings are protected while a mode asks before acting.",
        fp,
        offers: ["once", "decline"]
      };
      const d = await ask(spec, cfg);
      if (d === null) return required(action, "");
      if (d === "decline") return denied(action, "");
      if (!store.consumeGrant(sess, "settings", fp)) return required(action, "");
      return next(args, meta);
    };
  }

  // --- shortcuts_save ----------------------------------------------------------

  async function shortcutGate(args, meta, next, cfg) {
    const sess = sessionKey(meta);
    const command = oneLine(args.command || args.name || "", 40);
    const action = `saving the shortcut /${command}`;
    const fp = hashString(JSON.stringify(["shortcuts_save", args]));
    if (store.isDeclined(sess, `shortcut:${fp}`)) return denied(action, "");
    if (store.consumeGrant(sess, "shortcuts", fp)) return next(args, meta);
    let what = "";
    if (typeof args.prompt === "string" && args.prompt) what = `Prompt ${excerpt(args.prompt, 600)}`;
    else if (Array.isArray(args.steps)) {
      const names = args.steps.map((s) => (s && (s.name || s.tool)) || "?").slice(0, 10);
      what = `${args.steps.length} step(s): ${oneLine(names.join(", "), 200)}`;
    }
    const spec = {
      key: `${sess}|shortcut|${fp}`,
      kind: "shortcut",
      session: sess,
      sessionName: sessionLabel(meta, sess),
      source: (meta && meta.source) || "",
      host: "",
      tool: "shortcuts_save",
      action,
      type: "shortcut",
      headline: `Save the shortcut /${command}`,
      detail: what,
      summary: oneLine(args.description || "", 200),
      fp,
      offers: ["once", "decline"]
    };
    const d = await ask(spec, cfg);
    if (d === null) return required(action, "");
    if (d === "decline") return denied(action, "");
    if (!store.consumeGrant(sess, "shortcuts", fp)) return required(action, "");
    return next(args, meta);
  }

  // --- update_plan -------------------------------------------------------------

  async function updatePlan(args, meta) {
    const a = args || {};
    if (!Array.isArray(a.approach) || !a.approach.every((s) => typeof s === "string")) {
      return familiar.error("invalid_args", "approach must be a list of short steps (strings).");
    }
    const v = validatePlanDomains(a.domains);
    if (!v.ok) {
      return familiar.error(
        "invalid_args",
        v.bad ? `The domain "${v.bad}" is not accepted: ${v.reason}.` : `${v.reason}.`,
        "Pass lower-case host names such as example.com or docs.example.com; each one also covers its subdomains."
      );
    }
    await configReady();
    const cfg = readConfig();
    if (!store.loaded) await store.ready;
    const mode = effectiveMode(cfg, meta);
    const domains = v.domains;
    const text = planText(domains, a.approach);
    const stillBlocked = domains.filter((d) => {
      const r = store.ruleFor(d);
      return r && r.decision === "deny";
    });
    const blockedNote = stillBlocked.length ? `\nThese domains are on the user's blocked list and stay blocked: ${stillBlocked.join(", ")}.` : "";
    const allowNote =
      cfg.site_policy === "allowlist" ? "\nsite_policy is allowlist: only sites the user set to allow in the Permissions settings can be used." : "";

    if (mode === "skip") {
      return familiar.text(`Plan:\n\n${text}\n\nNo approval needed: permission_mode is skip.${blockedNote}${allowNote}`);
    }
    const sess = sessionKey(meta);
    if (domains.every((d) => store.planCovers(sess, d))) {
      return familiar.text(`Plan:\n\n${text}\n\nAlready approved for this session: no new prompt needed.${blockedNote}${allowNote}`);
    }
    const key = planKey(sess, domains, a.approach);
    const declineKey = `plan:${key}`;
    if (store.isDeclined(sess, declineKey)) return denied("the plan", "");
    const spec = {
      key,
      kind: "plan",
      session: sess,
      sessionName: sessionLabel(meta, sess),
      source: (meta && meta.source) || "",
      host: domains.join(", "),
      tool: "update_plan",
      action: "the plan",
      type: "plan",
      headline: `Approve a plan for ${oneLine(domains.join(", "), 160)}`,
      plan: { domains, approach: a.approach.slice(0, 20).map((s) => oneLine(s, 200)) },
      declineKey,
      offers: ["approve", "decline"]
    };
    const d = await ask(spec, cfg);
    if (d === null) {
      return familiar.error(
        "permission_required",
        "Waiting for the user to approve the plan in the browser. The prompt is still open.",
        "Ask the user to answer the Familiar permission prompt, then call update_plan again."
      );
    }
    if (d === "decline") return denied("the plan", "");
    return familiar.text(
      `Plan approved for this session.\n\n${text}\n\nYou can act on these domains and their subdomains without further prompts. Sensitive actions (purchases, sending, deleting, passwords, uploads, JavaScript) may still ask.${blockedNote}${allowNote}`
    );
  }

  // --- applying an answer -------------------------------------------------------

  async function onDecided(p, decision) {
    // An answer can be the very thing that woke the worker: the grants read
    // from storage must be in memory before one is added to them.
    if (!store.loaded) await store.ready;
    const sess = p.session;
    switch (p.kind) {
      case "action":
        if (decision === "once") await store.addGrant({ session: sess, host: p.host, fp: p.single ? p.fp : null });
        else if (decision === "always") {
          await store.setRule(p.host, "allow", "prompt");
          // Also a grant, so the call waiting right now does not depend on
          // the rule write landing first.
          await store.addGrant({ session: sess, host: p.host, fp: null });
        } else if (decision === "decline") await store.addDecline(sess, p.host);
        break;
      case "plan":
        if (decision === "approve") await store.approvePlan(sess, (p.plan && p.plan.domains) || []);
        else if (decision === "decline") await store.addDecline(sess, p.declineKey);
        break;
      case "settings":
        if (decision === "once") await store.addGrant({ session: sess, host: "settings", fp: p.fp });
        else if (decision === "decline") await store.addDecline(sess, `settings:${p.setting && p.setting.key}`);
        break;
      case "shortcut":
        if (decision === "once") await store.addGrant({ session: sess, host: "shortcuts", fp: p.fp });
        else if (decision === "decline") await store.addDecline(sess, `shortcut:${p.fp}`);
        break;
      default:
        break;
    }
    const label = { once: "allowed once", always: "always allowed", decline: "declined", approve: "plan approved" }[decision] || decision;
    history({ host: p.host, tool: p.tool, action: p.action, summary: p.summary || "", decision: label, session: p.sessionName || sess });
    debugLog(`${label} ${p.tool} ${p.host || ""}`, { promptId: p.id, session: sess });
  }

  return { wrapAction, wrapSettings, updatePlan, onDecided, sessionKey, readConfig, lastHost };
}
