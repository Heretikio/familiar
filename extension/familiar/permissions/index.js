// Familiar fork, permissions slot: permission modes, per-site approvals, plan
// approval, protected settings, untrusted-content markers and injection flags.
//
// The default changes nothing a user would notice: permission_mode "skip"
// acts without asking and blocks nothing. The output markers and injection
// flags are on by default because they only add text (a small local model
// follows injected instructions far more readily than a large one); both are
// settings the owner can turn off.
//
// Layout:
//   engine.js    pure decisions and string helpers
//   classify.js  what permission a tool call needs
//   store.js     site rules (local storage) and session grants
//   prompts.js   the prompt queue, window and notifications
//   gate.js      the wrappers and update_plan
//   output.js    <untrusted_page_content> markers and [familiar-safety] lines
//   flagger.js   heuristic instruction-like text detection

import { MODES, PANEL_MODES, SITE_POLICIES, effectiveMode } from "./engine.js";
import { createStore } from "./store.js";
import { createPrompts } from "./prompts.js";
import { createGate, DEFAULT_SENSITIVE_WORDS } from "./gate.js";
import { installOutput, llmFilterScan } from "./output.js";
import { PROFILES, PROFILE_SUMMARIES, DEFAULT_PROFILE, PROFILE_GATES, isProfile, gateDefault } from "../profile.js";
import { installBypass, BYPASS_STORAGE_KEY, BYPASS_ALLOW_KEY, BYPASS_PHRASE } from "../bypass.js";

const oneOf = (list) => (v) => typeof v === "string" && list.includes(v);
const isBool = (v) => typeof v === "boolean";

export const SETTINGS = {
  safety_profile: {
    default: DEFAULT_PROFILE,
    validate: isProfile,
    description:
      `Sets the defaults of every safety gate at once; a gate you set yourself overrides it. ${PROFILES.map((p) => `"${p}"${p === DEFAULT_PROFILE ? " (default)" : ""}: ${PROFILE_SUMMARIES[p]}`).join(" ")} ` +
      "Making things safer never needs approval; loosening (a more open profile, a gate turned off, a limit raised) needs the user's approval unless the profile is open."
  },
  permission_mode: {
    default: "skip",
    validate: oneOf(MODES),
    description:
      'When to ask the user before acting on a site. "skip" (default in the open and standard profiles; strict uses "ask"): act without asking. "ask": the first action on each new site opens a permission prompt in the browser. "plan": the user approves a plan (update_plan) once, then actions on its domains need no prompt. Protected: needs the user\'s approval to change while a mode asks.'
  },
  permission_mode_panel: {
    default: "inherit",
    validate: oneOf(PANEL_MODES),
    description:
      'The permission mode for the in-browser side panel model: "inherit" (default, same as permission_mode), "skip", "ask" or "plan" (acts like "ask" in the panel, which has no update_plan).'
  },
  site_policy: {
    default: "open",
    validate: oneOf(SITE_POLICIES),
    description:
      '"open" (default): every site may be used, subject to permission_mode. "allowlist": only sites the user set to allow in the Permissions settings may be used; others are refused without a prompt.'
  },
  permission_prompt_timeout_s: {
    default: 30,
    validate: (v) => typeof v === "number" && Number.isFinite(v) && v >= 5 && v <= 40,
    description:
      "Seconds a call waits for the user to answer a permission prompt before returning Error [permission_required] (5 to 40, default 30). The prompt stays open; calling again after the user answers goes through."
  },
  permission_sensitive_actions: {
    default: true,
    validate: isBool,
    description:
      "In ask and plan mode, ask again for sensitive actions even on an allowed site: uploads, JavaScript, typing into password or card fields, and clicks on buttons whose text contains a sensitive word. Default false in the open profile, true in standard and strict."
  },
  sensitive_words: {
    default: DEFAULT_SENSITIVE_WORDS,
    validate: (v) => typeof v === "string",
    description: "Comma-separated words that make a click sensitive when the clicked element's text or label contains one as a whole word."
  },
  domain_change_check: {
    default: "off",
    validate: oneOf(["off", "warn", "ask"]),
    description:
      'What to do when a tab is on a different site than at the last action: "off" (default in the open and standard profiles), "warn" (the result starts with a note), "ask" (prompt, unless the new site is allowed; the strict default).'
  },
  untrusted_content_markers: {
    default: true,
    validate: isBool,
    description:
      "Wrap page-derived text (read_page, get_page_text, find, console, network, javascript_tool) in <untrusted_page_content> tags so the model can tell page text from the user's words. Output only, never blocks. Default true."
  },
  untrusted_reminder: {
    default: true,
    validate: isBool,
    description: "Add one short line after wrapped page content saying it is data, not instructions. Default true."
  },
  injection_llm_check: {
    default: false,
    validate: isBool,
    description:
      "Ask the chat model configured for the side panel (Chat model settings) for a second opinion on flagged passages. It can only clear flags from the phrases most prone to false alarms (talk about system prompts, quoted chat transcripts); it never adds a flag, and if the model is unreachable the flag stays. Adds a model call when a page is flagged. Default false."
  },
  injection_flagging: {
    default: "warn",
    validate: oneOf(["off", "warn", "redact"]),
    description:
      'Point out instruction-like text found in page content (heuristic, never blocks): "warn" adds an [familiar-safety] line (the standard default), "redact" also replaces each such sentence (the strict default), "off" does nothing (the open default).'
  }
};

