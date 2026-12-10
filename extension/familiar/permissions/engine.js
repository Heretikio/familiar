// Familiar fork, permissions: the pure decision logic and small helpers.
//
// Nothing here touches chrome.*, so every rule is table-tested in node. The
// gate (gate.js) gathers the facts (mode, rule, plan, sensitivity) and asks
// decide() what to do; it never makes a permission decision of its own.

export const MODES = ["skip", "ask", "plan"];
export const PANEL_MODES = ["inherit", "skip", "ask", "plan"];
export const SITE_POLICIES = ["open", "allowlist"];
export const RULE_DECISIONS = ["allow", "deny", "ask"];

/**
 * decide({ mode, sitePolicy, rule, planApproved, type, sensitive, sensitiveGate })
 *   -> "allow" | "deny" | "prompt"
 *
 * rule is the decision of the site rule that covers the host ("allow",
 * "deny", "ask") or null. sensitiveGate says whether sensitive actions are
 * asked about again on an allowed site (permission_sensitive_actions, only in
 * ask and plan mode). The order matters: the user's own block list wins over
 * everything, then the allowlist policy, then the user's own "ask" list, and
 * only then the mode. In ask and plan mode an action is allowed by an allow
 * rule or by a plan the user approved for this session.
 */
export function decide({ mode = "skip", sitePolicy = "open", rule = null, planApproved = false, sensitive = false, sensitiveGate = false } = {}) {
  if (rule === "deny") return "deny";
  if (sitePolicy === "allowlist" && rule !== "allow") return "deny";
  if (rule === "ask") return "prompt";
  if (mode === "skip" || !MODES.includes(mode)) {
    // An unknown mode cannot come from a validated config; treat it as the
    // default rather than inventing a stricter one nobody chose.
    return "allow";
  }
  const gated = !!(sensitive && sensitiveGate);
  // ask and plan differ in what the agent is told (plan mode points it to
  // update_plan), not in what an approved plan means: update_plan prompts in
  // both modes, and a plan the user approved covers its domains for that
  // session in both (acceptance criterion 4 of the package spec).
  return (rule === "allow" || planApproved) && !gated ? "allow" : "prompt";
}

/**
 * The mode that applies to one call. The side panel can have its own mode
 * (permission_mode_panel), because the in-browser model is the weakest link.
 * The panel has no update_plan tool, so "plan" acts as "ask" there.
 */
export function effectiveMode(cfg, meta) {
  const global = MODES.includes(cfg && cfg.permission_mode) ? cfg.permission_mode : "skip";
  if (meta && meta.source === "panel") {
    const p = cfg && cfg.permission_mode_panel;
    const m = p && p !== "inherit" && MODES.includes(p) ? p : global;
    return m === "plan" ? "ask" : m;
  }
  return global;
}

/** True when any mode in force (MCP or panel) asks before acting. */
export function anyModeAsks(cfg) {
  return effectiveMode(cfg, { source: "mcp" }) !== "skip" || effectiveMode(cfg, { source: "panel" }) !== "skip";
}

// --- page-controlled strings ------------------------------------------------

// Control characters, plus the Unicode bidi and line/paragraph separators a
// page can use to make one line look like two or reorder what is shown.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;

/**
 * Make a page-controlled string safe to print on one line outside the
 * untrusted-content wrapper: control characters removed, whitespace
 * collapsed, cut to max with "...", double quotes turned into single ones so
 * the caller can print it inside double quotes. Maxima in use: title 120,
 * URL 200, element text 80, summary 200, dialog message 200.
 */
