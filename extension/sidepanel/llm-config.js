// Model settings for the chat side panel: chrome.storage.local["familiar_llm_v1"].
//
// The panel and the settings page both read these through loadLlmConfig(), so
// a missing or half-written value always falls back to a working default. The
// API key lives here and nowhere else: it is never logged, never shown after it
// is saved, and never put in a URL.

export const LLM_KEY = "familiar_llm_v1";

export const DEFAULT_LLM_CONFIG = Object.freeze({
  baseUrl: "http://127.0.0.1:8080/v1",
  model: "local-model",
  apiKey: "",
  temperature: 0.2,
  maxTokens: 2048,
  contextTokens: 32768,
  vision: false,
  toolMode: "auto",
  maxSteps: 30,
  allowJavascript: false,
  systemPromptExtra: "",
  requestTimeoutS: 300,
  saveHistory: true
});

export const TOOL_MODES = ["auto", "native", "json"];

// Ranges a value is clamped into. A number outside them is not refused: the
// nearest sane value is used, so a typo cannot make the panel unusable.
const RANGES = {
  temperature: [0, 2],
  maxTokens: [64, 262144],
  contextTokens: [2048, 4194304],
  maxSteps: [1, 1000], // and exactly 0, which means no limit (see num)
  requestTimeoutS: [5, 3600]
};

function storageArea(storage) {
  if (storage) return storage;
  return globalThis.chrome && globalThis.chrome.storage ? globalThis.chrome.storage.local : null;
}

/**
 * Check a base URL. It must parse, use http: or https:, and carry no user name
 * or password (a key belongs in the key field, where it is not shown or put
 * into a URL). Returns { ok, url, error }.
 */
export function validateBaseUrl(raw) {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return { ok: false, error: "The base URL is empty." };
  let u;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, error: "The base URL does not parse. Example: http://127.0.0.1:8080/v1" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, error: `The base URL must start with http:// or https:// (got ${u.protocol}).` };
  }
  if (u.username || u.password) {
    return { ok: false, error: "The base URL must not contain a user name or password. Put the key in the API key field." };
  }
  if (u.search || u.hash) {
    return { ok: false, error: "The base URL must not contain a query string or fragment." };
  }
  // Keep the path as typed (minus trailing slashes): joinUrl adds the rest.
  return { ok: true, url: s.replace(/\/+$/, "") };
}

function num(v, key) {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return DEFAULT_LLM_CONFIG[key];
  // The step limit fails closed: only an explicit 0 turns it off. A negative
  // or fractional value below 1 is junk, not "no limit", so it gets the default.
  if (key === "maxSteps") {
    if (n === 0) return 0;
    if (n < 1) return DEFAULT_LLM_CONFIG.maxSteps;
  }
  const [lo, hi] = RANGES[key];
  const clamped = Math.min(hi, Math.max(lo, n));
  return key === "temperature" ? clamped : Math.round(clamped);
}

function bool(v, key) {
  if (v === true || v === false) return v;
  if (v === "true") return true;
  if (v === "false") return false;
  return DEFAULT_LLM_CONFIG[key];
}

/** Merge a stored value over the defaults, fixing every field's type. */
export function normalizeLlmConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = { ...DEFAULT_LLM_CONFIG };
  const base = validateBaseUrl(src.baseUrl);
  if (base.ok) out.baseUrl = base.url;
  if (typeof src.model === "string" && src.model.trim()) out.model = src.model.trim();
  if (typeof src.apiKey === "string") out.apiKey = src.apiKey.trim();
  for (const key of Object.keys(RANGES)) if (src[key] !== undefined) out[key] = num(src[key], key);
  for (const key of ["vision", "allowJavascript", "saveHistory"]) if (src[key] !== undefined) out[key] = bool(src[key], key);
  if (TOOL_MODES.includes(src.toolMode)) out.toolMode = src.toolMode;
  if (typeof src.systemPromptExtra === "string") out.systemPromptExtra = src.systemPromptExtra.slice(0, 4000);
  return out;
}

/** The stored settings merged over the defaults. */
export async function loadLlmConfig(storage) {
  const area = storageArea(storage);
  if (!area) return { ...DEFAULT_LLM_CONFIG };
  try {
    const got = await area.get(LLM_KEY);
    return normalizeLlmConfig(got && got[LLM_KEY]);
  } catch {
    return { ...DEFAULT_LLM_CONFIG };
  }
}

/**
 * Save settings. `next` is merged over what is stored; a field left undefined
 * keeps its stored value (so the settings page can save without resending a
 * key it never had). apiKey: "" removes the key.
 * Returns { ok, config, error }. A bad base URL is refused, nothing is saved.
 */
export async function saveLlmConfig(next, storage) {
  const area = storageArea(storage);
  const patch = next && typeof next === "object" ? next : {};
  if (patch.baseUrl !== undefined) {
    const v = validateBaseUrl(patch.baseUrl);
    if (!v.ok) return { ok: false, error: v.error };
  }
  if (patch.toolMode !== undefined && !TOOL_MODES.includes(patch.toolMode)) {
    return { ok: false, error: `Tool mode must be one of ${TOOL_MODES.join(", ")}.` };
  }
  const current = await loadLlmConfig(area);
  const merged = { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined && Object.prototype.hasOwnProperty.call(DEFAULT_LLM_CONFIG, k)) merged[k] = v;
  }
  const config = normalizeLlmConfig(merged);
  if (!area) return { ok: false, error: "Storage is not available." };
  await area.set({ [LLM_KEY]: config });
  return { ok: true, config };
}

/** True for 127.0.0.0/8, ::1 and localhost. */
export function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/**
 * The warning shown when a key would travel in clear text to another machine,
 * or null. Never includes the key.
 */
export function keyWarning(config) {
  if (!config || !config.apiKey) return null;
  let u;
  try {
    u = new URL(config.baseUrl);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" || isLoopbackHost(u.hostname)) return null;
  return `The key is sent unencrypted to ${u.host}.`;
}

/** A copy safe to show or log: the key replaced by whether it is set. */
export function describeConfig(config) {
  const c = { ...(config || {}) };
  c.apiKey = c.apiKey ? "<SET>" : "";
  return c;
}
