// Familiar fork, permissions: pending prompts, the prompt window, and how an
// answer gets back to the call that is waiting for it.
//
// The rule this file exists for: a call never hangs on a prompt nobody sees.
// Every prompt is shown in one small popup window (plus a notification when
// the API exists), every wait is bounded, and an answer that arrives after
// the caller gave up is still applied (as a grant the retry finds).
//
// Pending prompts live in chrome.storage.session so the prompt page renders
// from storage and a worker restart does not lose them.

import { GRANT_MS } from "./store.js";
import { oneLine } from "./engine.js";

export const PENDING_KEY = "familiar_perm_pending_v1";
export const PROMPT_PAGE = "permissions/prompt.html";
export const PROMPT_MAX_AGE_MS = 10 * 60 * 1000;
export const NOTIFICATION_PREFIX = "familiar-perm-";

/** Decisions a prompt can offer. */
export const DECISIONS = ["once", "always", "decline", "approve"];

function newId() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") return globalThis.crypto.randomUUID();
  } catch {}
  // Never reached in Chrome 116+, which the manifest requires.
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * createPrompts({ chrome, now, onDecided, log })
 *   onDecided(prompt, decision): applies the effect of an answer (grants,
 *   rules, history). Called once per answered prompt, before any waiting
 *   call is released, so the waiting call sees the effect.
 */