export function oneLine(str, max = 200) {
  let s = str === undefined || str === null ? "" : String(str);
  s = s.replace(CONTROL, " ").replace(/\s+/g, " ").trim().replace(/"/g, "'");
  const limit = Math.max(4, Number(max) || 200);
  if (s.length > limit) s = s.slice(0, limit - 3).trimEnd() + "...";
  return s;
}

/** oneLine() inside double quotes, the way every such string is printed. */
export function quoted(str, max) {
  return `"${oneLine(str, max)}"`;
}

/** Short stable hash (FNV-1a, 32 bit, hex). Used for fingerprints only. */
export function hashString(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

// --- hosts -------------------------------------------------------------------

/** Lower-case host name without a trailing dot, or null. */
export function normalizeHost(host) {
  if (typeof host !== "string") return null;
  const h = host.trim().toLowerCase().replace(/\.$/, "");
  return h || null;
}

/**
 * An IP address used as a host. It has no subdomains: "0.1" must not cover
 * 10.0.0.1 and 127.0.0.1 the way "example.com" covers "www.example.com".
 */
export function isIpHost(host) {
  return typeof host === "string" && (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith("["));
}

/** True when ruleHost covers host (the same host or a subdomain of it). */
export function hostCovers(ruleHost, host) {
  const r = normalizeHost(ruleHost);
  const h = normalizeHost(host);
  if (!r || !h) return false;
  return h === r || (!isIpHost(h) && h.endsWith("." + r));
}

/**
 * The rule that applies to host from a sites map: the exact host first, then
 * each parent domain, so an exact subdomain rule wins over its parent.
 * Returns { host, decision } or null.
 */
export function findRule(sites, host) {
  const h = normalizeHost(host);
  if (!h || !sites || typeof sites !== "object") return null;
  const labels = isIpHost(h) ? [h] : h.split(".");
  for (let i = 0; i < labels.length; i++) {
    const candidate = labels.slice(i).join(".");
    const r = Object.prototype.hasOwnProperty.call(sites, candidate) ? sites[candidate] : null;
    if (r && RULE_DECISIONS.includes(r.decision)) return { host: candidate, decision: r.decision };
  }
  return null;
}

/** Host of an http(s) URL, or null for every other scheme or a bad URL. */
export function hostOfUrl(url) {
  if (typeof url !== "string" || !url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return normalizeHost(u.hostname);
  } catch {
    return null;
  }
}

/**
 * The site a tab's URL shows, or null when it shows none.
 *
 * A plain http(s) URL gives its host. Three wrappers carry a site inside
 * them and are read as that site, so a deny rule or an ask rule cannot be
 * walked around by opening the page in another dress:
 *   view-source:https://example.com/   the page's source
 *   blob:https://example.com/<uuid>    a blob made by that origin
 *   filesystem:https://example.com/... a file stored by that origin
 */
export function pageHost(url) {
  if (typeof url !== "string" || !url) return null;
  let u = url.trim();
  while (/^view-source:/i.test(u)) u = u.slice("view-source:".length).trim();
  const wrapped = /^(?:blob|filesystem):(.*)$/is.exec(u);
  if (wrapped) u = wrapped[1].trim();
  return hostOfUrl(u);
}

/** What the built-in navigate in background.js turns its url into. */
function builtinNavigateUrl(url) {
  let target = url;
  if (!/^https?:\/\//i.test(target) && !target.startsWith("about:") && !target.startsWith("chrome:") && !target.startsWith("brave:")) {
    target = "https://" + target.replace(/^[a-z]{1,5}:\/+/i, "");
  }
  return target;
}

// Short schemes that never load a web site. Any scheme longer than five
// letters that is not http(s) (chrome:, chrome-extension:, javascript:,
// devtools:, vivaldi: ...) is treated the same way.
const HOSTLESS_SCHEMES = new Set(["about", "brave", "edge", "file", "data"]);

/**
 * resolveNavigate(url, { builtin }) -> { host, url, history }
 *
 * The host a navigate call will land on (null when it has none), and the url
 * to hand to the tool. The gate must never disagree with the tool about the
 * host: a call it reads as "no site" that the tool then opens on a site
 * would walk past a deny rule, the allowlist and the ask prompt.
 *
 * Two navigate tools exist. builtin true: the built-in one is in place, and
 * its own rewriting is mirrored exactly (it turns every scheme of up to five
 * letters into https://, so "file:///evil.test/" and "About://evil.test/"
 * open evil.test, and it compares "about:" with the case as typed).
 * builtin false: another package replaced navigate and keeps a typed scheme
 * (file:, view-source:, data:). Its exact rules are not this file's to know,
 * so anything that is not already an unmistakable address is handed on as
 * the canonical https:// URL the host was read from: one string, one reading.
 *
 * history is true for "back" and "forward", which stay on the tab's history
 * (the caller uses the tab's current host).
 */
export function resolveNavigate(urlIn, { builtin = false } = {}) {
  if (typeof urlIn !== "string") return { host: null, url: urlIn, history: false };
  // A browser drops ASCII tab and newline characters wherever they stand in a
  // URL, and so does the navigate tool. They are dropped here first, and the
  // cleaned string is what is handed on: "https\n:evil.test" and
  // "ht\ttps://evil.test" must not read as "no site" (or as the site "https")
  // here and then open evil.test.
  const url = urlIn.replace(/[\t\n\r]/g, "");
  const none = { host: null, url, history: false };
  if (builtin) {
    if (url === "back" || url === "forward") return { host: null, url, history: true };
    const target = builtinNavigateUrl(url);
    if (!/^https?:\/\//i.test(target)) return none; // about:, chrome:, brave: as typed
    return { host: hostOfUrl(target), url, history: false };
  }
  const raw = url.trim();
  if (!raw) return none;
  if (/^(?:back|forward)$/i.test(raw)) return { host: null, url, history: true };
  let inner = raw;
  let prefix = "";
  while (/^view-source:/i.test(inner)) {
    prefix = "view-source:";
    inner = inner.slice("view-source:".length).trim();
  }
  const m = /^([a-z][a-z0-9+.-]*):(.*)$/is.exec(inner);
  // "localhost:3000/x" looks like a scheme but is host:port.
  const hostPort = !!m && /^\d+(?:[/?#]|$)/.test(m[2]);
  let candidate = null; // the address as an absolute http(s) URL
  let asTyped = false; // true when every navigate reads the typed form the same way
  if (m && !hostPort) {
    const scheme = m[1].toLowerCase();
    const rest = m[2];
    if (scheme === "http" || scheme === "https") {
      if (rest.startsWith("//")) {
        candidate = inner;
        asTyped = true;
      } else {
        // "http:evil.test", "https:\\evil.test": a mangled prefix.
        candidate = "https://" + rest.replace(/^[/\\]+/, "");
      }
    } else if (scheme === "blob" || scheme === "filesystem") {
      return { host: pageHost(inner), url, history: false };
    } else if (HOSTLESS_SCHEMES.has(scheme) || scheme.length > 5 || !/^[/\\]/.test(rest)) {
      // file:, about:, data:, chrome:, mailto: and the like: no site. The
      // navigate tool (and the sessions package's settings) decide on them.
      return none;
    } else {
      // "hps://x.com", "ftp://x.com": read as a web address, as both navigate
      // tools do for a short unknown scheme.
      candidate = "https://" + rest.replace(/^[/\\]+/, "");
    }
  } else if (/^[/\\]/.test(inner)) {
    candidate = "https://" + inner.replace(/^[/\\]+/, ""); // "//example.com/x"
  } else {
    candidate = "https://" + inner; // "example.com/x", "localhost:3000"
    asTyped = true;
  }
  let parsed = null;
  try {
    parsed = new URL(candidate);
  } catch {
    return none; // not an address at all; the tool says so
  }
  const host = normalizeHost(parsed.hostname);
  if (!host) return none;
  return { host, url: asTyped ? url : prefix + parsed.href, history: false };
}

/**
 * A data: URL as a navigate target (view-source: prefixes and the tab and
 * newline characters a browser drops are looked through). Such a page has no
 * site, but it carries its own markup and script, so it can send the tab
 * anywhere by itself.
 */
export function isDataUrl(url) {
  if (typeof url !== "string") return false;
  let u = url.replace(/[\t\n\r]/g, "").trim();
  while (/^view-source:/i.test(u)) u = u.slice("view-source:".length).trim();
  return /^data:/i.test(u);
}

/**
 * A short, fixed label for a page that shows no site, used where a host name
 * would stand: "about:blank", "data: page", "file: page". Built from the
 * scheme only, so nothing a page controls is in it.
 */
export function sitelessLabel(url) {
  let u = typeof url === "string" ? url.replace(/[\t\n\r]/g, "").trim().toLowerCase() : "";
  while (u.startsWith("view-source:")) u = u.slice("view-source:".length).trim();
  if (!u || u.startsWith("about:")) return "about:blank";
  const m = /^([a-z][a-z0-9+.-]{0,30}):/.exec(u);
  return m ? `${m[1]}: page` : "a page without a site";
}

/** The host a navigate call will land on, or null. See resolveNavigate. */
export function navigateHost(url, options) {
  return resolveNavigate(url, options).host;
}

/** Source attribute for the untrusted-content wrapper: origin plus path. */
export function sourceOf(url) {
  if (typeof url !== "string" || !url) return "";
  let s = "";
  try {
    const u = new URL(url);
    s = u.origin && u.origin !== "null" ? u.origin + u.pathname : `${u.protocol}${u.pathname}`;
  } catch {
    s = url.split(/[?#]/)[0];
  }
  s = s.replace(CONTROL, "").slice(0, 200);
  return s.replace(/"/g, "%22").replace(/</g, "%3C").replace(/>/g, "%3E");
}
