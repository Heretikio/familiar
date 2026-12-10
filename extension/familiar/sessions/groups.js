// Sessions and their tab groups.
//
// With a single shared tab group titled "MCP", every MCP client on the
// machine would drive the same tabs, and groups would pile up because nothing
// tidies them. This file gives each session its own group, keeps
// a session from acting on another live session's tabs, and tidies a group
// when its session ends.
//
// A session is meta.session (one per MCP server process, the side panel, a
// scheduled run). Records live in chrome.storage.session so they survive the
// service worker being evicted, and are checked against live groups on load.
//
// "Live" matters for isolation: only a live session owns its group. A session
// stops being live the moment its last client disconnects (the grace period
// that follows only delays the tidying). Its group is then "unowned", like an
// MCP group from shared mode or an older build, and the next session without a group of its
// own claims it. That is how a restarted client (pi starts each run with a new
// session id, a second or two after the old one went away) finds its tabs
// again, while two sessions running at the same time stay apart. If the old
// session comes back first, it simply carries on with its group.
//
// A reload of the extension empties chrome.storage.session. A copy of each
// session's groups and tabs is also kept in storage.local, and a worker that
// starts with no records puts them back: the record gets its group again
// (or, when the browser dropped the group, its tabs are grouped anew), and
// the next tool result of that session says which tabs could not be put back.
//
// Everything that touches the browser takes `chrome` and the timers from the
// caller, so tests can drive it with the chrome mock and a fake clock.

import { openAgentTab, windowMode } from "../agent-window.js";
import { closeTabs } from "../close-tabs.js";
import { oneLine } from "./url.js";

export const SHARED = "__shared__";
export const STORAGE_KEY = "familiar_sessions_v1";
// storage.session is emptied when the extension reloads (files changed on
// disk, an update). This copy in storage.local says which tabs each session
// had, so a reload can put them back (see restoreAfterReload).
export const SNAPSHOT_KEY = "familiar_sessions_snapshot_v1";
const SNAPSHOT_MAX_AGE_MS = 24 * 3600 * 1000;
const SNAPSHOT_REFRESH_MS = 3600 * 1000;
export const SWEEP_ALARM = "familiar-sessions-sweep";
// Checks for ended groups whose ended_group_ttl_min has run out.
export const EXPIRE_ALARM = "familiar-ended-groups";
const ENDED_SUFFIX = " (ended)";
const IDLE_DELAY_MS = 3000;
const JOIN_SLACK_S = 15;
const MAX_RECORDS = 100;

/**
 * A title Familiar gives its groups: "Familiar", "Familiar 2",
 * "Familiar: name", each optionally followed by " (ended)". Groups left by a
 * build from before the rename are titled the same way with "MCP" and are
 * recognised too. Nothing looser: a tab group the person named "Familiar
 * notes" or "MCP servers" is theirs, and a prefix match would let any session
 * claim it and drive its tabs.
 */
export const GROUP_WORD = "Familiar";
export function isMcpTitle(title) {
  return typeof title === "string" && /^(?:Familiar|MCP)(?: \d+)?(?:: .*)?(?: \(ended\))?$/s.test(title);
}

/**
 * A title this extension (under its current or an earlier name) may have
 * left on a group: our own titles, optionally with the BYPASS prefix of a
 * dangerous-bypass session. Used only to find leftover groups to tidy.
 */
export function isLeftoverTitle(title) {
  return typeof title === "string" && isMcpTitle(title.replace(/^BYPASS /, ""));
}

const BLANK_URLS = /^(?:about:blank|chrome:\/\/newtab\/?|chrome:\/\/new-tab-page\/?|edge:\/\/newtab\/?|brave:\/\/newtab\/?|vivaldi:\/\/newtab\/?)$/i;