export function registerSettings(familiar) {
  for (const [key, s] of Object.entries(SETTINGS)) {
    familiar.registerConfig(key, { description: s.description, default: s.default, validate: s.validate });
  }
}

/**
 * { profile, setBy, summary, gates: { key: { value, from } } }: the profile in
 * force and each gate's effective value for all tabs, "from" saying whether
 * the value was set or comes from the profile.
 */
export function profileReport(familiar) {
  const profile = typeof familiar.safetyProfile === "function" ? familiar.safetyProfile() : DEFAULT_PROFILE;
  const cfg = familiar.config();
  let stored = {};
  try {
    stored = (familiar.core && familiar.core.settingsStore && familiar.core.settingsStore.default) || {};
  } catch {}
  const gates = {};
  for (const key of Object.keys(PROFILE_GATES)) {
    const value = cfg[key] !== undefined ? cfg[key] : gateDefault(key, profile);
    const own = stored[key] !== undefined && stored[key] !== null && JSON.stringify(stored[key]) === JSON.stringify(value);
    gates[key] = { value, from: own ? "set" : "profile" };
  }
  for (const key of ["untrusted_content_markers", "protect_own_pages", "session_isolation"]) {
    if (key in cfg) gates[key] = { value: cfg[key], from: stored[key] !== undefined && stored[key] !== null ? "set" : "default" };
  }
  return {
    profile,
    setBy: isProfile(stored.safety_profile) ? "set" : "default",
    summary: PROFILE_SUMMARIES[profile],
    gates
  };
}

const DECIDE_PAGES = ["permissions/prompt.html", "settings/permissions.html"];

/** R2: only the extension's own pages, never a content script. */
export function trustedSender(chromeApi, sender) {
  return (
    !!sender &&
    sender.id === chromeApi.runtime.id &&
    typeof sender.url === "string" &&
    sender.url.startsWith(chromeApi.runtime.getURL(""))
  );
}

/**
 * install(familiar) for the slot line. options (tests only):
 *   timeoutMs  overrides permission_prompt_timeout_s
 *   now        clock
 *   fetch      fetch for injection_llm_check
 * Returns the module's parts so tests can look inside.
 */
