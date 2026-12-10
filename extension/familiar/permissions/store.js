// Familiar fork, permissions: where decisions are kept.
//
// Two stores:
//   - chrome.storage.local["familiar_permissions_v1"]: the user's site rules and
//     the decision history. Kept in memory and refreshed on storage change,
//     so the gate reads rules without an await on every call.
//   - chrome.storage.session["familiar_perm_state_v1"]: what this browser session
//     granted: "Allow once" grants, recent declines, approved plans. Session
//     storage survives a service worker restart (so an approval that arrives
//     while the worker sleeps is not lost) and is wiped when the browser quits.

import { findRule, normalizeHost, hostCovers, oneLine, RULE_DECISIONS } from "./engine.js";

export const RULES_KEY = "familiar_permissions_v1";
export const STATE_KEY = "familiar_perm_state_v1";
export const HISTORY_MAX = 200;

export const GRANT_MS = 5 * 60 * 1000;
export const DECLINE_MS = 60 * 1000;

function emptyRules() {
  return { version: 1, sites: {}, history: [] };
}

/** Accept only the documented shape; anything else reads as empty. */
export function sanitizeRules(raw) {
  const out = emptyRules();
  if (!raw || typeof raw !== "object") return out;
  if (raw.sites && typeof raw.sites === "object" && !Array.isArray(raw.sites)) {
    for (const [host, r] of Object.entries(raw.sites)) {
      const h = normalizeHost(host);
      if (h && r && RULE_DECISIONS.includes(r.decision)) {
        out.sites[h] = { decision: r.decision, addedAt: Number(r.addedAt) || 0, source: String(r.source || "settings") };
      }
    }
  }
  if (Array.isArray(raw.history)) out.history = raw.history.filter((e) => e && typeof e === "object").slice(0, HISTORY_MAX);
  return out;
}

function emptyState() {
  return { grants: [], declines: [], plans: {} };
}

function sanitizeState(raw) {
  const out = emptyState();
  if (!raw || typeof raw !== "object") return out;
  if (Array.isArray(raw.grants)) out.grants = raw.grants.filter((g) => g && typeof g.session === "string");
  if (Array.isArray(raw.declines)) out.declines = raw.declines.filter((d) => d && typeof d.session === "string");
  if (raw.plans && typeof raw.plans === "object") {
    for (const [s, list] of Object.entries(raw.plans)) if (Array.isArray(list)) out.plans[s] = list.filter((d) => typeof d === "string");
  }
  return out;
}

