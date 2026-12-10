// Familiar fork, permissions: update_plan.
//
// In skip mode a plan needs no approval. In ask and plan mode the user
// approves it once in the prompt window, and its domains are then allowed for
// that session only (kept in chrome.storage.session). A deny rule still wins.

import { normalizeHost, hashString, oneLine, isIpHost } from "./engine.js";

// A rule covers subdomains, so approving one of these would approve every
// site under it. A short built-in list; it is not the full public suffix list.
export const PUBLIC_SUFFIXES = new Set([
  "co.uk", "com.au", "co.jp", "com.br", "co.nz", "co.in", "com.mx",
  "github.io", "pages.dev", "web.app", "vercel.app", "netlify.app"
]);

export const PLAN_MAX_DOMAINS = 30;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * validatePlanDomains(domains) -> { ok: true, domains } | { ok: false, bad, reason }
 * Lower-case host names only, at least two labels, not a bare public suffix.
 */
export function validatePlanDomains(domains) {
  if (!Array.isArray(domains) || !domains.length) return { ok: false, bad: "", reason: "domains must be a non-empty list of host names" };
  // The user has to read the list before approving it.
  if (domains.length > PLAN_MAX_DOMAINS) return { ok: false, bad: "", reason: `a plan can name at most ${PLAN_MAX_DOMAINS} domains (got ${domains.length})` };
  const out = [];
  for (const raw of domains) {
    const d = typeof raw === "string" ? raw.trim() : "";
    const shown = oneLine(raw, 80);
    if (!d) return { ok: false, bad: shown, reason: "an entry is empty" };
    if (/[\s]/.test(d)) return { ok: false, bad: shown, reason: "host names have no spaces" };
    if (/:\/\/|^[a-z][a-z0-9+.-]*:/i.test(d)) return { ok: false, bad: shown, reason: "give the host name only, without a scheme like https://" };
    if (/[/?#@]/.test(d)) return { ok: false, bad: shown, reason: "give the host name only, without a path" };
    if (d.includes("*")) return { ok: false, bad: shown, reason: "wildcards are not accepted; a domain already covers its subdomains" };
    if (d !== d.toLowerCase()) return { ok: false, bad: shown, reason: "host names must be lower case" };
    const h = normalizeHost(d);
    const labels = h.split(".");
    if (labels.length < 2) return { ok: false, bad: shown, reason: "a single label would approve a whole top-level domain" };
    if (!labels.every((l) => LABEL.test(l))) return { ok: false, bad: shown, reason: "not a valid host name" };
    // A name never ends in a number; an IP address has exactly four. "0.1"
    // would otherwise read as the parent of every address that ends in it.
    if (/^\d+$/.test(labels[labels.length - 1]) && !isIpHost(h)) return { ok: false, bad: shown, reason: "not a valid host name or IP address" };
    if (PUBLIC_SUFFIXES.has(h)) return { ok: false, bad: shown, reason: "a public suffix would approve every site under it" };
    if (!out.includes(h)) out.push(h);
  }
  return { ok: true, domains: out };
}

/** The plan as text, for results and the prompt. */
export function planText(domains, approach) {
  const lines = [`Domains: ${domains.join(", ")}`, "", "Approach:"];
  for (const step of approach) lines.push(`- ${oneLine(step, 200)}`);
  return lines.join("\n");
}

export function planKey(session, domains, approach) {
  return `${session}|plan|${hashString(JSON.stringify([domains, approach]))}`;
}
