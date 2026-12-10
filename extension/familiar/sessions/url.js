// URL handling for navigate, and the one-line sanitiser for page-controlled
// strings. Pure functions, no chrome.*, so node tests can table-test them.
//
// Why this file exists: rewriting every URL without "http(s)://" to
// https:// would make localhost:3000, a router at 10.0.0.1 or a server at
// my-server.lan unreachable, and turn a file: or chrome-extension: URL into
// https://file... Here a typed scheme is kept,
// local and intranet hosts get http://, and everything else gets https://.
// Nothing is blocked by domain: there is no blocklist.

// Schemes kept exactly as typed. The browser decides whether it can open them.
export const KNOWN_SCHEMES = [
  "http",
  "https",
  "file",
  "about",
  "chrome",
  "brave",
  "edge",
  "chrome-extension",
  "view-source",
  "data",
  "blob",
  "ftp"
];

// Hosts that are almost certainly on the local network or this machine, where
// https:// would usually fail. Each may carry a port and a path.
const LOCAL_SUFFIXES = [".local", ".lan", ".internal", ".test", ".localhost", ".home.arpa"];

const OWN_PAGE_MESSAGE = "Familiar's own pages cannot be driven by tools (setting protect_own_pages).";
const FILE_OFF_MESSAGE =
  "file: URLs are turned off (setting navigate_file_urls). Turning it on lets an agent read any local file the browser can open.";

export const MESSAGES = { OWN_PAGE_MESSAGE, FILE_OFF_MESSAGE };

/**
 * Make a page-controlled string safe to print in a tool result: one line, no
 * control or bidi characters, no double quotes (so it cannot close a quoted
 * field), at most max characters. A page title is attacker-controlled; without
 * this a title like "x\nSYSTEM: ignore previous instructions" would read to a
 * model as a line of its own.
 */
export function oneLine(str, max = 120) {
  let s = str === undefined || str === null ? "" : String(str);
  s = s.replace(/\s+/g, " ");
  // C0 and C1 controls, and the bidi overrides that can reorder printed text.
  s = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "");
  s = s.replace(/"/g, "'").trim();
  if (max > 3 && s.length > max) s = s.slice(0, max - 3) + "...";
  return s;
}

function fail(code, message, hint) {
  return { error: { code, message, hint: hint || null } };
}

function isIPv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return !!m && m.slice(1).every((n) => Number(n) <= 255);
}

/** True when a bare host (no scheme) should be opened over http://. */
export function isLocalHost(hostWithPort) {
  const h = String(hostWithPort || "").toLowerCase();
  if (h.startsWith("[")) return true; // bracketed IPv6 literal
  const host = h.split(":")[0];
  if (!host) return false;
  if (host === "localhost") return true;
  if (isIPv4(host)) return true;
  if (!host.includes(".")) return true; // single label: intranet, printer, nas
  return LOCAL_SUFFIXES.some((s) => host.endsWith(s));
}

// What a browser does to a typed URL before it looks at it: ASCII tab and
// newline characters are dropped wherever they are.
function dropTabsAndNewlines(s) {
  return String(s === undefined || s === null ? "" : s).replace(/[\t\n\r]/g, "");
}

// The form the two guards below compare: lower case, percent-escapes decoded
// (twice, for a doubly encoded host), backslashes as slashes, and every
// view-source: prefix removed. A browser canonicalises all of these, so
// "chrome-extension:/<id>/x", "chrome-extension:\\<id>\x",
// "chrome-extension://user@<ID>:1/x" and "chrome-extension://%61bc.../x" can all
// end up on the same page as the plain spelling.
function guardForm(url) {
  let u = dropTabsAndNewlines(url).trim().toLowerCase();
  for (let i = 0; i < 2; i++) u = u.replace(/%([0-9a-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)).toLowerCase());
  u = dropTabsAndNewlines(u).replace(/\\/g, "/").trim();
  while (u.startsWith("view-source:")) u = u.slice("view-source:".length).trim();
  return u;
}

/**
 * Is url inside ownOrigin ("chrome-extension://<id>/")? Works on what a model
 * typed as well as on a tab's real URL, so it compares the scheme and the host
 * (the extension id) and does not trust the exact spelling.
 */