export function createStore(chromeApi, { now = () => Date.now() } = {}) {
  let rules = emptyRules();
  let state = emptyState();
  let loaded = false;
  let writing = Promise.resolve();

  // Serialise writes so two decisions in one tick do not overwrite each other.
  const queue = (fn) => {
    writing = writing.then(fn, fn).catch(() => {});
    return writing;
  };

  const ready = (async () => {
    try {
      const got = await chromeApi.storage.local.get(RULES_KEY);
      rules = sanitizeRules(got[RULES_KEY]);
    } catch {}
    try {
      const got = await chromeApi.storage.session.get(STATE_KEY);
      state = sanitizeState(got[STATE_KEY]);
    } catch {}
    loaded = true;
  })();

  function prune() {
    const t = now();
    state.grants = state.grants.filter((g) => g.until > t);
    state.declines = state.declines.filter((d) => d.until > t);
  }

  // Every change waits for the first load. An answer to a prompt can be the
  // message that woke the worker: without the wait, the load would finish
  // after the change and put the older state from storage back over it, and
  // the approval the user just gave would be gone.
  const afterLoad = (fn) => (loaded ? fn() : ready.then(fn));

  function saveState() {
    prune();
    const snapshot = JSON.parse(JSON.stringify(state));
    return queue(() => chromeApi.storage.session.set({ [STATE_KEY]: snapshot }));
  }

  /** Read-modify-write the rules, starting from what storage holds now. */
  function updateRules(mutate) {
    return queue(async () => {
      let current = rules;
      try {
        const got = await chromeApi.storage.local.get(RULES_KEY);
        current = sanitizeRules(got[RULES_KEY]);
      } catch {}
      mutate(current);
      rules = current;
      await chromeApi.storage.local.set({ [RULES_KEY]: current });
    });
  }

  return {
    ready,
    get loaded() {
      return loaded;
    },
    /** For the gate's fast path: does any rule restrict or prompt? */
    hasRestrictiveRules() {
      for (const r of Object.values(rules.sites)) if (r.decision !== "allow") return true;
      return false;
    },
    ruleFor(host) {
      return findRule(rules.sites, host);
    },
    sites() {
      return { ...rules.sites };
    },
    history() {
      return rules.history.slice();
    },
    setRule(host, decision, source = "prompt") {
      const h = normalizeHost(host);
      if (!h || !RULE_DECISIONS.includes(decision)) return Promise.resolve();
      return afterLoad(() => {
        rules.sites[h] = { decision, addedAt: now(), source };
        return updateRules((r) => {
          r.sites[h] = { decision, addedAt: now(), source };
        });
      });
    },
    removeRule(host) {
      const h = normalizeHost(host);
      return afterLoad(() => {
        delete rules.sites[h];
        return updateRules((r) => {
          delete r.sites[h];
        });
      });
    },
    addHistory(entry) {
      const row = {
        t: now(),
        host: oneLine(entry.host || "", 200),
        tool: entry.tool || "",
        action: oneLine(entry.action || "", 80),
        summary: oneLine(entry.summary || "", 200),
        decision: entry.decision || "",
        session: oneLine(entry.session || "", 80)
      };
      return afterLoad(() => {
        rules.history = [row, ...rules.history].slice(0, HISTORY_MAX);
        return updateRules((r) => {
          r.history = [row, ...r.history].slice(0, HISTORY_MAX);
        });
      });
    },
    /** storage.onChanged: keep the in-memory rules current. */
    onStorageChanged(changes, area) {
      // Session state is written only by this worker, so it is not re-read
      // here: an echo of an older write could bring back a used-up grant.
      if (area === "local" && changes[RULES_KEY]) rules = sanitizeRules(changes[RULES_KEY].newValue);
    },

    // --- session grants ---------------------------------------------------
    /**
     * A grant from "Allow once". fp null: any non-sensitive action on host
     * for this session. fp set: one run of the call with that fingerprint.
     */
    addGrant({ session, host, fp = null, ms = GRANT_MS }) {
      return afterLoad(() => {
        prune();
        state.grants.push({ session, host: normalizeHost(host) || String(host), fp, until: now() + ms });
        return saveState();
      });
    },
    /** True when a host-wide (non-sensitive) grant covers this session and host. */
    hasHostGrant(session, host) {
      const t = now();
      const h = normalizeHost(host) || String(host);
      return state.grants.some((g) => g.session === session && g.host === h && g.fp === null && g.until > t);
    },
    /** Use up a single-run grant. Returns true when one matched. */
    consumeGrant(session, host, fp) {
      const t = now();
      const h = normalizeHost(host) || String(host);
      const i = state.grants.findIndex((g) => g.session === session && g.host === h && g.fp === fp && fp !== null && g.until > t);
      if (i === -1) return false;
      state.grants.splice(i, 1);
      saveState();
      return true;
    },
    addDecline(session, host, ms = DECLINE_MS) {
      return afterLoad(() => {
        prune();
        state.declines.push({ session, host: String(host), until: now() + ms });
        return saveState();
      });
    },
    isDeclined(session, host) {
      const t = now();
      return state.declines.some((d) => d.session === session && d.host === String(host) && d.until > t);
    },

    // --- approved plans ---------------------------------------------------
    approvePlan(session, domains) {
      return afterLoad(() => {
        const set = new Set(state.plans[session] || []);
        for (const d of domains) set.add(d);
        state.plans[session] = Array.from(set);
        return saveState();
      });
    },
    planDomains(session) {
      return (state.plans[session] || []).slice();
    },
    planCovers(session, host) {
      return (state.plans[session] || []).some((d) => hostCovers(d, host));
    },
    dropSession(session) {
      return afterLoad(() => {
        delete state.plans[session];
        state.grants = state.grants.filter((g) => g.session !== session);
        state.declines = state.declines.filter((d) => d.session !== session);
        return saveState();
      });
    }
  };
}

/**
 * A host name from what a person typed in the settings page: a bare host,
 * or a URL to take the host from. Returns null when nothing usable is left.
 */
export function parseSiteInput(input) {
  let s = typeof input === "string" ? input.trim().toLowerCase() : "";
  if (!s || /\s/.test(s)) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(s)) s = "https://" + s.replace(/^\*\./, "");
  // The URL parser gives the host the way the gate will see it: lower case,
  // no port, and an international name in its xn-- form.
  try {
    s = new URL(s).hostname;
  } catch {
    return null;
  }
  s = s.replace(/^\*\./, "").replace(/\.$/, "");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(s) && !/^\[[0-9a-f:.]+\]$/.test(s)) return null;
  return s;
}
