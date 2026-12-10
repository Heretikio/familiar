// Safety profiles: one setting, safety_profile, that picks the defaults of
// every gate at once.
//
//   open      nothing is blocked and nothing asks; output markers stay on
//             because they only add text. A choice the person makes.
//   standard  (default) credential-like files and hard links refused, 10 MB
//             per upload, file: and javascript: URLs refused, injection
//             flagging "warn". A prompt-injected agent cannot send a key file
//             or read file: URLs without the person loosening this first.
//   strict    standard, plus ask before acting on a new site, ask again for
//             sensitive actions, ask when a tab changed site, and redact
//             instruction-like page text.
//
// A gate key the user set explicitly always wins over the profile. Pure: no
// chrome.*, so node tests can load it, and the registry, the permissions gate
// and the settings pages share one table.

export const PROFILE_KEY = "safety_profile";
export const PROFILES = ["open", "standard", "strict"];
export const DEFAULT_PROFILE = "standard";

/** Gate key -> its default in each profile. */
export const PROFILE_GATES = {
  upload_block_credentials: { open: false, standard: true, strict: true },
  upload_allow_hardlinks: { open: true, standard: false, strict: false },
  upload_max_mb: { open: 200, standard: 10, strict: 10 },
  navigate_file_urls: { open: true, standard: false, strict: false },
  navigate_javascript_urls: { open: true, standard: false, strict: false },
  permission_mode: { open: "skip", standard: "skip", strict: "ask" },
  permission_sensitive_actions: { open: false, standard: true, strict: true },
  site_policy: { open: "open", standard: "open", strict: "open" },
  domain_change_check: { open: "off", standard: "off", strict: "ask" },
  injection_flagging: { open: "off", standard: "warn", strict: "redact" }
};

/** One line per profile, for get_config, the settings page and the docs. */
export const PROFILE_SUMMARIES = {
  open:
    "Nothing is blocked and nothing asks: any file can be uploaded (up to 200 MB), file: and javascript: URLs open, no injection flags. Untrusted-content markers stay on. Still on, and yours to turn off: protect_own_pages, per-session tab groups.",
  standard:
    "The classic checks: credential-like files and hard links are refused, 10 MB per upload, file: and javascript: URLs are refused, instruction-like page text is flagged. Acting on sites still needs no approval.",
  strict:
    "Standard, plus: the first action on each new site asks you, sensitive actions (uploads, scripts, passwords, payment buttons) ask again, a tab that changed site asks, and instruction-like page text is redacted."
};

export function isProfile(v) {
  return typeof v === "string" && PROFILES.includes(v);
}

/** A stored value as a profile name: anything unknown means the default. */
export function profileOf(v) {
  return isProfile(v) ? v : DEFAULT_PROFILE;
}

export function isGateKey(key) {
  return Object.prototype.hasOwnProperty.call(PROFILE_GATES, key);
}

/** The default of a gate key under a profile (undefined for other keys). */
export function gateDefault(key, profile) {
  return isGateKey(key) ? PROFILE_GATES[key][profileOf(profile)] : undefined;
}

/**
 * The profile in force: the value stored for all tabs. A per-tab value is
 * ignored, the same way every security setting is read without a tab id.
 * stored: the worker's settingsStore.default (or any object with the key).
 */
export function activeProfile(stored) {
  return profileOf(stored && typeof stored === "object" ? stored[PROFILE_KEY] : undefined);
}

// --- which way a change goes ------------------------------------------------

// For each protected key, how "safe" a value is: a higher rank is safer. A
// change to a lower rank loosens. Keys missing here use LIST_KEYS or count
// every change as loosening.
const RANKS = {
  safety_profile: { open: 0, standard: 1, strict: 2 },
  permission_mode: { skip: 0, plan: 1, ask: 2 },
  permission_mode_panel: { skip: 0, inherit: 1, plan: 1, ask: 2 },
  site_policy: { open: 0, allowlist: 1 },
  domain_change_check: { off: 0, warn: 1, ask: 2 },
  injection_flagging: { off: 0, warn: 1, redact: 2 },
  session_isolation: { shared: 0, per_session: 1 },
  js_dialogs: { accept: 0 }
};
// true is the safe value.
const SAFE_WHEN_TRUE = new Set([
  "upload_block_credentials",
  "permission_sensitive_actions",
  "untrusted_content_markers",
  "untrusted_reminder",
  "injection_llm_check",
  "protect_own_pages"
]);
// false is the safe value.
const SAFE_WHEN_FALSE = new Set(["upload_allow_hardlinks", "navigate_file_urls", "navigate_javascript_urls"]);
// A larger number is looser.
const LOWER_IS_SAFER = new Set(["upload_max_mb"]);
// Lists where more entries are safer (more folders blocked, more words that
// make a click sensitive).
const MORE_IS_SAFER = new Set(["upload_blocked_dirs", "sensitive_words"]);

function listOf(v) {
  return String(v === undefined || v === null ? "" : v)
    .split(/[\n,]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Does changing key from `from` to `to` (both effective values, after the
 * profile is applied) make Familiar less safe? Unknown directions count as
 * loosening, so only a change known to be safer skips the approval.
 */
export function isLoosening(key, from, to) {
  if (JSON.stringify(from) === JSON.stringify(to)) return false;
  // An unknown "from" (a key whose module is not loaded) counts as on.
  if (SAFE_WHEN_TRUE.has(key)) return to !== true && from !== false;
  if (SAFE_WHEN_FALSE.has(key)) return to === true && from !== true;
  if (LOWER_IS_SAFER.has(key)) return !(typeof to === "number" && typeof from === "number" && to <= from);
  if (MORE_IS_SAFER.has(key)) {
    const now = new Set(listOf(to));
    return !listOf(from).every((x) => now.has(x));
  }
  if (key === "upload_roots") {
    // An empty allowlist allows every folder; a list allows only its folders.
    const was = listOf(from);
    const next = listOf(to);
    if (!next.length) return was.length > 0;
    if (!was.length) return false;
    const old = new Set(was);
    return !next.every((x) => old.has(x));
  }
  if (Object.prototype.hasOwnProperty.call(RANKS, key)) {
    const r = RANKS[key];
    const a = Object.prototype.hasOwnProperty.call(r, from) ? r[from] : null;
    const b = Object.prototype.hasOwnProperty.call(r, to) ? r[to] : null;
    if (key === "js_dialogs") return to === "accept";
    if (a === null || b === null) return true;
    return b < a;
  }
  return true;
}

// --- settings pages ------------------------------------------------------------

/**
 * The value a settings page shows for key: the stored one when it is valid,
 * else the default under the stored profile (gate keys) or spec.default.
 */
export function shownValue(cfg, key, spec) {
  const v = cfg ? cfg[key] : undefined;
  let valid = false;
  try {
    valid = v !== undefined && v !== null && (!spec || !spec.validate || !!spec.validate(v));
  } catch {}
  if (valid) return v;
  return isGateKey(key) ? gateDefault(key, activeProfile(cfg)) : spec ? spec.default : undefined;
}

/**
 * Merge a settings page's values into the stored config. A gate key whose
 * value equals the default of the profile in force is left unset rather than
 * pinned, so it keeps following the profile when the profile changes.
 */
export function mergeFollowingProfile(current, values) {
  const out = { ...(current || {}), ...values };
  const profile = activeProfile(out);
  for (const key of Object.keys(values)) {
    if (isGateKey(key) && JSON.stringify(values[key]) === JSON.stringify(gateDefault(key, profile))) delete out[key];
  }
  return out;
}