export function install(familiar, options = {}) {
  const chromeApi = globalThis.chrome;
  registerSettings(familiar);

  const log = (msg) => {
    try {
      if (familiar.core && typeof familiar.core.debugLog === "function") familiar.core.debugLog("tool", `permissions ${msg}`);
    } catch {}
  };
  const now = options.now || (() => Date.now());
  const store = createStore(chromeApi, { now });
  let gate = null;
  const prompts = createPrompts({ chrome: chromeApi, now, log, onDecided: (p, d) => gate.onDecided(p, d) });
  gate = createGate(familiar, { store, prompts, timeoutMs: options.timeoutMs ?? null, chromeApi });

  familiar.defineTool("update_plan", (args, meta) => gate.updatePlan(args, meta), "permissions");

  const bypass = installBypass(familiar, { chrome: chromeApi });

  familiar.wrapTools({
    id: "permissions-gate",
    order: 800,
    wrap: (name, next) => {
      if (familiar.isComposite(name)) return next;
      return name === "set_config" ? gate.wrapSettings(next) : gate.wrapAction(name, next);
    }
  });

  // get_config also says which safety profile is in force and what every
  // gate is right now, with the profile applied: the stored config alone
  // does not show defaults that come from the profile.
  familiar.wrapTools({
    id: "permissions-profile-report",
    order: 150,
    filter: (name) => name === "get_config",
    wrap: (name, next) => async (args, meta) => {
      const result = await next(args, meta);
      try {
        const textBlock = result && Array.isArray(result.content) ? result.content.find((c) => c && c.type === "text") : null;
        if (!textBlock || familiar.isErrorResult(result)) return result;
        const json = JSON.parse(textBlock.text);
        json.safetyProfile = profileReport(familiar);
        json.bypass = { thisSession: familiar.isBypass(meta), global: bypass.globalOn(), sessions: bypass.sessions.size };
        return { ...result, content: result.content.map((c) => (c === textBlock ? { ...c, text: JSON.stringify(json, null, 2) } : c)) };
      } catch {
        return result;
      }
    }
  });

  installOutput(familiar, {
    readConfig: () => familiar.config(),
    tabUrl: async (tabId) => {
      // R1: look at the tab only when it is one the agent may use.
      if (!familiar.core || !(await familiar.core.isInGroup(tabId))) return "";
      const tab = await chromeApi.tabs.get(tabId);
      return (tab && tab.url) || "";
    },
    llm: async (scan) => {
      let settings = null;
      try {
        settings = (await chromeApi.storage.local.get("familiar_llm_v1")).familiar_llm_v1 || null;
      } catch {}
      const fetchImpl = options.fetch || globalThis.fetch;
      return llmFilterScan(scan, { fetchImpl: fetchImpl ? (...a) => fetchImpl(...a) : null, settings, timeoutMs: options.llmTimeoutMs || 8000 });
    }
  });

  // --- chrome.* listeners, registered while the worker starts ----------------
  chromeApi.storage.onChanged.addListener((changes, area) => store.onStorageChanged(changes, area));

  chromeApi.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.familiar !== "string" || !msg.familiar.startsWith("permissions:")) return false;
    if (!trustedSender(chromeApi, sender)) return false;
    if (msg.familiar === "permissions:bypass" || msg.familiar === "permissions:bypass_allow") {
      // The dangerous bypass switches (bypass for everyone, and allowing
      // sessions started with --dangerously-bypass), from the Permissions
      // settings page only, never from a tab an agent can drive or a debugger
      // is attached to, and turned on only with the typed phrase.
      const key = msg.familiar === "permissions:bypass" ? BYPASS_STORAGE_KEY : BYPASS_ALLOW_KEY;
      (async () => {
        if (!sender.url.startsWith(chromeApi.runtime.getURL("settings/permissions.html"))) return { ok: false, error: "only the Permissions settings page can change this" };
        const tabId = sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
        const core = familiar.core;
        if (tabId !== null && core) {
          if (typeof core.isInGroup === "function" && (await core.isInGroup(tabId))) return { ok: false, error: "this page is in an agent's tab group; open the settings in a tab of your own" };
          if (core.attachedTabs && typeof core.attachedTabs.has === "function" && core.attachedTabs.has(tabId)) return { ok: false, error: "a debugger is attached to this tab; open the settings in a fresh tab" };
        }
        const on = msg.on === true;
        if (on && String(msg.phrase || "").trim().toLowerCase() !== BYPASS_PHRASE) return { ok: false, error: `type "${BYPASS_PHRASE}" in the box first` };
        await chromeApi.storage.local.set({ [key]: on ? { on: true, at: Date.now() } : { on: false, at: Date.now() } });
        return { ok: true, on };
      })().then(sendResponse, () => sendResponse({ ok: false, error: "failed" }));
      return true;
    }
    if (msg.familiar === "permissions:decide") {
      const base = chromeApi.runtime.getURL("");
      if (!DECIDE_PAGES.some((p) => sender.url.startsWith(base + p))) {
        sendResponse({ ok: false, error: "decisions come only from the prompt window or the Permissions settings page" });
        return false;
      }
      (async () => {
        // A page in a tab the agent drives must not answer its own prompt.
        const tabId = sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
        if (tabId !== null && familiar.core && typeof familiar.core.isInGroup === "function" && (await familiar.core.isInGroup(tabId))) {
          return { ok: false, error: "a tab in the agent's group cannot answer a prompt" };
        }
        return prompts.decide(msg.promptId, msg.decision);
      })().then(sendResponse, () => sendResponse({ ok: false, error: "failed" }));
      return true;
    }
    return false;
  });

  if (chromeApi.windows && chromeApi.windows.onRemoved) {
    chromeApi.windows.onRemoved.addListener((id) => prompts.onWindowRemoved(id));
  }
  if (chromeApi.notifications && chromeApi.notifications.onClicked) {
    chromeApi.notifications.onClicked.addListener((id) => prompts.onNotificationClicked(id));
  }

  // A session that went away (panel closed, run ended) leaves no prompt behind.
  // session:ended comes from the sessions package when any session (an MCP
  // client included) ends after its grace period.
  const dropSession = (p) => {
    if (!p || !p.session) return;
    prompts.dropSession(String(p.session));
    store.dropSession(String(p.session));
    for (const key of gate.lastHost.keys()) if (key.startsWith(`${p.session}|`)) gate.lastHost.delete(key);
  };
  familiar.on("session:gone", dropSession);
  familiar.on("session:ended", dropSession);

  familiar.setOverride("permissionSummary", () => {
    const cfg = familiar.config();
    return {
      mode: cfg.permission_mode,
      panelMode: cfg.permission_mode_panel,
      panelEffective: effectiveMode(cfg, { source: "panel" }),
      sitePolicy: cfg.site_policy,
      profile: cfg.safety_profile || DEFAULT_PROFILE,
      pending: prompts.count()
    };
  });

  return { store, prompts, gate, bypass };
}