/** Is this URL on the machine itself (127.0.0.0/8, localhost, ::1), any port? */
export function isLoopbackUrl(url) {
  let host;
  try {
    host = new URL(String(url)).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === "localhost" || host.endsWith(".localhost") || /^127(?:\.\d{1,3}){3}$/.test(host) || host === "[::1]" || host === "::1";
}

/**
 * What tidying does with one tab of a leftover group: "close" a blank page or
 * one on this machine (what test runs and agents leave behind), "ungroup"
 * anything else, so a page of the person's own is kept.
 */
export function leftoverTabAction(tab) {
  const url = String((tab && (tab.url || tab.pendingUrl)) || "");
  if (!url || BLANK_URLS.test(url) || isLoopbackUrl(url)) return "close";
  return "ungroup";
}

/** Group title for a session, given the titles of the other managed groups. */
export function titleFor(name, otherTitles = []) {
  if (name) return `${GROUP_WORD}: ${oneLine(name, 40)}`;
  const used = new Set(otherTitles.map((t) => String(t).replace(ENDED_SUFFIX, "")));
  if (otherTitles.length === 0) return GROUP_WORD;
  for (let n = 2; ; n++) if (!used.has(`${GROUP_WORD} ${n}`)) return `${GROUP_WORD} ${n}`;
}

function blankRecord(key, name, source, now) {
  return {
    session: key,
    name: name || null,
    source: source || "mcp",
    groupId: null,
    windowId: null,
    extraGroups: [], // further groups this session claimed (a tab named in another unowned group)
    createdAt: now,
    lastActiveAt: now,
    ended: false,
    endedAt: null,
    pendingEndAt: null, // cleanup due at this time (grace period running)
    awaitJoinUntil: null, // MCP session restored after a host restart, not yet rejoined
    adoptedTabs: [],
    restoreNote: null // after an extension reload: what could not be put back, for the next result
  };
}

/**
 * deps: {
 *   chrome,
 *   config: () => settings object (familiar.config()),
 *   core: () => familiar.core (may be null),
 *   now, setTimeout, clearTimeout,
 *   onEnded: (session key, source) => void, optional; called once per end
 * }
 */
export function createGroupManager(deps) {
  const chrome = deps.chrome;
  const now = deps.now || (() => Date.now());
  const setT = deps.setTimeout || ((fn, ms) => {
    const t = setTimeout(fn, ms);
    if (t && typeof t.unref === "function") t.unref();
    return t;
  });
  const clearT = deps.clearTimeout || ((t) => clearTimeout(t));
  const cfg = () => {
    try {
      return deps.config() || {};
    } catch {
      return {};
    }
  };
  const core = () => {
    try {
      return deps.core ? deps.core() : null;
    } catch {
      return null;
    }
  };

  const records = new Map(); // session key -> record
  const mcpClients = new Map(); // session key -> Set(clientId), since the last native:connect
  const activity = new Map(); // session key -> { calls, busy, idleTimer }
  const timers = new Map(); // session key -> timer for pendingEndAt / awaitJoinUntil
  const knownNames = new Map(); // session key -> name, from client_joined before any call
  const knownSources = new Map(); // session key -> kind, from session:joined before any call

  // One lock for every change to records and groups, so two calls racing to
  // create a session's first group make one group, and lifecycle events are
  // applied in the order they arrived.
  let lock = Promise.resolve();
  function locked(fn) {
    const run = lock.then(fn, fn);
    lock = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  const isShared = () => cfg().session_isolation === "shared";

  // Kinds of session with a lifecycle of their own (the side panel, a
  // schedule or a shortcut run): shared mode joins MCP clients into one
  // group, never these, so it can neither take their group nor their tabs.
  const OWN_KINDS = new Set(["panel", "schedule", "shortcut"]);
  function ownKindCall(meta) {
    const s = meta && meta.session;
    if (!s || s === SHARED || mcpClients.has(s)) return false;
    return OWN_KINDS.has(knownSources.get(s) || (meta && meta.source));
  }
  const ownKindRecord = (r) => r.session !== SHARED && OWN_KINDS.has(r.source);

  /**
   * The record key for a call: one shared key without a session, and in
   * shared mode for every MCP client; a session of its own kind keeps its key.
   */
  function keyFor(meta) {
    if (isShared() && !ownKindCall(meta)) return SHARED;
    return (meta && meta.session) || SHARED;
  }

  // ---- storage ------------------------------------------------------------

  let saveChain = Promise.resolve();
  function save() {
    prune();
    const data = { version: 1, records: Array.from(records.values()) };
    saveChain = saveChain
      .then(() => chrome.storage.session.set({ [STORAGE_KEY]: data }))
      .catch(() => {})
      .then(writeSnapshot)
      .catch(() => {});
    return saveChain;
  }

  // Set when the browser itself started (runtime.onStartup): tab ids from
  // before are meaningless then, so nothing is restored.
  let browserStarted = false;

  /** Which tabs each session holds now, in storage.local (survives a reload of the extension). */
  async function writeSnapshot() {
    const out = [];
    for (const r of records.values()) {
      if (r.ended || !(r.session === SHARED || r.source === "mcp")) continue;
      const groups = [];
      for (const gid of ownedGroups(r)) {
        const g = await groupExists(gid);
        if (!g) continue;
        const tabs = (await groupTabs(gid)).map((t) => ({ id: t.id, url: String(t.url || t.pendingUrl || ""), windowId: t.windowId }));
        if (tabs.length) groups.push({ id: gid, title: g.title || "", windowId: g.windowId, tabs });
      }
      if (!groups.length) continue;
      out.push({ session: r.session, name: r.name, source: r.source, bypass: !!r.bypass, adoptedTabs: r.adoptedTabs.slice(), createdAt: r.createdAt, groups });
    }
    // Unchanged: written again only now and then, so its age (a restore
    // ignores a copy older than a day) stays that of a live session.
    const key = JSON.stringify(out);
    if (key === lastSnapshot && now() - lastSnapshotAt < SNAPSHOT_REFRESH_MS) return;
    lastSnapshot = key;
    lastSnapshotAt = now();
    await chrome.storage.local.set({ [SNAPSHOT_KEY]: { version: 1, at: lastSnapshotAt, records: out } });
  }
  let lastSnapshot = null;
  let lastSnapshotAt = 0;

  /** Refresh the snapshot without saving the records (a call may have moved a tab to another page). */
  function refreshSnapshot() {
    saveChain = saveChain.then(writeSnapshot).catch(() => {});
    return saveChain;
  }

  /** A tab's address without its fragment, for comparing. */
  const sameUrl = (a, b) => String(a || "").split("#")[0] === String(b || "").split("#")[0];

  /**
   * The worker started with no session records although the snapshot in
   * storage.local has some: the extension was reloaded (storage.session is
   * emptied then; a browser restart is told apart by runtime.onStartup and by
   * the tabs themselves). Put each session's tabs back:
   *   - its group still exists with one of our titles: the record gets it back;
   *   - the group is gone: its tabs that still exist, are in no group, and show
   *     the same page in the same window are grouped again;
   *   - anything else is dropped, and the record keeps a note for its next
   *     result naming those tabs.
   * MCP records wait for their client to join again like after a host restart.
   */
  async function restoreAfterReload(snap) {
    if (!snap || !Array.isArray(snap.records) || !Number.isFinite(snap.at)) return;
    if (now() - snap.at > SNAPSHOT_MAX_AGE_MS) return;
    for (const saved of snap.records) {
      if (browserStarted) return;
      if (!saved || typeof saved.session !== "string" || records.has(saved.session) || !Array.isArray(saved.groups)) continue;
      const source = saved.session === SHARED ? "shared" : "mcp";
      const r = blankRecord(saved.session, saved.session === SHARED ? null : saved.name || null, source, saved.createdAt || now());
      r.bypass = saved.bypass === true;
      r.lastActiveAt = now();
      const kept = [];
      const dropped = [];
      let rebuilt = false;
      for (const sg of saved.groups) {
        const tabs = Array.isArray(sg.tabs) ? sg.tabs : [];
        const g = await groupExists(sg.id);
        if (g && (isMcpTitle(String(g.title || "").replace(/^BYPASS /, "")) || g.title === sg.title)) {
          // The group survived: take it back, and say which of its tabs left.
          const inGroup = new Set((await groupTabs(sg.id)).map((t) => t.id));
          if (r.groupId === null) {
            r.groupId = sg.id;
            r.windowId = g.windowId ?? null;
          } else if (!r.extraGroups.includes(sg.id)) r.extraGroups.push(sg.id);
          for (const t of tabs) {
            if (inGroup.has(t.id)) kept.push(t.id);
            else dropped.push({ ...t, why: (await getTab(t.id)) ? "it is no longer in the group" : "it was closed" });
          }
          continue;
        }
        // The group is gone. Group again the tabs that are clearly the same.
        const byWindow = new Map();
        for (const t of tabs) {
          const live = await getTab(t.id);
          if (!live) dropped.push({ ...t, why: "it was closed" });
          else if (live.groupId !== undefined && live.groupId !== -1) dropped.push({ ...t, why: "it is in another group now" });
          else if (!sameUrl(live.url || live.pendingUrl, t.url) || (t.windowId !== undefined && live.windowId !== t.windowId)) {
            dropped.push({ ...t, why: "it shows another page now, so it was left alone" });
          } else {
            if (!byWindow.has(live.windowId)) byWindow.set(live.windowId, []);
            byWindow.get(live.windowId).push(t.id);
          }
        }
        for (const [windowId, ids] of byWindow) {
          let gid;
          try {
            gid = await chrome.tabs.group({ tabIds: ids, createProperties: { windowId } });
          } catch {
            for (const id of ids) dropped.push({ ...tabs.find((t) => t.id === id), why: "the browser refused to group it again" });
            continue;
          }
          rebuilt = true;
          if (r.groupId === null) {
            r.groupId = gid;
            r.windowId = windowId;
          } else r.extraGroups.push(gid);
          try {
            await chrome.tabGroups.update(gid, { title: await titleForRecord(r, gid), color: r.bypass ? "red" : "blue" });
          } catch {}
          kept.push(...ids);
        }
      }
      r.adoptedTabs = (Array.isArray(saved.adoptedTabs) ? saved.adoptedTabs : []).filter((id) => kept.includes(id));
      if (dropped.length) {
        const lines = dropped.map((t) => `  - tab ${t.id} (${oneLine(t.url || "", 200)}): ${t.why}`);
        r.restoreNote =
          `Note: Familiar was reloaded, and ${dropped.length === 1 ? "this tab" : `these ${dropped.length} tabs`} of your group could not be put back:\n${lines.join("\n")}` +
          (kept.length ? `\nTabs ${kept.join(", ")} are in your group again.` : "\nNo tab of your group was left; a new one opens when you need one.") +
          " Use tabs_context_mcp to see your tabs.";
      } else if (rebuilt) {
        r.restoreNote = `Note: Familiar was reloaded and the browser had dropped your tab group; tabs ${kept.join(", ")} were grouped again with the same ids.`;
      }
      if (r.groupId === null && !r.restoreNote) continue;
      if (source === "mcp") r.awaitJoinUntil = now() + graceMs() + JOIN_SLACK_S * 1000;
      records.set(r.session, r);
    }
  }

  /** The note a restore left for this session's next result, once. */
  function takeRestoreNote(r) {
    if (!r || !r.restoreNote) return null;
    const note = r.restoreNote;
    r.restoreNote = null;
    save();
    return note;
  }

  /** runtime.onStartup: the browser started, the snapshot's tab ids belong to the last run. */
  function onBrowserStartup() {
    browserStarted = true;
    lastSnapshot = null;
    try {
      Promise.resolve(chrome.storage.local.remove(SNAPSHOT_KEY)).catch(() => {});
    } catch {}
  }

  function prune() {
    for (const [k, r] of records) {
      if (r.ended && r.groupId === null && r.extraGroups.length === 0) records.delete(k);
    }
    if (records.size > MAX_RECORDS) {
      const oldest = Array.from(records.values())
        .filter((r) => r.session !== SHARED)
        .sort((a, b) => a.lastActiveAt - b.lastActiveAt);
      while (records.size > MAX_RECORDS && oldest.length) records.delete(oldest.shift().session);
    }
  }

  async function groupExists(groupId) {
    if (groupId === null || groupId === undefined || groupId === -1) return null;
    try {
      return await chrome.tabGroups.get(groupId);
    } catch {
      return null;
    }
  }

  async function load() {
    let data = null;
    try {
      const got = await chrome.storage.session.get(STORAGE_KEY);
      data = got && got[STORAGE_KEY];
    } catch {}
    const list = data && Array.isArray(data.records) ? data.records : [];
    if (!data) {
      // Nothing in storage.session at all: a fresh worker after a reload of
      // the extension (or a browser start, which onStartup tells apart).
      try {
        const got = await chrome.storage.local.get(SNAPSHOT_KEY);
        await restoreAfterReload(got && got[SNAPSHOT_KEY]);
      } catch {}
    }
    for (const raw of list) {
      if (!raw || typeof raw.session !== "string") continue;
      const r = { ...blankRecord(raw.session, raw.name, raw.source, raw.createdAt || now()), ...raw };
      r.extraGroups = Array.isArray(r.extraGroups) ? r.extraGroups : [];
      r.adoptedTabs = Array.isArray(r.adoptedTabs) ? r.adoptedTabs : [];
      // Checked against the live browser: a group closed while the worker was
      // asleep is gone from the record.
      if (!(await groupExists(r.groupId))) r.groupId = null;
      const extra = [];
      for (const g of r.extraGroups) if (await groupExists(g)) extra.push(g);
      r.extraGroups = extra;
      if (r.groupId === null && r.extraGroups.length) r.groupId = r.extraGroups.shift();
      records.set(r.session, r);
      // The "working" colour is put back by a timer that died with the old
      // worker: a group left yellow would look busy for ever.
      if (!r.ended) {
        for (const g of ownedGroups(r)) {
          const info = await groupExists(g);
          if (info && info.color === "yellow") {
            try {
              await chrome.tabGroups.update(g, { color: "blue" });
            } catch {}
          }
        }
      }
    }
    for (const r of records.values()) armTimer(r);
    await save();
  }

  // A failed load must not take every tool down with it: the gate awaits this.
  const ready = load().catch(() => {});

  // ---- lookups ------------------------------------------------------------

  function ownedGroups(r) {
    const out = [];
    if (r.groupId !== null) out.push(r.groupId);
    for (const g of r.extraGroups) if (!out.includes(g)) out.push(g);
    return out;
  }

  /**
   * Does this session still own its groups?
   * - ended: no.
   * - its last client has disconnected and the grace period is running: no.
   *   The grace period delays the tidying, not the hand-over, so a client that
   *   restarts under a new session id finds its tabs at once. A rejoin or a
   *   call from the old session clears pendingEndAt and it is live again, with
   *   whatever groups nobody claimed in between.
   * - shared mode: every MCP call uses the shared record, so only that one
   *   owns anything of theirs; groups MCP sessions made in per_session mode
   *   are free for it to claim. A live session of its own kind (the side
   *   panel, a schedule, a shortcut run) keeps its groups in either mode.
   * - the shared record in per_session mode (calls without a session id, and
   *   whatever shared mode left behind): only while it is in use, so a switch
   *   back to per_session does not lock every session out of the old group.
   */
  function isLive(r) {
    if (r.ended) return false;
    if (isShared()) return r.session === SHARED || (ownKindRecord(r) && !r.pendingEndAt);
    if (r.session === SHARED) {
      const a = activity.get(SHARED);
      if (a && a.calls > 0) return true;
      return now() - (r.lastActiveAt || 0) < graceMs() + JOIN_SLACK_S * 1000;
    }
    return !r.pendingEndAt;
  }

  /** The LIVE record that owns a group, or null. */
  function liveOwnerOf(groupId) {
    for (const r of records.values()) if (isLive(r) && ownedGroups(r).includes(groupId)) return r;
    return null;
  }

  /** Is this group one Familiar manages (owned by a live session, or MCP-titled)? */
  async function isManagedGroup(groupId) {
    if (groupId === null || groupId === undefined || groupId === -1) return false;
    if (liveOwnerOf(groupId)) return true;
    const g = await groupExists(groupId);
    return !!g && isMcpTitle(g.title);
  }

  async function getTab(tabId) {
    try {
      return await chrome.tabs.get(tabId);
    } catch {
      return null;
    }
  }

  /**
   * A tab id as the gate reads it: a whole number, or a string that is one.
   * Null for everything else. Number() alone would turn [12] and true into
   * 12 and 1, and the built-in handlers ask isInGroup with the raw argument.
   */
  function asTabId(v) {
    let id = v;
    if (typeof id === "string" && id.trim() !== "") id = Number(id);
    return typeof id === "number" && Number.isInteger(id) ? id : null;
  }

  /** The isInGroup override: the tab is in ANY managed group. */
  async function isInManagedGroup(tabId) {
    await ready;
    const id = asTabId(tabId);
    if (id === null) return false;
    if (bypassTabs.has(id)) return true;
    const tab = await getTab(id);
    if (!tab || tab.groupId === undefined || tab.groupId === -1) return false;
    return isManagedGroup(tab.groupId);
  }

  /**
   * Who a tab belongs to: { tab, managed, owner (live record or null) }.
   * owner null with managed true means an unowned MCP group.
   */
  async function tabInfo(tabId) {
    await ready;
    const id = asTabId(tabId);
    const tab = id === null ? null : await getTab(id);
    if (!tab || tab.groupId === undefined || tab.groupId === -1) return { tab, managed: false, owner: null };
    const managed = await isManagedGroup(tab.groupId);
    return { tab, managed, owner: managed ? liveOwnerOf(tab.groupId) : null };
  }

  async function otherTitles(excludeGroupId) {
    let groups = [];
    try {
      groups = await chrome.tabGroups.query({});
    } catch {}
    const out = [];
    for (const g of groups) {
      if (g.id === excludeGroupId) continue;
      if (isMcpTitle(g.title) || liveOwnerOf(g.id)) out.push(g.title || "");
    }
    return out;
  }

  function nameFor(r) {
    if (r.session === SHARED) return null;
    return r.name;
  }

  async function titleForRecord(r, groupId) {
    const title = titleFor(nameFor(r), await otherTitles(groupId));
    // Dangerous bypass mode shows on the group itself. Such a title is not an
    // MCP title, so once the session ends no other session claims the group.
    return r.bypass ? `BYPASS ${title}` : title;
  }

  // Tabs a call in dangerous bypass mode is acting on right now (tab id ->
  // number of such calls). The built-in handlers and module tools ask
  // isInGroup; while a bypass call runs, its tab counts as in a group. The
  // sessions gate never reads this set, so other sessions stay scoped.
  const bypassTabs = new Map();
  function allowBypassTab(id) {
    bypassTabs.set(id, (bypassTabs.get(id) || 0) + 1);
  }
  function releaseBypassTab(id) {
    const n = (bypassTabs.get(id) || 0) - 1;
    if (n > 0) bypassTabs.set(id, n);
    else bypassTabs.delete(id);
  }

  /** Mark a session as in bypass mode and put BYPASS on its groups' titles. */
  async function markBypass(r) {
    if (r.bypass) return;
    r.bypass = true;
    for (const g of ownedGroups(r)) {
      try {
        await chrome.tabGroups.update(g, { title: await titleForRecord(r, g), color: "red" });
      } catch {}
    }
    await save();
  }

  /** Get or create the record for a call. Does not create a group. */
  function recordFor(meta) {
    const key = keyFor(meta);
    let r = records.get(key);
    if (!r) {
      const src = meta && meta.source;
      // What ends this session: an MCP client leaving (client_gone), or the
      // module that runs it saying so (session:gone). A session an MCP client
      // announced is "mcp" whatever a single call says (a batch or shortcut
      // step runs on behalf of its caller); anything else is "mcp" unless it
      // was announced, or calls, as a kind with its own lifecycle. Only "mcp"
      // records are expected to rejoin after the native host restarts.
      const own = src === "panel" || src === "schedule" || src === "shortcut" ? src : null;
      const source = key === SHARED ? "shared" : mcpClients.has(key) ? "mcp" : knownSources.get(key) || own || "mcp";
      const name = key === SHARED ? null : (meta && meta.sessionName) || knownNames.get(key) || null;
      r = blankRecord(key, name, source, now());
      records.set(key, r);
      save();
    } else if (meta && meta.sessionName && !r.name && key !== SHARED) {
      r.name = meta.sessionName;
    }
    return r;
  }

  async function groupTabs(groupId) {
    try {
      const tabs = await chrome.tabs.query({ groupId });
      return tabs.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    } catch {
      return [];
    }
  }

  /** Every tab of a session, its main group first. Drops groups that are gone. */
  async function sessionTabs(r) {
    const out = [];
    let changed = false;
    for (const g of ownedGroups(r)) {
      // Chrome removes a group when its last tab closes; treat an empty one as gone.
      const tabs = (await groupExists(g)) ? await groupTabs(g) : [];
      if (tabs.length === 0) {
        dropGroup(r, g);
        changed = true;
        continue;
      }
      out.push(...tabs);
    }
    if (changed) save();
    return out;
  }

  function dropGroup(r, groupId) {
    if (r.groupId === groupId) {
      r.groupId = r.extraGroups.length ? r.extraGroups.shift() : null;
      r.windowId = null;
    }
    r.extraGroups = r.extraGroups.filter((g) => g !== groupId);
  }

  // ---- claiming and creating groups ---------------------------------------

  /** The most recently used MCP group that no live session owns. */
  async function findUnowned() {
    let groups = [];
    try {
      groups = await chrome.tabGroups.query({});
    } catch {}
    const lastUsed = (gid) => {
      let t = 0;
      for (const r of records.values()) if (ownedGroups(r).includes(gid)) t = Math.max(t, r.lastActiveAt || 0);
      return t;
    };
    const candidates = groups.filter((g) => isMcpTitle(g.title) && !liveOwnerOf(g.id));
    candidates.sort((a, b) => lastUsed(b.id) - lastUsed(a.id) || b.id - a.id);
    return candidates[0] || null;
  }

  async function claim(r, group) {
    const gid = group.id;
    let handedOver = [];
    for (const other of records.values()) {
      if (other === r || !ownedGroups(other).includes(gid)) continue;
      dropGroup(other, gid);
      handedOver = handedOver.concat(other.adoptedTabs);
    }
    // Tabs a person handed over stay marked as theirs whoever holds the group
    // now, so no later cleanup closes them.
    if (handedOver.length) {
      const inGroup = new Set((await groupTabs(gid)).map((t) => t.id));
      for (const other of records.values()) {
        if (other !== r) other.adoptedTabs = other.adoptedTabs.filter((id) => !inGroup.has(id));
      }
      for (const id of handedOver) if (inGroup.has(id) && !r.adoptedTabs.includes(id)) r.adoptedTabs.push(id);
    }
    if (r.groupId === null) {
      r.groupId = gid;
      r.windowId = group.windowId ?? null;
    } else if (r.groupId !== gid && !r.extraGroups.includes(gid)) {
      r.extraGroups.push(gid);
    }
    const title = await titleForRecord(r, gid);
    const props = {};
    if (group.title !== title) props.title = title;
    if (group.color !== "blue") props.color = "blue";
    if (group.collapsed) props.collapsed = false;
    if (Object.keys(props).length) {
      try {
        await chrome.tabGroups.update(gid, props);
      } catch {}
    }
    // The claim just painted this group blue. Only the main group carries the
    // "working" colour, so only then is the indicator state out of date.
    if (r.groupId === gid) setBusy(r, false);
    await save();
  }

  /** Settings as stored, without defaults filled in (to read session_window). */
  function storedSettings() {
    try {
      const c = core();
      if (c && typeof c.resolvedSettings === "function") return c.resolvedSettings() || {};
    } catch {}
    return cfg();
  }

  async function createGroup(r) {
    // The current window by default, or the one shared agent window
    // (session_window, see familiar/agent-window.js).
    const { tab, windowId } = await openAgentTab(chrome, windowMode(storedSettings()));
    const gid = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId } });
    const title = await titleForRecord(r, gid);
    try {
      await chrome.tabGroups.update(gid, { title, color: r.bypass ? "red" : "blue" });
    } catch {}
    r.groupId = gid;
    r.windowId = windowId;
    setBusy(r, false);
    await save();
    return { groupId: gid, tabId: tab.id };
  }

  /**
   * Make sure a session has a group: its own, else the most recently used
   * unowned MCP group, else (with create) a new one.
   * Returns { groupId, created, newTabId } (groupId null when there is none).
   */
  function ensureGroup(r, { create = false } = {}) {
    return locked(async () => {
      await ready;
      for (const g of ownedGroups(r)) {
        if (!(await groupExists(g)) || (await groupTabs(g)).length === 0) dropGroup(r, g);
      }
      if (r.groupId !== null) return { groupId: r.groupId, created: false, newTabId: null };
      // A session in dangerous bypass mode never takes over a group someone
      // else left: it would rename the person's tabs BYPASS. It makes its own.
      const unowned = r.bypass ? null : await findUnowned();
      if (unowned) {
        await claim(r, unowned);
        return { groupId: r.groupId, created: false, newTabId: null };
      }
      if (!create) {
        await save();
        return { groupId: null, created: false, newTabId: null };
      }
      const made = await createGroup(r);
      return { groupId: made.groupId, created: true, newTabId: made.tabId };
    });
  }

  /** A call named a tab in an unowned managed group: that group becomes the caller's. */
  function claimGroupOf(r, groupId) {
    return locked(async () => {
      if (liveOwnerOf(groupId)) return false;
      const g = await groupExists(groupId);
      if (!g) return false;
      await claim(r, g);
      return true;
    });
  }

  /**
   * Put an existing tab into the calling session's group (side panel: the
   * person hands over the tab they are looking at). The caller has already
   * checked protect_own_pages.
   */
  function adopt(r, tab) {
    return locked(async () => {
      await ready;
      for (const g of ownedGroups(r)) if (!(await groupExists(g))) dropGroup(r, g);
      // Taking a tab out of another session's group is allowed: only a person
      // can trigger this, from the side panel.
      for (const other of records.values()) {
        if (other !== r) other.adoptedTabs = other.adoptedTabs.filter((id) => id !== tab.id);
      }
      let gid = null;
      for (const g of ownedGroups(r)) {
        const info = await groupExists(g);
        if (info && info.windowId === tab.windowId) {
          gid = g;
          break;
        }
      }
      if (gid !== null) {
        if (tab.groupId !== gid) await chrome.tabs.group({ tabIds: [tab.id], groupId: gid });
      } else {
        gid = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
        try {
          await chrome.tabGroups.update(gid, { title: await titleForRecord(r, gid), color: "blue" });
        } catch {}
        if (r.groupId === null) {
          r.groupId = gid;
          r.windowId = tab.windowId;
        } else r.extraGroups.push(gid);
      }
      if (!r.adoptedTabs.includes(tab.id)) r.adoptedTabs.push(tab.id);
      r.ended = false;
      await save();
      return { groupId: gid };
    });
  }

  // ---- activity indicator -------------------------------------------------

  function act(r) {
    let a = activity.get(r.session);
    if (!a) {
      a = { calls: 0, busy: false, idleTimer: null };
      activity.set(r.session, a);
    }
    return a;
  }

  async function paint(r, color) {
    if (r.groupId === null) return;
    try {
      await chrome.tabGroups.update(r.groupId, { color });
    } catch {}
  }

  // Forget the indicator state without painting (a claim or cleanup just set
  // the colour itself).
  function setBusy(r, busy) {
    const a = act(r);
    if (a.idleTimer) {
      clearT(a.idleTimer);
      a.idleTimer = null;
    }
    a.busy = busy;
  }

  /** A call of this session starts. Touches the record (a call proves the session is alive). */
  function beginCall(r) {
    r.lastActiveAt = now();
    if (r.awaitJoinUntil || r.pendingEndAt) {
      r.awaitJoinUntil = null;
      r.pendingEndAt = null;
      disarmTimer(r);
      save();
    }
    const a = act(r);
    a.calls++;
    if (a.idleTimer) {
      clearT(a.idleTimer);
      a.idleTimer = null;
    }
    if (!a.busy && r.groupId !== null && !r.ended && cfg().session_activity_indicator !== false) {
      a.busy = true;
      paint(r, "yellow");
    }
  }

  function endCall(r) {
    const a = act(r);
    a.calls = Math.max(0, a.calls - 1);
    if (a.calls === 0) refreshSnapshot();
    if (a.calls === 0 && a.busy && !a.idleTimer) {
      a.idleTimer = setT(() => {
        a.idleTimer = null;
        if (a.calls === 0 && a.busy) {
          a.busy = false;
          if (!r.ended) paint(r, r.bypass ? "red" : "blue");
        }
      }, IDLE_DELAY_MS);
    }
  }

  // ---- lifecycle ----------------------------------------------------------

  function disarmTimer(r) {
    const t = timers.get(r.session);
    if (t) clearT(t);
    timers.delete(r.session);
  }

  function armTimer(r) {
    disarmTimer(r);
    const due = Math.min(r.pendingEndAt || Infinity, r.awaitJoinUntil || Infinity);
    if (!Number.isFinite(due)) return;
    const delay = Math.max(0, due - now());
    timers.set(
      r.session,
      setT(() => {
        timers.delete(r.session);
        sweep();
      }, delay)
    );
    // Timers die with an evicted worker; the alarm wakes it to finish the job.
    // There is one alarm for all sessions, so it is set to the earliest due
    // time of any of them (sweep re-arms the rest).
    try {
      if (chrome.alarms && delay > 0) {
        let first = due;
        for (const x of records.values()) {
          if (x.ended) continue;
          const d = Math.min(x.pendingEndAt || Infinity, x.awaitJoinUntil || Infinity);
          if (d > now() && d < first) first = d;
        }
        chrome.alarms.create(SWEEP_ALARM, { when: first + 500 });
      }
    } catch {}
  }

  /** End every session whose grace period or rejoin window has run out. */
  function sweep() {
    return locked(async () => {
      await ready;
      const t = now();
      for (const r of Array.from(records.values())) {
        if (r.ended) continue;
        if ((r.pendingEndAt && r.pendingEndAt <= t) || (r.awaitJoinUntil && r.awaitJoinUntil <= t)) {
          await endSession(r);
        } else armTimer(r);
      }
      await save();
    });
  }

  function graceMs() {
    const g = Number(cfg().session_cleanup_grace_s);
    return Number.isFinite(g) && g >= 0 ? g * 1000 : 30000;
  }

  function scheduleEnd(r) {
    if (r.session === SHARED || r.ended) return;
    r.pendingEndAt = now() + graceMs();
    armTimer(r);
    save();
  }

  async function ungroupAdopted(r) {
    const adopted = r.adoptedTabs.slice();
    r.adoptedTabs = [];
    if (!adopted.length) return;
    const live = [];
    for (const id of adopted) {
      const t = await getTab(id);
      if (t && t.groupId !== -1 && ownedGroups(r).includes(t.groupId)) live.push(id);
    }
    if (live.length) {
      try {
        await chrome.tabs.ungroup(live);
      } catch {}
    }
  }

  /** Apply session_tab_cleanup to an ended session's groups. Call inside the lock. */
  async function endSession(r) {
    r.ended = true;
    r.endedAt = now();
    r.pendingEndAt = null;
    r.awaitJoinUntil = null;
    disarmTimer(r);
    setBusy(r, false);
    // Integration: other packages (permissions) drop what they keep for the
    // session. Only here, after the grace period, so a host restart (every
    // client gone, then back within seconds) keeps approvals.
    if (typeof deps.onEnded === "function") {
      try {
        deps.onEnded(r.session, r.source);
      } catch {}
    }
    const mode = cfg().session_tab_cleanup || "collapse";
    if (mode === "keep") return;
    // Tabs the person handed over are theirs: ungrouped, never collapsed or closed.
    await ungroupAdopted(r);
    for (const gid of ownedGroups(r)) {
      const g = await groupExists(gid);
      if (!g) {
        dropGroup(r, gid);
        continue;
      }
      if (mode === "close") {
        const tabs = await groupTabs(gid);
        const c = core();
        for (const t of tabs) {
          if (c && c.attachedTabs && c.attachedTabs.has(t.id)) {
            try {
              await chrome.debugger.detach({ tabId: t.id });
            } catch {}
            c.attachedTabs.delete(t.id);
          }
        }
        try {
          if (tabs.length) await closeTabs(chrome, tabs.map((t) => t.id));
        } catch {}
        dropGroup(r, gid);
        continue;
      }
      // collapse. Its blank tabs (about:blank, a new-tab page) are closed
      // first: nothing is lost, and a group that held only those goes away.
      const all = await groupTabs(gid);
      const blank = all.filter((t) => BLANK_URLS.test(String(t.url || t.pendingUrl || "")));
      if (blank.length) {
        const c = core();
        for (const t of blank) {
          if (c && c.attachedTabs && c.attachedTabs.has(t.id)) {
            try {
              await chrome.debugger.detach({ tabId: t.id });
            } catch {}
            c.attachedTabs.delete(t.id);
          }
        }
        try {
          await closeTabs(chrome, blank.map((t) => t.id));
        } catch {}
        if (blank.length === all.length) {
          dropGroup(r, gid);
          continue;
        }
      }
      const props = { color: "grey" };
      const base = String(g.title || "MCP");
      if (!base.endsWith(ENDED_SUFFIX)) props.title = base + ENDED_SUFFIX;
      // Collapsing a group that holds the window's active tab would switch the
      // person to another tab, so that group keeps its tabs open.
      let holdsActive = false;
      try {
        const active = await chrome.tabs.query({ active: true, windowId: g.windowId });
        holdsActive = active.some((t) => t.groupId === gid);
      } catch {}
      if (!holdsActive) props.collapsed = true;
      try {
        await chrome.tabGroups.update(gid, props);
      } catch {}
    }
  }

  /** A known session is back (client_joined, session:joined, or a call after it ended). */
  async function revive(r) {
    r.ended = false;
    r.endedAt = null;
    for (const gid of ownedGroups(r)) {
      const g = await groupExists(gid);
      if (!g) {
        dropGroup(r, gid);
        continue;
      }
      // Its group still exists and nobody claimed it (a claim removes it from
      // this record): restore it.
      const props = { color: "blue", collapsed: false };
      const title = await titleForRecord(r, gid);
      if (g.title !== title) props.title = title;
      try {
        await chrome.tabGroups.update(gid, props);
      } catch {}
    }
  }

  function joined({ session, sessionName, clientId, source }) {
    if (!session) return Promise.resolve();
    return locked(async () => {
      await ready;
      if (clientId !== undefined && clientId !== null) {
        if (!mcpClients.has(session)) mcpClients.set(session, new Set());
        mcpClients.get(session).add(String(clientId));
      }
      if (sessionName) knownNames.set(session, sessionName);
      const fromClient = clientId !== undefined && clientId !== null;
      if (fromClient) knownSources.set(session, "mcp");
      else if (source && !mcpClients.has(session)) knownSources.set(session, String(source));
      const r = records.get(session);
      if (!r) return;
      if (sessionName && !r.name) r.name = sessionName;
      if (knownSources.has(session)) r.source = knownSources.get(session);
      r.pendingEndAt = null;
      r.awaitJoinUntil = null;
      disarmTimer(r);
      if (r.ended) await revive(r);
      await save();
    });
  }

  function gone({ session, clientId }) {
    if (!session) return Promise.resolve();
    return locked(async () => {
      await ready;
      const set = mcpClients.get(session);
      if (set && clientId !== undefined && clientId !== null) set.delete(String(clientId));
      if (set && set.size > 0) return; // another client of the same session is still attached
      const r = records.get(session);
      if (!r) {
        // Never made a call: nothing to tidy, and nothing worth remembering.
        knownNames.delete(session);
        knownSources.delete(session);
        return;
      }
      scheduleEnd(r);
      if (graceMs() === 0) {
        await endSession(r);
        await save();
      }
    });
  }

  /**
   * The native host (re)connected. It is a new host process, so client ids
   * restart and every attached client says client_joined again. A stored MCP
   * session that does not, within the grace period plus 15 s, has gone away
   * while the host was down.
   */
  function nativeConnected() {
    return locked(async () => {
      await ready;
      mcpClients.clear();
      const until = now() + graceMs() + JOIN_SLACK_S * 1000;
      for (const r of records.values()) {
        if (r.ended || r.session === SHARED || r.source !== "mcp") continue;
        if (r.pendingEndAt) continue;
        r.awaitJoinUntil = until;
        armTimer(r);
      }
      await save();
    });
  }

  /** A call from an ended session brings it back. */
  function touch(r) {
    if (!r.ended) return Promise.resolve();
    return locked(async () => {
      if (r.ended) await revive(r);
      await save();
    });
  }

  /** Settings page: tidy every ended session's groups now (close their tabs). */
  /** Does the person look at this group (its active tab, in a window that also holds other tabs)? */
  async function lookedAt(g) {
    try {
      const inWindow = await chrome.tabs.query({ windowId: g.windowId });
      const others = inWindow.some((t) => t.groupId !== g.id);
      return others && inWindow.some((t) => t.active && t.groupId === g.id);
    } catch {
      return false;
    }
  }

  /**
   * Groups with one of our titles (current or earlier names, BYPASS prefix
   * too) that no session record holds: left by earlier sessions whose
   * records were lost (a reload, a rename). Groups of a live session or of a
   * session still in its grace period are not leftovers.
   */
  async function leftoverGroups() {
    let groups = [];
    try {
      groups = await chrome.tabGroups.query({});
    } catch {}
    const held = new Set();
    for (const r of records.values()) if (!r.ended) for (const g of ownedGroups(r)) held.add(g);
    const out = [];
    for (const g of groups) {
      if (!isLeftoverTitle(g.title) || held.has(g.id) || liveOwnerOf(g.id)) continue;
      const tabs = await groupTabs(g.id);
      if (tabs.length) out.push({ group: g, tabs });
    }
    return out;
  }

  /** For the Sessions page: { groups, tabs, closable, other } over the leftover groups. */
  async function leftoverSummary() {
    await ready;
    const sum = { groups: 0, tabs: 0, closable: 0, other: 0 };
    for (const { tabs } of await leftoverGroups()) {
      sum.groups += 1;
      for (const t of tabs) {
        sum.tabs += 1;
        if (leftoverTabAction(t) === "close") sum.closable += 1;
        else sum.other += 1;
      }
    }
    return sum;
  }

  /**
   * Ended sessions whose group has stayed ended for ended_group_ttl_min
   * minutes: like a leftover group, close its blank and local tabs and take
   * every other tab out of the group (kept open). 0 turns this off. A group
   * the person is looking at waits for the next check.
   */
  function expireEnded() {
    return locked(async () => {
      await ready;
      const ttl = Number(cfg().ended_group_ttl_min);
      if (!Number.isFinite(ttl) || ttl <= 0) return { expired: 0, closed: 0, ungrouped: 0 };
      const cutoff = now() - ttl * 60000;
      let expired = 0;
      let closed = 0;
      let ungrouped = 0;
      for (const r of records.values()) {
        if (!r.ended || !r.endedAt || r.endedAt > cutoff) continue;
        await ungroupAdopted(r);
        for (const gid of ownedGroups(r)) {
          const g = await groupExists(gid);
          if (!g) {
            dropGroup(r, gid);
            continue;
          }
          if (await lookedAt(g)) continue;
          const tabs = await groupTabs(gid);
          const keep = tabs.filter((t) => leftoverTabAction(t) !== "close").map((t) => t.id);
          const close = tabs.filter((t) => leftoverTabAction(t) === "close").map((t) => t.id);
          if (keep.length) {
            try {
              await chrome.tabs.ungroup(keep);
              ungrouped += keep.length;
            } catch {}
          }
          if (close.length) {
            try {
              await closeTabs(chrome, close);
              closed += close.length;
            } catch {}
          }
          dropGroup(r, gid);
          expired += 1;
        }
      }
      await save();
      return { expired, closed, ungrouped };
    });
  }

  function tidyEnded() {
    return locked(async () => {
      await ready;
      let closed = 0;
      let ungrouped = 0;
      let leftovers = 0;
      let skipped = 0;
      for (const r of records.values()) {
        if (!r.ended) continue;
        await ungroupAdopted(r);
        for (const gid of ownedGroups(r)) {
          const g = await groupExists(gid);
          if (!g) {
            dropGroup(r, gid);
            continue;
          }
          const tabs = await groupTabs(gid);
          // Skip a group the person is looking at in a window they also use.
          // A window that holds nothing but this group closes with it, unless
          // it is the browser's last window (closeTabs keeps a tab there).
          if (await lookedAt(g)) {
            skipped += 1;
            continue;
          }
          try {
            if (tabs.length) await closeTabs(chrome, tabs.map((t) => t.id));
          } catch {}
          closed += tabs.length;
          dropGroup(r, gid);
        }
      }
      // Groups no record knows: close blank and local tabs, ungroup the rest.
      // closeTabs keeps the browser's last window open (a plain new tab there).
      for (const { group, tabs } of await leftoverGroups()) {
        if (await lookedAt(group)) {
          skipped += 1;
          continue;
        }
        leftovers += 1;
        const close = tabs.filter((t) => leftoverTabAction(t) === "close").map((t) => t.id);
        const keep = tabs.filter((t) => leftoverTabAction(t) !== "close").map((t) => t.id);
        if (keep.length) {
          try {
            await chrome.tabs.ungroup(keep);
            ungrouped += keep.length;
          } catch {}
        }
        if (close.length) {
          try {
            await closeTabs(chrome, close);
            closed += close.length;
          } catch {}
        }
      }
      await save();
      return { closed, ungrouped, leftovers, skipped };
    });
  }

  // ---- browser events -----------------------------------------------------

  function onGroupRemoved(group) {
    const gid = group && typeof group === "object" ? group.id : group;
    let changed = false;
    for (const r of records.values()) {
      if (ownedGroups(r).includes(gid)) {
        dropGroup(r, gid);
        changed = true;
      }
    }
    if (changed) save();
  }

  function onTabRemoved(tabId) {
    for (const r of records.values()) {
      if (r.adoptedTabs.includes(tabId)) r.adoptedTabs = r.adoptedTabs.filter((id) => id !== tabId);
    }
  }

  /** Point core.tabGroupId / tabGroupTabs at this session's group (built-in code still reads them). */
  async function syncCore(r) {
    const c = core();
    if (!c) return;
    try {
      c.tabGroupId = r.groupId;
      const tabs = r.groupId === null ? [] : await groupTabs(r.groupId);
      if (c.tabGroupId === r.groupId) c.tabGroupTabs = new Set(tabs.map((t) => t.id));
    } catch {}
  }

  /** For browser_status and the settings page. */
  function list() {
    return Array.from(records.values()).map((r) => ({
      session: r.session,
      name: r.name,
      source: r.source,
      groupId: r.groupId,
      extraGroups: r.extraGroups.slice(),
      ended: r.ended,
      live: isLive(r),
      pendingEndAt: r.pendingEndAt,
      lastActiveAt: r.lastActiveAt,
      adoptedTabs: r.adoptedTabs.slice(),
      clients: mcpClients.has(r.session) ? mcpClients.get(r.session).size : 0
    }));
  }

  return {
    ready,
    records,
    /** How many MCP clients are connected through the host right now. */
    mcpClientCount: () => Array.from(mcpClients.values()).reduce((n, set) => n + (set && set.size ? set.size : 0), 0),
    keyFor,
    recordFor,
    isShared,
    isManagedGroup,
    isInManagedGroup,
    isLive,
    liveOwnerOf,
    tabInfo,
    ownedGroups,
    sessionTabs,
    groupTabs,
    ensureGroup,
    claimGroupOf,
    adopt,
    beginCall,
    endCall,
    joined,
    gone,
    nativeConnected,
    touch,
    sweep,
    tidyEnded,
    expireEnded,
    leftoverSummary,
    takeRestoreNote,
    onBrowserStartup,
    refreshSnapshot,
    onGroupRemoved,
    onTabRemoved,
    syncCore,
    titleForRecord,
    markBypass,
    allowBypassTab,
    releaseBypassTab,
    list,
    save,
    _activity: activity
  };
}
