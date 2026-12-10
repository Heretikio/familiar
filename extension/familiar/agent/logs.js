// read_console_messages and read_network_requests with caps and redaction.
//
// Same parameters and filters as the built-ins. Added: each entry is cut to
// 500 characters and the whole list to log_max_chars (one minified bundle URL
// or a logged JSON blob could otherwise fill a small model's context); auth
// values in network URLs are replaced with REDACTED before anything is
// printed or matched; both lists are emptied when the tab moves to another
// site, so what is returned is from the tab's current site only, as the
// official tools do.

import { notInGroup, tabIdOf } from "./util.js";

export const ENTRY_MAX = 500;

/** Firefox exposes no DevTools events to an extension: chrome.debugger.firefox
 * is set by the Firefox shim, so the two tools below can say "cannot read this"
 * rather than "there was nothing". */
export function firefoxCannotReadLogs(chromeApi = globalThis.chrome) {
  try {
    return !!(chromeApi && chromeApi.debugger && chromeApi.debugger.firefox);
  } catch {
    return false;
  }
}

export function cannotReadText(tool, kind) {
  return `Error [unsupported_on_firefox]: ${tool} cannot read a page's ${kind} on Firefox (the browser gives extensions no DevTools events). This is not "there was nothing": use javascript_tool to inspect the page, or the browser's own console.`;
}
const SECRET_WORDS = /^(token|key|secret|password|passwd|auth|signature|sig|session|code|credential)s?$/i;
// Run-together names that end in a credential word: apikey, accesstoken.
const SECRET_SUFFIX = /(token|key|secret|password|passwd|signature|credential)s?$/i;

/**
 * Is this query parameter name one whose value is a credential? Matches a
 * whole word of the name (access_token, X-Api-Key, sessionId, authCode), or a
 * run-together name ending in one (apikey). "code" and "sig" only count as a
 * whole word, so zipcode and design stay readable.
 */
export function isSecretParam(name) {
  const n = String(name || "");
  const parts = n.replace(/([a-z0-9])([A-Z])/g, "$1_$2").split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (parts.some((p) => SECRET_WORDS.test(p))) return true;
  return SECRET_SUFFIX.test(n);
}

/**
 * Replace auth-like query values and user:pass@ in a URL with REDACTED. Works
 * on strings that are not valid URLs too (it never throws), and keeps the rest
 * of the URL as it was so a urlPattern still matches it.
 */
export function redactUrl(url) {
  let s = String(url ?? "");
  // user:pass@host (or user@host) right after the scheme.
  s = s.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/?#@\s]*)@/i, (m, scheme) => `${scheme}REDACTED@`);
  // name=value pairs in the query and in the fragment (OAuth puts tokens there).
  s = s.replace(/([?&#;])([^=&#;?\s]+)=([^&#;\s]*)/g, (m, sep, name, value) => {
    let decoded = name;
    try {
      decoded = decodeURIComponent(name);
    } catch {}
    return isSecretParam(decoded) && value !== "" ? `${sep}${name}=REDACTED` : m;
  });
  return s;
}

/** Cut one entry to ENTRY_MAX characters. */
export function capEntry(line, max = ENTRY_MAX) {
  return line.length <= max ? line : `${line.slice(0, max - 3)}...`;
}

/**
 * Keep the newest lines that fit in max characters (in their original order)
 * and say how many older ones were left out.
 */
export function capLines(lines, max) {
  const kept = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const cost = lines[i].length + 1;
    if (used + cost > max && kept.length) break;
    if (used + cost > max) {
      kept.push(lines[i].slice(0, Math.max(0, max - 4)) + "...");
      used = max;
      break;
    }
    kept.push(lines[i]);
    used += cost;
  }
  kept.reverse();
  return { lines: kept, omitted: lines.length - kept.length };
}

function moreNote(omitted) {
  return omitted > 0 ? `\n(${omitted} more entries not shown: narrow the pattern or lower the limit)` : "";
}

export function hostOf(url) {
  try {
    return new URL(String(url)).host;
  } catch {
    return null;
  }
}

/**
 * Did the tab move to another site? before is the last host this worker saw
 * for the tab (undefined when it has not seen one yet). An unknown "before"
 * counts as a move: the lists may hold another site's entries, and showing
 * those is worse than dropping a few of this site's.
 */
export function siteChanged(before, host) {
  return before === undefined || before !== host;
}

