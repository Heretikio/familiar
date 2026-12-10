// Dangerous bypass mode.
//
// A session is in bypass when its MCP server was started with
// --dangerously-bypass (or FAMILIAR_DANGEROUSLY_BYPASS=1) AND the person has
// allowed that on the Permissions settings page (BYPASS_ALLOW_KEY, off by
// default): the native host stamps bypass: true on that client's requests,
// but any process of the account can start an MCP server with the flag, so
// the flag alone is only a request. Until the person allows it, a session
// that asks runs with the normal safety settings and is told so once. The
// person can also turn bypass on for every session at once. An agent can
// never turn either on: set_config refuses the key outright, the settings
// page asks for a typed phrase (BYPASS_PHRASE, checked by the worker), and
// the extension's own pages stay refused to every session, bypass included.
//
// What bypass removes, beyond the open safety profile: tab scoping (any tab
// of the browser), permission prompts and protected-setting prompts,
// untrusted-content markers and injection flags, and the size and time caps
// (raised to their maximums). Still refused: the extension's own pages, and
// whatever Chrome itself refuses (chrome:// pages).
//
// This file holds the pure parts; installBypass() wires them into the worker.

export const BYPASS_KEY = "dangerous_bypass";
export const BYPASS_STORAGE_KEY = "familiar_bypass_v1";
// The person's permission for sessions started with --dangerously-bypass.
export const BYPASS_ALLOW_KEY = "familiar_bypass_allow_v1";
// What the person types on the Permissions page to turn either switch on.
export const BYPASS_PHRASE = "turn off every safety check";

/** Effective settings a bypass call sees, whatever is stored. */
export const BYPASS_SETTINGS = {
  // the open profile's gates, and the ones it leaves on
  upload_block_credentials: false,
  upload_allow_hardlinks: true,
  navigate_file_urls: true,
  navigate_javascript_urls: true,
  permission_mode: "skip",
  permission_mode_panel: "skip",
  permission_sensitive_actions: false,
  site_policy: "open",
  domain_change_check: "off",
  injection_flagging: "off",
  untrusted_content_markers: false,
  untrusted_reminder: false,
  // limits at their maximums
  upload_max_mb: 200,
  upload_roots: "",
  upload_blocked_dirs: "",
  read_page_max_chars: 500000,
  page_text_max_chars: 500000,
  js_result_max_chars: 500000,
  log_max_chars: 500000,
  batch_max_actions: 100,
  batch_max_images: 20,
  batch_time_budget_s: 170
};

export const BYPASS_REFUSED_NOTICE =
  "[familiar] This session was started with --dangerously-bypass, but the person has not allowed sessions to start in bypass mode, so it runs with the normal safety settings (its own tab group, prompts and checks). Only the person can allow it, on the Permissions settings page.";

export const BYPASS_NOTICE =
  "[familiar] Dangerous bypass mode is ON for this session: it can act on every tab in the browser, with no permission prompts, no untrusted-content markers and no safety gates. Familiar's own pages are still refused.";

/** The stored toggle as a boolean. */
export function globalBypassOn(stored) {
  return !!(stored && typeof stored === "object" && stored.on === true);
}

/** config() for a bypass call: the stored config with BYPASS_SETTINGS on top. */
export function applyBypass(cfg) {
  return { ...cfg, ...BYPASS_SETTINGS };
}

/**
 * Wire bypass into the worker. deps: { chrome }. Returns { isOn(meta),
 * globalOn(), sessions } for tests and the other modules.
 */
export function installBypass(familiar, { chrome = globalThis.chrome } = {}) {
  let globalOn = false;
  let allowOn = false;
  const liveSessions = new Set(); // sessions in bypass that made a call and have not ended
  const noticed = new Set(); // sessions already told bypass is on
  const refusedNoticed = new Set(); // sessions already told their flag was not honoured

  // The toolbar badge is shared with the recorder: touch it only when the
  // bypass state changes, and give the title back when bypass ends.
  let shown = false;
  const badge = () => {
    const on = globalOn || liveSessions.size > 0;
    if (on === shown) return;
    shown = on;
    try {
      chrome.action.setBadgeText({ text: on ? "!" : "" });
      if (on) chrome.action.setBadgeBackgroundColor({ color: "#c00000" });
      let title = "Familiar";
      try {
        title = (chrome.runtime.getManifest().action || {}).default_title || title;
      } catch {}
      chrome.action.setTitle({ title: on ? "Familiar: DANGEROUS BYPASS MODE is on" : title });
    } catch {}
  };

  const load = async () => {
    try {
      const got = await chrome.storage.local.get([BYPASS_STORAGE_KEY, BYPASS_ALLOW_KEY]);
      globalOn = globalBypassOn(got && got[BYPASS_STORAGE_KEY]);
      allowOn = globalBypassOn(got && got[BYPASS_ALLOW_KEY]);
    } catch {}
    badge();
  };
  const ready = load();
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes) return;
      if (changes[BYPASS_ALLOW_KEY]) allowOn = globalBypassOn(changes[BYPASS_ALLOW_KEY].newValue);
      if (!changes[BYPASS_STORAGE_KEY]) return;
      globalOn = globalBypassOn(changes[BYPASS_STORAGE_KEY].newValue);
      badge();
      familiar.emit("bypass:changed", { global: globalOn });
    });
  } catch {}

  familiar.setOverride("bypassActive", () => globalOn);
  familiar.setOverride("bypassFlagAllowed", () => allowOn);
  familiar.on("session:ended", (p) => {
    if (p && p.session && liveSessions.delete(String(p.session))) badge();
  });

  // Outermost wrapper: refuse the toggle in set_config, note bypass sessions,
  // and tell a bypass session once that it is in bypass.
  familiar.wrapTools({
    id: "bypass",
    order: 990,
    wrap: (name, next) => async (args, meta) => {
      await ready;
      if (name === "set_config" && args && args.key === BYPASS_KEY) {
        return familiar.error(
          "not_supported",
          `${BYPASS_KEY} cannot be set by a tool, in any mode. Only the person at the browser can turn dangerous bypass mode on, on the Permissions settings page, or start an MCP server with --dangerously-bypass.`,
          "Do not try another way to change it."
        );
      }
      const sess = String((meta && meta.session) || (meta && meta.source) || "unknown");
      if (!familiar.isBypass(meta)) {
        // Asked for with the launch flag, not allowed by the person: the
        // call runs as a normal one, and the session hears why once.
        if (!(meta && meta.bypass === true) || (meta && meta.parent) || refusedNoticed.has(sess)) return next(args, meta);
        const result = await next(args, meta);
        refusedNoticed.add(sess);
        if (!result || !Array.isArray(result.content)) return result;
        return { ...result, content: [...result.content, { type: "text", text: BYPASS_REFUSED_NOTICE }] };
      }
      if (meta && meta.bypass === true && !liveSessions.has(sess)) {
        liveSessions.add(sess);
        badge();
      }
      const result = await next(args, meta);
      if (meta && meta.parent) return result;
      if (noticed.has(sess)) return result;
      noticed.add(sess);
      if (!result || !Array.isArray(result.content)) return result;
      return { ...result, content: [...result.content, { type: "text", text: BYPASS_NOTICE }] };
    }
  });

  return {
    ready,
    globalOn: () => globalOn,
    flagAllowed: () => allowOn,
    sessions: liveSessions,
    isOn: (meta) => familiar.isBypass(meta)
  };
}
