// Export and import of Familiar's settings (everything in chrome.storage.local)
// as one JSON file, for a new browser profile, a new Mac, or the move to the
// fixed extension id. The Get started page has the two buttons. The file holds
// saved API keys, so the page says to keep it private.
//
// A settings file can come from someone else ("my recommended config"), so an
// import is not trusted blindly: dangerous bypass mode is never imported (only
// the person turns it on, on the Permissions page), every scheduled shortcut
// arrives switched off (as the Shortcuts page's own import does), only the
// settings named in IMPORT_KEYS are written (anything else in the file is
// reported as not imported), and the settings that change what Familiar may
// do (safety settings, site rules, model and transcription endpoints, the
// chat panel's extra instructions and step limit, every new or changed
// shortcut) are listed for the person to confirm before anything is written.

import { ALWAYS_PROTECTED, MODE_PROTECTED } from "../familiar/permissions/classify.js";

export const FORMAT = "familiar-settings";
export const VERSION = 1;
// This browser's identity on the bridge (familiar/sessions/identity.js). An
// import keeps this browser's own deviceId and takes only the name, so two
// browsers never share one id.
export const DEVICE_KEY = "familiar_device_v1";
// After an import the extension reloads itself; the new worker sees this key
// and opens the Get started page again (background.js).
export const REOPEN_KEY = "familiar_reopen_get_started";

// What describes this install's moment rather than a setting: never exported
// or imported (build state, start time, call timings, pending prompts, the
// recorder's live state, the one-time rename mark).
const TRANSIENT = new Set([
  REOPEN_KEY,
  "familiar_build_stale",
  "familiar_migrated_v1",
  "familiar_perm_pending_v1",
  "familiar_shortcut_pending_v1",
  "mcp_boot_at",
  "mcp_call_timings",
  "recorder_state_v1"
]);

// Owner-only switches: never taken from a file.
export const BYPASS_STORAGE_KEY = "familiar_bypass_v1";
export const BYPASS_ALLOW_KEY = "familiar_bypass_allow_v1";
const OWNER_ONLY = new Set([BYPASS_STORAGE_KEY, BYPASS_ALLOW_KEY]);
const CONFIG_KEY = "familiar_config_v1";
const RULES_KEY = "familiar_permissions_v1";
const LLM_KEY = "familiar_llm_v1";
const TRANSCRIBE_KEY = "familiar_transcribe_v1";
const SHORTCUTS_KEY = "familiar_shortcuts_v1";
const PROTECTED_SETTINGS = [...ALWAYS_PROTECTED, ...MODE_PROTECTED];

// The only keys an import writes: the person's settings. Live state (session
// groups, the agent window, schedule plans, run history, saved page-script
// values) and any name this list does not know (a newer version's, or one a
// file made up) stay out, so a file can never set something this review does
// not show.
export const IMPORT_KEYS = new Set([
  CONFIG_KEY,
  RULES_KEY,
  LLM_KEY,
  TRANSCRIBE_KEY,
  SHORTCUTS_KEY,
  DEVICE_KEY,
  "familiar_panel_v1",
  "familiar_notify_seen",
  "familiar_stt_skipped",
  // The speech key the recorder sends (Recorder settings page).
  "openai_api_key"
]);

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const short = (v, max = 80) => {
  const t = (typeof v === "string" ? v : JSON.stringify(v) ?? String(v)).replace(/\s+/g, " ");
  return t.length > max ? `${t.slice(0, max)}...` : t;
};

/** The shortcut list of a stored value ({ version, shortcuts } or a bare list). */
function shortcutList(value) {
  if (Array.isArray(value)) return value;
  return isObject(value) && Array.isArray(value.shortcuts) ? value.shortcuts : [];
}

/** The stored shortcuts with every schedule switched off, and a note per one that was on. */
function schedulesOff(value, notes) {
  const off = (sc) => {
    if (!isObject(sc) || !isObject(sc.schedule) || sc.schedule.enabled === false) return sc;
    notes.push(`/${short(sc.command || sc.name || "?", 40)}: its schedule was imported switched off. Switch it on in the Shortcuts settings when you have checked it.`);
    return { ...sc, schedule: { ...sc.schedule, enabled: false } };
  };
  if (Array.isArray(value)) return value.map(off);
  if (isObject(value) && Array.isArray(value.shortcuts)) return { ...value, shortcuts: value.shortcuts.map(off) };
  return value;
}

/**
 * What an import would change that decides what Familiar may do, as lines
 * for the person to confirm: protected settings, site rules, model and
 * transcription endpoints, and shortcuts that run steps or have a schedule.
 */