export function createPrompts({ chrome: chromeApi, now = () => Date.now(), onDecided = async () => {}, log = () => {} }) {
  let list = [];
  let windowId = null;
  let windowBusy = null; // promise while a window is being created
  const waiters = new Map(); // prompt id -> Set<resolve>
  // Answers of the last minute, by prompt id. A call can join a prompt (open)
  // and reach wait() a moment after the user answered it; it must get that
  // answer, not a false "still waiting".
  const answered = new Map(); // prompt id -> { decision, at }
  const applying = new Map(); // prompt id -> promise of the decision, while its effect is being stored
  let writing = Promise.resolve();

  const ready = (async () => {
    try {
      const got = await chromeApi.storage.session.get(PENDING_KEY);
      const v = got[PENDING_KEY];
      if (v && Array.isArray(v.prompts)) list = v.prompts.filter((p) => p && typeof p.id === "string");
      if (v && typeof v.windowId === "number") windowId = v.windowId;
    } catch {}
  })();

  function persist() {
    const snapshot = { version: 1, prompts: JSON.parse(JSON.stringify(list)), windowId };
    writing = writing.then(() => chromeApi.storage.session.set({ [PENDING_KEY]: snapshot })).catch(() => {});
    return writing;
  }

  function prune() {
    const t = now();
    const before = list.length;
    const expired = list.filter((p) => t - p.createdAt > PROMPT_MAX_AGE_MS);
    if (!expired.length) return false;
    list = list.filter((p) => t - p.createdAt <= PROMPT_MAX_AGE_MS);
    for (const p of expired) {
      clearNotification(p.id);
      release(p.id, null);
    }
    return list.length !== before;
  }

  function release(id, decision) {
    const set = waiters.get(id);
    if (!set) return;
    waiters.delete(id);
    for (const resolve of set) resolve(decision);
  }

  async function windowAlive() {
    if (windowId === null) return false;
    try {
      await chromeApi.windows.get(windowId);
      return true;
    } catch {
      windowId = null;
      return false;
    }
  }

  /** Show the prompt window: reuse it while it is open, create it otherwise. */
  async function showWindow(focus) {
    if (windowBusy) return windowBusy;
    windowBusy = (async () => {
      try {
        // A click on the notification can be what woke the worker: the id of
        // the window that is already open has to be read back first, or a
        // second window would be opened next to it.
        await ready;
        if (!list.length) return;
        if (await windowAlive()) {
          if (focus) await chromeApi.windows.update(windowId, { focused: true }).catch(() => {});
          return;
        }
        const w = await chromeApi.windows.create({
          type: "popup",
          url: chromeApi.runtime.getURL(PROMPT_PAGE),
          width: 440,
          height: 420,
          focused: true
        });
        windowId = w && typeof w.id === "number" ? w.id : null;
        await persist();
      } catch (e) {
        log("prompt window failed: " + (e && e.message));
      } finally {
        windowBusy = null;
      }
    })();
    return windowBusy;
  }

  async function closeWindowIfEmpty() {
    if (list.length || windowId === null) return;
    const id = windowId;
    windowId = null;
    await persist();
    try {
      await chromeApi.windows.remove(id);
    } catch {}
  }

  function notify(p) {
    const n = chromeApi.notifications;
    if (!n || typeof n.create !== "function") return;
    try {
      const r = n.create(NOTIFICATION_PREFIX + p.id, {
        type: "basic",
        iconUrl: chromeApi.runtime.getURL("icons/icon128.png"),
        title: "Familiar needs your permission",
        message: oneLine(p.headline, 200),
        priority: 2
      });
      if (r && typeof r.catch === "function") r.catch(() => {});
    } catch {}
  }

  function clearNotification(id) {
    const n = chromeApi.notifications;
    if (!n || typeof n.clear !== "function") return;
    try {
      const r = n.clear(NOTIFICATION_PREFIX + id);
      if (r && typeof r.catch === "function") r.catch(() => {});
    } catch {}
  }

  return {
    ready,
    /** Pending prompts (copies). */
    list() {
      prune();
      return list.map((p) => ({ ...p }));
    },
    count() {
      return list.length;
    },
    get windowId() {
      return windowId;
    },
    find(key) {
      prune();
      return list.find((p) => p.key === key) || null;
    },
    get(id) {
      return list.find((p) => p.id === id) || null;
    },

    /**
     * Create the prompt for key, or reuse the pending one: concurrent and
     * repeated calls for the same thing share one prompt. Returns
     * { prompt, created }.
     */
    async open(spec) {
      await ready;
      if (prune()) await persist();
      const existing = list.find((p) => p.key === spec.key);
      if (existing) {
        // A window that is still open is left alone (no focus grab on every
        // retry). One that was closed by hand without an answer is opened
        // again: the prompt is still waiting, and it must be seen.
        await showWindow(false);
        return { prompt: { ...existing }, created: false };
      }
      const offers = (spec.offers || ["once", "decline"]).filter((d) => DECISIONS.includes(d));
      const p = { ...spec, offers, id: newId(), createdAt: now() };
      list.push(p);
      await persist();
      notify(p);
      await showWindow(true);
      return { prompt: { ...p }, created: true };
    },

    /** Wait up to ms for an answer. Resolves to the decision, or null. */
    wait(id, ms) {
      if (!list.some((p) => p.id === id)) {
        if (applying.has(id)) return applying.get(id);
        const a = answered.get(id);
        return Promise.resolve(a && now() - a.at < 60000 ? a.decision : null);
      }
      return new Promise((resolve) => {
        let set = waiters.get(id);
        if (!set) waiters.set(id, (set = new Set()));
        let timer = null;
        const done = (d) => {
          if (timer) clearTimeout(timer);
          set.delete(done);
          resolve(d);
        };
        set.add(done);
        timer = setTimeout(() => {
          set.delete(done);
          resolve(null);
        }, Math.max(0, ms));
      });
    },

    /**
     * Apply an answer. Refused when the id is unknown or the decision is one
     * the prompt did not offer (a sensitive action never accepts "always").
     */
    async decide(id, decision) {
      await ready;
      if (prune()) {
        await persist();
        await closeWindowIfEmpty();
      }
      const p = typeof id === "string" ? list.find((x) => x.id === id) : null;
      if (!p) return { ok: false, error: "unknown prompt" };
      if (typeof decision !== "string" || !p.offers.includes(decision)) return { ok: false, error: "decision not offered" };
      list = list.filter((x) => x.id !== id);
      let applied;
      applying.set(id, new Promise((resolve) => (applied = resolve)));
      await persist();
      clearNotification(id);
      try {
        await onDecided({ ...p }, decision);
      } catch (e) {
        log("applying a decision failed: " + (e && e.message));
      }
      for (const [k, v] of answered) if (now() - v.at >= 60000) answered.delete(k);
      answered.set(id, { decision, at: now() });
      applying.delete(id);
      applied(decision);
      release(id, decision);
      await closeWindowIfEmpty();
      return { ok: true };
    },

    /** Drop every prompt of a session that went away (no answer applied). */
    async dropSession(session) {
      await ready;
      const gone = list.filter((p) => p.session === session);
      if (!gone.length) return;
      list = list.filter((p) => p.session !== session);
      for (const p of gone) {
        clearNotification(p.id);
        release(p.id, null);
      }
      await persist();
      await closeWindowIfEmpty();
    },

    // chrome.* event handlers, registered by index.js at install time.
    onWindowRemoved(id) {
      if (id === windowId) {
        windowId = null;
        persist();
      }
    },
    onNotificationClicked(nid) {
      if (typeof nid !== "string" || !nid.startsWith(NOTIFICATION_PREFIX)) return;
      showWindow(true);
    }
  };
}