export function installLogs(familiar) {
  // Last top-level host seen per tab. A move to another site empties that
  // tab's console and network lists (a same-site navigation keeps them).
  //
  // "Current site only" is decided by WHEN an entry was recorded, not by the
  // URL stored with it: a console entry's url is the script (or failed
  // resource) it came from, which on most sites is a CDN or API host, so
  // filtering on it would hide the page's own errors.
  const lastHost = new Map();
  try {
    chrome.tabs.onUpdated.addListener((tabId, info) => {
      if (!info || !info.url) return;
      const host = hostOf(info.url);
      const before = lastHost.get(tabId);
      lastHost.set(tabId, host);
      if (!siteChanged(before, host)) return;
      try {
        const core = familiar.core;
        if ((core.networkRequests.get(tabId) || []).length) core.networkRequests.set(tabId, []);
        if ((core.consoleMessages.get(tabId) || []).length) core.consoleMessages.set(tabId, []);
      } catch {}
    });
    chrome.tabs.onRemoved.addListener((tabId) => lastHost.delete(tabId));
  } catch {}

  familiar.defineTool(
    "read_console_messages",
    async (args = {}, meta) => {
      const tabId = tabIdOf(args);
      if (!(await familiar.core.isInGroup(tabId))) return notInGroup(familiar, args.tabId);
      if (firefoxCannotReadLogs(chrome)) return familiar.text(cannotReadText("read_console_messages", "console"));
      const { pattern, onlyErrors, clear } = args;
      const limit = Number.isFinite(args.limit) && args.limit > 0 ? Math.floor(args.limit) : 100;
      const core = familiar.core;
      await core.ensureAttached(tabId);
      await core.ensureDomain(tabId, "Console");
      await core.ensureDomain(tabId, "Runtime");

      try {
        if (!lastHost.has(tabId)) lastHost.set(tabId, hostOf((await chrome.tabs.get(tabId)).url));
      } catch {}
      // A bad regular expression falls back to a plain substring search.
      let matches = () => true;
      if (pattern) {
        let rx = null;
        try {
          rx = new RegExp(pattern, "i");
        } catch {}
        matches = rx ? (entry) => rx.test(entry.text) || rx.test(entry.level) : (entry) => String(entry.text).includes(pattern);
      }
      const isError = (entry) => entry.level === "error" || entry.level === "exception";
      const kept = (core.consoleMessages.get(tabId) || []).filter((entry) => (!onlyErrors || isError(entry)) && matches(entry));
      const msgs = kept.length > limit ? kept.slice(kept.length - limit) : kept;
      if (clear) core.consoleMessages.set(tabId, []);
      if (msgs.length === 0) return familiar.text("No console messages matching the pattern.");

      const lines = msgs.map((m) => capEntry(`[${m.level}] ${m.text}${m.url ? ` (${redactUrl(m.url)})` : ""}`));
      const capped = capLines(lines, familiar.config(tabId, meta).log_max_chars);
      return familiar.text(`Console messages (${capped.lines.length}):\n${capped.lines.join("\n")}${moreNote(capped.omitted)}`);
    },
    "agent"
  );

  familiar.defineTool(
    "read_network_requests",
    async (args = {}, meta) => {
      const tabId = tabIdOf(args);
      if (!(await familiar.core.isInGroup(tabId))) return notInGroup(familiar, args.tabId);
      if (firefoxCannotReadLogs(chrome)) return familiar.text(cannotReadText("read_network_requests", "network"));
      const { urlPattern, clear } = args;
      const limit = Number.isFinite(args.limit) && args.limit > 0 ? Math.floor(args.limit) : 100;
      const core = familiar.core;
      await core.ensureAttached(tabId);
      await core.ensureDomain(tabId, "Network");
      try {
        if (!lastHost.has(tabId)) lastHost.set(tabId, hostOf((await chrome.tabs.get(tabId)).url));
      } catch {}

      const shown = [];
      for (const entry of core.networkRequests.get(tabId) || []) {
        const url = redactUrl(entry.url);
        if (!urlPattern || url.includes(urlPattern)) shown.push({ ...entry, url });
      }
      const reqs = shown.length > limit ? shown.slice(shown.length - limit) : shown;
      // The worker's requestId index is private; an empty list is enough, since
      // a late event for a cleared request only updates a record nobody lists.
      if (clear) core.networkRequests.set(tabId, []);
      if (reqs.length === 0) return familiar.text("No network requests matching the pattern.");

      const lines = reqs.map((r) =>
        capEntry(`${r.method} ${r.url} ${r.status ? `\u2192 ${r.status}` : "(pending)"}${r.mimeType ? ` [${r.mimeType}]` : ""}`)
      );
      const capped = capLines(lines, familiar.config(tabId, meta).log_max_chars);
      return familiar.text(`Network requests (${capped.lines.length}):\n${capped.lines.join("\n")}${moreNote(capped.omitted)}`);
    },
    "agent"
  );
}