export function securityReview(current, set) {
  const cur = isObject(current) ? current : {};
  const lines = [];
  if (isObject(set[CONFIG_KEY])) {
    const was = isObject(cur[CONFIG_KEY]) ? cur[CONFIG_KEY] : {};
    for (const key of PROTECTED_SETTINGS) {
      if (!Object.hasOwn(set[CONFIG_KEY], key) || same(was[key], set[CONFIG_KEY][key])) continue;
      lines.push(`Safety setting ${key}: ${short(set[CONFIG_KEY][key])}`);
    }
  }
  if (Object.hasOwn(set, RULES_KEY) && !same(cur[RULES_KEY], set[RULES_KEY])) lines.push("Site permission rules (what Familiar may do on which sites, without asking)");
  const endpoint = (key, label) => {
    if (!isObject(set[key])) return;
    const now = isObject(cur[key]) ? cur[key].baseUrl : undefined;
    if (typeof set[key].baseUrl === "string" && set[key].baseUrl !== now) lines.push(`${label}: ${short(set[key].baseUrl)} (page text and recordings are sent there)`);
  };
  endpoint(LLM_KEY, "Chat model endpoint");
  endpoint(TRANSCRIBE_KEY, "Transcription endpoint");
  if (isObject(set[LLM_KEY])) {
    const was = isObject(cur[LLM_KEY]) ? cur[LLM_KEY] : {};
    const llm = set[LLM_KEY];
    if (llm.allowJavascript === true && was.allowJavascript !== true) lines.push("The chat panel's model may run JavaScript in pages");
    if (typeof llm.systemPromptExtra === "string" && llm.systemPromptExtra.trim() && llm.systemPromptExtra !== was.systemPromptExtra) {
      lines.push(`Extra instructions added to the chat panel's model on every run: "${short(llm.systemPromptExtra, 200)}"`);
    }
    if (Object.hasOwn(llm, "maxSteps") && Number(llm.maxSteps) === 0 && Number(was.maxSteps) !== 0) lines.push("The chat panel's model may take any number of steps (no limit)");
  }
  if (Object.hasOwn(set, SHORTCUTS_KEY)) {
    const before = new Map(shortcutList(cur[SHORTCUTS_KEY]).filter(isObject).map((sc) => [sc.command, sc]));
    for (const sc of shortcutList(set[SHORTCUTS_KEY])) {
      if (!isObject(sc)) continue;
      const steps = Array.isArray(sc.steps) ? sc.steps.length : 0;
      const scheduled = isObject(sc.schedule);
      const old = before.get(sc.command);
      if (old && same(old.prompt, sc.prompt) && same(old.steps, sc.steps) && same(old.schedule, sc.schedule)) continue;
      const tools = Array.isArray(sc.steps) ? [...new Set(sc.steps.map((st) => (isObject(st) ? st.tool || st.name : null)).filter(Boolean))] : [];
      const prompt = typeof sc.prompt === "string" && sc.prompt.trim() ? `prompt "${short(sc.prompt, 120)}"` : "";
      const what = [
        old ? "replaces your shortcut of that name" : "new",
        prompt,
        steps ? `runs ${steps} step(s)${tools.length ? ` (${short(tools.join(", "), 60)})` : ""}` : "",
        scheduled ? "has a schedule (imported switched off)" : ""
      ].filter(Boolean).join(", ");
      lines.push(`Shortcut /${short(sc.command || sc.name || "?", 40)}: ${what}`);
    }
  }
  return lines;
}

/** The file's content: every setting but the transient ones, with a note on the keys. */
export function exportPayload(all, { now = Date.now(), from = "" } = {}) {
  const settings = {};
  for (const [k, v] of Object.entries(isObject(all) ? all : {})) if (!TRANSIENT.has(k)) settings[k] = v;
  return {
    format: FORMAT,
    version: VERSION,
    exportedAt: new Date(now).toISOString(),
    from,
    note: "Familiar settings. This file contains your saved API keys: keep it private and delete it once imported.",
    settings
  };
}

/** familiar-settings-2026-12-08.json */
export function exportFileName(now = Date.now()) {
  return `familiar-settings-${new Date(now).toISOString().slice(0, 10)}.json`;
}

/**
 * What an import writes, from the parsed file: an export made by these
 * buttons, or a plain chrome.storage.local dump (what the console line in
 * older instructions copied). Transient keys are dropped and this browser's
 * deviceId is kept; owner-only switches (dangerous bypass) are dropped,
 * keys outside IMPORT_KEYS are dropped with a note, and every shortcut
 * schedule arrives switched off. Returns { set, count, notes,
 * review } or { error } (a sentence for the page). review lists what the
 * person must confirm (securityReview).
 */
export function importPlan(current, parsed) {
  let settings = null;
  if (isObject(parsed) && parsed.format === FORMAT) {
    if (Number(parsed.version) > VERSION) return { error: "This file was made by a newer Familiar: update this copy (./familiar update), then import it." };
    settings = isObject(parsed.settings) ? parsed.settings : null;
  } else if (isObject(parsed)) settings = parsed;
  if (!settings) return { error: "This file is not a Familiar settings export." };
  const set = {};
  const notes = [];
  const skipped = [];
  for (const [k, v] of Object.entries(settings)) {
    if (TRANSIENT.has(k)) continue;
    if (OWNER_ONLY.has(k)) {
      if (isObject(v) && v.on === true) notes.push("Dangerous bypass mode was not imported: only you can turn it on, on the Permissions settings page.");
      continue;
    }
    if (!IMPORT_KEYS.has(k)) {
      skipped.push(k);
      continue;
    }
    set[k] = v;
  }
  if (skipped.length) notes.push(`Not imported (not a setting this version takes from a file): ${short(skipped.join(", "), 300)}.`);
  if (Object.hasOwn(set, SHORTCUTS_KEY)) set[SHORTCUTS_KEY] = schedulesOff(set[SHORTCUTS_KEY], notes);
  if (!Object.keys(set).some((k) => k.startsWith("familiar_"))) return { error: "This file has no Familiar settings in it." };
  const mine = isObject(current) ? current[DEVICE_KEY] : null;
  if (isObject(set[DEVICE_KEY]) && isObject(mine) && typeof mine.deviceId === "string" && mine.deviceId) {
    set[DEVICE_KEY] = { ...set[DEVICE_KEY], deviceId: mine.deviceId };
  }
  return { set, count: Object.keys(set).length, notes, review: securityReview(current, set) };
}