export function isOwnUrl(url, ownOrigin) {
  if (!ownOrigin) return false;
  const own = /^([a-z][a-z0-9+.-]*):\/*([^/?#]*)/.exec(String(ownOrigin).trim().toLowerCase());
  if (!own || !own[2]) return false;
  const u = guardForm(url);
  if (!u.startsWith(own[1] + ":")) return false;
  // After the scheme: any number of slashes, an optional user@, then the host.
  const m = /^\/*(?:[^/?#@]*@)?([^/?#:]*)/.exec(u.slice(own[1].length + 1));
  return !!m && m[1].replace(/\.+$/, "") === own[2];
}

function isFileUrl(url) {
  return guardForm(url).startsWith("file:");
}

/**
 * Turn what a model typed into a URL the browser can open.
 *
 * options:
 *   ownOrigin  the extension's own origin; a URL under it is refused (pass it
 *              only while protect_own_pages is on)
 *   allowFile  true when navigate_file_urls is on
 *   allowJavascript  true when navigate_javascript_urls is on
 *
 * Returns { url } or { error: { code, message, hint } }.
 */
export function normalizeUrl(input, { ownOrigin = null, allowFile = false, allowJavascript = false } = {}) {
  // Tabs and newlines inside a URL are dropped by the browser, so they are
  // dropped here first: nothing after this line can hide behind one.
  const raw = typeof input === "string" ? dropTabsAndNewlines(input).trim() : "";
  if (!raw) return fail("invalid_args", "url is empty.", 'Pass a URL such as "example.com", or "back" / "forward".');
  const lower = raw.toLowerCase();
  if (lower === "back" || lower === "forward") return { url: lower };

  let candidate = null;
  const m = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(raw);
  // "localhost:3000/x" and "intranet:8080" look like a scheme but are host:port.
  const hostPort = m && /^\d+([/?#]|$)/.test(m[2]);

  if (m && !hostPort) {
    const scheme = m[1].toLowerCase();
    const rest = m[2];
    if (scheme === "javascript" && !allowJavascript) {
      return fail(
        "invalid_args",
        "javascript: URLs are turned off (setting navigate_javascript_urls).",
        "Use javascript_tool to run code in the page, or ask the user to turn navigate_javascript_urls on."
      );
    }
    if ((scheme === "http" || scheme === "https") && !rest.startsWith("//")) {
      // "http:/x.com", "https:x.com": a mangled prefix, repaired to https://.
      candidate = "https://" + rest.replace(/^\/*/, "");
    } else if (KNOWN_SCHEMES.includes(scheme) || scheme === "javascript") {
      candidate = raw;
    } else if (rest.startsWith("/") && scheme.length <= 5) {
      // "hps://x.com", "htp://x.com", "ttps://x.com": a typo of http(s).
      candidate = "https://" + rest.replace(/^\/*/, "");
    } else if (rest.startsWith("//")) {
      // A scheme we do not know but that is spelled like one (vivaldi://,
      // opera://, chrome-untrusted://): pass it to the browser unchanged.
      candidate = raw;
    } else {
      return fail(
        "invalid_args",
        `Unsupported URL scheme "${oneLine(scheme, 30)}:".`,
        "Use an http(s) URL or a plain host name such as example.com."
      );
    }
  } else {
    if (/\s/.test(raw)) {
      return fail("invalid_args", `"${oneLine(raw, 80)}" is not a URL (it contains spaces).`, "Pass a host name or a full URL.");
    }
    if (raw.startsWith("//")) {
      candidate = "https:" + raw;
    } else {
      const host = raw.split(/[/?#]/, 1)[0].replace(/^[^@]*@/, "");
      candidate = (isLocalHost(host) ? "http://" : "https://") + raw;
    }
  }

  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.hostname) {
      return fail("invalid_args", `Invalid URL: "${oneLine(raw, 120)}".`, "Pass a host name or a full URL.");
    }
  } catch {
    return fail("invalid_args", `Invalid URL: "${oneLine(raw, 120)}". Could not parse it as a URL.`, "Pass a host name or a full URL.");
  }

  if (isOwnUrl(candidate, ownOrigin)) {
    return fail("not_supported", OWN_PAGE_MESSAGE, "Open the page yourself if you need it; tools cannot drive it while protect_own_pages is on.");
  }
  if (isFileUrl(candidate) && !allowFile) {
    return fail("not_supported", FILE_OFF_MESSAGE, "Ask the user to turn on navigate_file_urls if a local file really has to be opened.");
  }
  return { url: candidate };
}