const BUTTON_LABELS = {
  once: "Allow once",
  always: "Always allow on this site",
  approve: "Approve plan",
  decline: "Decline"
};

/**
 * What the prompt page shows for one prompt, in order. Pure, so the order
 * rule is tested in node: the site first, then what the extension itself
 * knows (tool, action, target element), and only then the agent's own
 * description, under its own label, because the model wrote it and a page
 * can plant it. Every string here was already passed through oneLine() by
 * the worker; the page sets it with textContent.
 *
 * Returns { title, rows: [[label, text]], agentSays, why, plan, buttons: [{ decision, label, primary }] }.
 */
export function describePrompt(p) {
  const rows = [];
  let title = "";
  if (p.kind === "plan") {
    title = "Approve this plan?";
    rows.push(["Sites", (p.plan && p.plan.domains ? p.plan.domains.join(", ") : p.host) || ""]);
  } else if (p.kind === "settings") {
    title = "Change a protected setting?";
    const s = p.setting || {};
    rows.push(["Setting", s.key || ""]);
    rows.push(["Current value", s.current || ""]);
    rows.push(["New value", s.value || ""]);
    rows.push(["Applies to", s.scope || ""]);
  } else if (p.kind === "shortcut") {
    title = "Save this shortcut?";
    rows.push(["Shortcut", p.headline || ""]);
    if (p.detail) rows.push(["Contents", p.detail]);
  } else {
    title = p.headline ? `${p.headline}?` : "Allow this action?";
    rows.push(["Site", p.shownHost || p.host || ""]);
    rows.push(["Tool", p.tool || ""]);
    rows.push(["Action", p.action || ""]);
    if (p.element) rows.push(["Target", p.element]);
    if (p.detail) rows.push(["Details", p.detail]);
    if (p.moved) rows.push(["Site change", `This tab was on ${p.moved.from} at the last action and is now on ${p.moved.to}.`]);
  }
  rows.push(["Session", p.sessionName || p.session || ""]);
  let why = p.why || "";
  if (p.offers && !p.offers.includes("always") && p.kind === "action") {
    why = `${why ? why + ". " : ""}Always allow is not offered for this, so it can only be allowed once.`;
  }
  if (p.kind === "settings" || p.kind === "shortcut") {
    why = `${why ? why + " " : ""}It can only be allowed once.`;
  }
  if (p.hint) why = why ? `${why} ${p.hint}` : p.hint;
  // What each answer really covers. For an ordinary action "Allow" lets this
  // session act on the site for GRANT_MS (5 minutes), not just once; only a
  // sensitive or ask-every-time action is allowed a single time.
  const minutes = Math.round(GRANT_MS / 60000);
  const siteWide = p.kind === "action" && !p.single;
  const labelFor = (d) => (d === "once" && siteWide ? `Allow on this site for ${minutes} min` : BUTTON_LABELS[d] || d);
  const buttons = (p.offers || []).map((d) => ({ decision: d, label: labelFor(d), primary: d !== "decline" }));
  if (siteWide && (p.offers || []).includes("once")) {
    const scope =
      `"Allow on this site for ${minutes} min": this session may act on ${p.shownHost || p.host || "this site"} for the next ${minutes} minutes, and nowhere else.` +
      ((p.offers || []).includes("always") ? ' "Always allow on this site": every session, until you remove it under Sites.' : "");
    why = why ? `${why} ${scope}` : scope;
  }
  return {
    title,
    rows,
    agentSays: p.kind === "plan" ? "" : p.summary || "",
    why,
    plan: p.kind === "plan" && p.plan ? p.plan.approach || [] : null,
    buttons
  };
}
