// Session audit: the viewer (Audits tab of the recorder options page).
//
// Lists audit sessions, and plays one back as a single timeline: each segment
// (a run of actions on one rrweb stream) gets a window of its stream, the
// windows are laid end to end on one clock, and the player is swapped whenever
// the clock crosses into another segment. Reads IndexedDB directly through the
// read side of the audit module; it never messages the worker.
//
// The page provides the tab buttons #tab-audits / #tab-recordings and the
// panes #pane-audits / #pane-recordings, then calls wireAuditTabs() once. The
// rest of the Audits pane (ids below) is created here when the page did not
// include it, and the rrweb-player script and styles are loaded here when the
// page did not load them.
//
// Everything that comes from a recorded page (titles, URLs, hosts, details)
// is set with textContent only.

import { listSessions, readSession, deleteSession, siteLabel } from "./read.js";

// --- pure timeline helpers (tested in node) ------------------------------------

/** Lead-in before a segment's first action, hold after its last, minimums. */
export const LEAD_MS = 1000;
export const HOLD_MS = 3000;
export const MIN_WINDOW_MS = 1500;
export const MIN_SPAN_MS = 900;
/** An action counts as reached this long before the clock gets to it. */
export const REACH_MS = 250;
/** Clicking an action shows this much before it. */
export const CLICK_LEAD_MS = 1200;
export const TICK_MS = 100;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Lay the segments of a read session (`{ session, segments, streams }`) on one
 * clock. Segments whose stream has fewer than 2 events are left out.
 */
export function buildTimeline(data) {
  const spans = [];
  let total = 0;
  const segments = (data && data.segments) || [];
  const streams = (data && data.streams) || {};
  segments.forEach((segment, segIndex) => {
    const stream = streams[segment.streamId];
    const events = (stream && stream.events) || [];
    if (events.length < 2) return;
    const first = events[0].timestamp;
    const last = events[events.length - 1].timestamp;
    const winStart = Math.max(first, segment.tStart - LEAD_MS);
    // Not clamped to the last event: a quiet page sends nothing more, and the
    // hold after the last action is still worth seeing. The seek is clamped.
    const winEnd = Math.max(segment.tEnd + HOLD_MS, winStart + MIN_WINDOW_MS);
    const duration = Math.max(winEnd - winStart, MIN_SPAN_MS);
    const span = {
      index: spans.length,
      segIndex,
      segment,
      stream,
      streamId: segment.streamId,
      tabId: segment.tabId,
      site: siteLabel(stream, segment.tabId),
      first,
      last,
      winStart,
      start: total,
      duration,
      end: total + duration,
      actions: []
    };
    span.actions = segment.actions.map((action) => ({ action, span, at: span.start + clamp(action.t - winStart, 0, duration) }));
    spans.push(span);
    total += duration;
  });
  return { spans, total, actions: spans.flatMap((s) => s.actions) };
}

/** The span showing global time t (the last one starting at or before it). */
export function spanAt(timeline, t) {
  let found = null;
  for (const s of timeline.spans) if (s.start <= t) found = s;
  return found || timeline.spans[0] || null;
}

/**
 * Player time offset (from the stream's first event) for global time t in
 * span, clamped to the stream so the final frame holds. rrweb-player's goto()
 * applies only events strictly before the offset, so the upper bound is one
 * millisecond past the last event (checked against rrweb-player 2.1.1).
 */
export function playerOffset(span, t) {
  return clamp(span.winStart - span.first + (t - span.start), 0, span.last - span.first + 1);
}

/** Where a freshly mounted player starts: 1 s before the segment's first action. */
export function initialOffset(span) {
  const firstAction = span.segment.actions[0];
  return Math.max(0, (firstAction ? firstAction.t : span.winStart) - LEAD_MS - span.first);
}

/**
 * The action to highlight at time t: the last one reached (with REACH_MS of
 * slack), unless a pinned action is still ahead of the clock.
 */
export function activeAction(timeline, t, pinned = null) {
  if (pinned && t < pinned.at - REACH_MS) return pinned;
  let found = null;
  for (const a of timeline.actions) if (a.at <= t + REACH_MS) found = a;
  return found;
}

/** Global time to jump to when an action is clicked. */
export function clickTime(entry) {
  return Math.max(entry.span.start, entry.at - CLICK_LEAD_MS);
}

/** m:ss */
export function fmtClock(ms) {
  const s = Math.max(0, Math.floor((ms || 0) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/** Label for the session chip: our session name or id, else the host client id. */
export function sessionLabel(summary) {
  return summary.sessionName || summary.sessionKey || (summary.clientId != null ? `client ${summary.clientId}` : "session");
}

// --- DOM -----------------------------------------------------------------------

const PLAYER_JS = new URL("../vendor/rrweb-player.umd.min.js", import.meta.url).href;
const PLAYER_CSS = new URL("../vendor/rrweb-player.min.css", import.meta.url).href;
const VIEWER_CSS = new URL("./viewer.css", import.meta.url).href;

function make(doc, tag, props = {}, children = []) {
  const el = doc.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "text") el.textContent = v;
    else if (k === "id") el.id = v;
    else if (k === "className") el.className = v;
    else if (k === "hidden" || k === "disabled") el[k] = !!v;
    else el.setAttribute(k, String(v));
  }
  for (const c of children) if (c) el.appendChild(c);
  return el;
}

function clear(el) {
  if (el) el.textContent = "";
}

function hasLink(doc, href, suffix) {
  try {
    const links = doc.querySelectorAll ? doc.querySelectorAll("link") : [];
    for (const l of links) {
      const h = l.href || l.getAttribute("href") || "";
      if (h === href || h.endsWith(suffix)) return true;
    }
  } catch {}
  return false;
}

function addStyles(doc) {
  const head = doc.head || doc.body;
  if (!head) return;
  if (!hasLink(doc, PLAYER_CSS, "rrweb-player.min.css")) head.appendChild(make(doc, "link", { rel: "stylesheet", href: PLAYER_CSS }));
  if (!hasLink(doc, VIEWER_CSS, "audit/viewer.css")) head.appendChild(make(doc, "link", { rel: "stylesheet", href: VIEWER_CSS }));
}

let playerScript = null;

/** The rrweb-player constructor, loading the vendored bundle on first use. */
async function playerClass(doc, timeoutMs = 5000) {
  const pick = () => {
    const ns = globalThis.rrwebPlayer;
    const C = ns && typeof ns.default === "function" ? ns.default : ns;
    return typeof C === "function" ? C : null;
  };
  if (pick()) return pick();
  if (!playerScript && doc.createElement && (doc.head || doc.body)) {
    playerScript = new Promise((resolve) => {
      const s = make(doc, "script", { src: PLAYER_JS });
      s.onload = () => resolve();
      s.onerror = () => resolve();
      (doc.head || doc.body).appendChild(s);
      setTimeout(resolve, timeoutMs);
    });
  }
  if (playerScript) await playerScript;
  return pick();
}

/** Create the Audits pane content the page did not provide. */
function ensurePaneMarkup(doc, pane) {
  if (doc.getElementById("auditList")) return;
  const bar = make(doc, "div", { className: "audit-bar" }, [
    make(doc, "button", { id: "auditRefresh", type: "button", text: "Refresh" }),
    make(doc, "button", { id: "auditRemove", type: "button", text: "Delete this audit", disabled: true })
  ]);
  const transport = make(doc, "div", { id: "transport", className: "audit-transport", hidden: true }, [
    make(doc, "button", { id: "playBtn", type: "button", text: "Play", "aria-label": "Play" }),
    make(doc, "span", { id: "tNow", className: "audit-time", text: "0:00" }),
    make(doc, "input", { id: "scrub", type: "range", min: "0", max: "1", step: "1", value: "0", "aria-label": "Position in the audit" }),
    make(doc, "span", { id: "tTotal", className: "audit-time", text: "0:00" }),
    make(doc, "span", { id: "nowTab", className: "audit-now" })
  ]);
  const panel = make(doc, "section", { id: "auditDetail", className: "audit-panel", hidden: true }, [
    make(doc, "div", { className: "audit-seg" }, [
      make(doc, "div", { id: "segTitle", className: "audit-seg-title" }),
      make(doc, "div", { id: "segUrl", className: "audit-seg-url" }),
      make(doc, "span", { id: "segBadge", className: "audit-badge", hidden: true })
    ]),
    make(doc, "div", { id: "player", className: "audit-player" }),
    transport,
    make(doc, "div", { id: "timeline", className: "audit-timeline" })
  ]);
  const layout = make(doc, "div", { className: "audit-layout" }, [make(doc, "div", { id: "auditList", className: "audit-list" }), panel]);
  pane.appendChild(bar);
  pane.appendChild(layout);
}

/**
 * Wire the Audits / Recordings tabs and the Audits pane. Call once at page
 * start. Options (tests): { document, store, playerLoadTimeoutMs }.
 */
export function wireAuditTabs(options = {}) {
  const doc = options.document || globalThis.document;
  if (!doc) return null;
  const store = options.store; // undefined: the shared IndexedDB store
  const $ = (id) => doc.getElementById(id);
  const tabAudits = $("tab-audits");
  const tabRecordings = $("tab-recordings");
  const paneAudits = $("pane-audits");
  const paneRecordings = $("pane-recordings");
  if (!paneAudits) return null;

  addStyles(doc);
  ensurePaneMarkup(doc, paneAudits);

  const el = {
    refresh: $("auditRefresh"),
    del: $("auditRemove"),
    list: $("auditList"),
    panel: $("auditDetail"),
    timeline: $("timeline"),
    segTitle: $("segTitle"),
    segUrl: $("segUrl"),
    segBadge: $("segBadge"),
    player: $("player"),
    transport: $("transport"),
    play: $("playBtn"),
    tNow: $("tNow"),
    scrub: $("scrub"),
    tTotal: $("tTotal"),
    nowTab: $("nowTab")
  };

  const state = {
    sessions: [],
    selectedId: null,
    data: null,
    tl: { spans: [], total: 0, actions: [] },
    mounted: null, // span whose player is mounted
    player: null,
    t: 0,
    playing: false,
    playWall: 0,
    playFrom: 0,
    ticker: null,
    pinned: null,
    actionButtons: new Map(), // entry -> button
    spanGroups: new Map(), // span -> group element
    loadToken: 0
  };

  const wall = () => (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());

  function note(container, text, cls = "audit-note") {
    clear(container);
    container.appendChild(make(doc, "p", { className: cls, text }));
  }

  // --- tabs ---

  function showTab(which) {
    const audits = which === "audits";
    if (tabAudits) tabAudits.setAttribute("aria-selected", audits ? "true" : "false");
    if (tabRecordings) tabRecordings.setAttribute("aria-selected", audits ? "false" : "true");
    paneAudits.hidden = !audits;
    if (paneRecordings) paneRecordings.hidden = audits;
    if (audits) refresh();
    else pause();
  }
  if (tabAudits) tabAudits.addEventListener("click", () => showTab("audits"));
  if (tabRecordings) tabRecordings.addEventListener("click", () => showTab("recordings"));

  // --- list ---

  async function refresh() {
    let sessions;
    try {
      sessions = await listSessions(store);
    } catch (e) {
      note(el.list, `Could not read audits: ${(e && e.message) || e}`, "audit-error");
      return;
    }
    state.sessions = sessions;
    clear(el.list);
    if (!sessions.length) {
      note(el.list, "No audits yet. Turn auditing on with set_config (audit_mode=audit); every tab an agent then acts on is recorded here.", "audit-empty");
      unload();
      return;
    }
    for (const s of sessions) el.list.appendChild(card(s));
    const keep = sessions.find((s) => s.sessionId === state.selectedId);
    await select(keep ? keep.sessionId : sessions[0].sessionId);
  }

  function card(s) {
    const when = new Date(s.startedAt || 0).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" });
    const journey = s.journey && s.journey.length ? s.journey.join(" → ") : "nothing recorded";
    const btn = make(doc, "button", { type: "button", className: "audit-card", title: s.sessionId }, [
      make(doc, "span", { className: "audit-chip", text: sessionLabel(s) }),
      make(doc, "span", { className: "audit-when", text: when }),
      make(doc, "span", { className: s.journey && s.journey.length ? "audit-journey" : "audit-journey audit-muted", text: journey }),
      make(doc, "span", { className: "audit-counts", text: `${plural(s.actionCount, "action", "actions")}, ${plural(s.tabs, "tab", "tabs")}` })
    ]);
    btn.dataset.sessionId = s.sessionId;
    if (s.sessionId === state.selectedId) btn.setAttribute("aria-current", "true");
    btn.addEventListener("click", () => select(s.sessionId));
    return btn;
  }

  function markSelected() {
    for (const c of el.list.children || []) {
      if (!c.dataset) continue;
      if (c.dataset.sessionId === state.selectedId) c.setAttribute("aria-current", "true");
      else c.removeAttribute("aria-current");
    }
  }

  // --- one session ---

  function unload() {
    pause();
    state.data = null;
    state.selectedId = null;
    state.tl = { spans: [], total: 0, actions: [] };
    state.mounted = null;
    dropPlayer();
    el.panel.hidden = true;
    el.del.disabled = true;
  }

  async function select(sessionId) {
    const token = ++state.loadToken;
    pause();
    state.selectedId = sessionId;
    markSelected();
    let data = null;
    try {
      data = await readSession(sessionId, store);
    } catch (e) {
      if (token !== state.loadToken) return;
      el.panel.hidden = false;
      note(el.timeline, `Could not read this audit: ${(e && e.message) || e}`, "audit-error");
      return;
    }
    if (token !== state.loadToken) return;
    if (!data) {
      el.panel.hidden = true;
      el.del.disabled = true;
      return;
    }
    state.data = data;
    el.panel.hidden = false;
    el.del.disabled = false;
    build();
  }

  function build() {
    state.tl = buildTimeline(state.data);
    state.mounted = null;
    dropPlayer();
    state.pinned = null;
    state.t = 0;
    state.actionButtons.clear();
    state.spanGroups.clear();
    clear(el.timeline);
    clear(el.player);
    const { spans, total } = state.tl;
    el.transport.hidden = spans.length === 0;
    el.tTotal.textContent = fmtClock(total);
    el.scrub.max = String(Math.max(1, Math.round(total)));
    el.scrub.value = "0";
    setPlayLabel(false);
    if (!spans.length) {
      showHeader(null);
      note(el.timeline, "Nothing was recorded for this session (restricted pages, or no tab was named).");
      return;
    }
    spans.forEach((span) => {
      const group = make(doc, "div", { className: "audit-group" }, [
        make(doc, "div", { className: "audit-group-head" }, [
          make(doc, "span", { className: "audit-site", text: span.site }),
          make(doc, "span", { className: "audit-tab", text: `tab ${span.tabId ?? "?"}` })
        ])
      ]);
      for (const entry of span.actions) {
        const a = entry.action;
        const label = a.action ? `${a.tool}.${a.action}` : a.tool;
        const b = make(doc, "button", { type: "button", className: "audit-action", title: a.detail || "" }, [
          make(doc, "span", { className: "audit-time", text: fmtClock(entry.at) }),
          make(doc, "span", { className: "audit-label", text: label })
        ]);
        b.addEventListener("click", () => {
          pause();
          state.pinned = entry;
          render(clickTime(entry), false);
        });
        state.actionButtons.set(entry, b);
        group.appendChild(b);
      }
      state.spanGroups.set(span, group);
      el.timeline.appendChild(group);
    });
    render(0, false);
  }

  function showHeader(span) {
    if (!span) {
      el.segTitle.textContent = "";
      el.segUrl.textContent = "";
      el.segBadge.hidden = true;
      return;
    }
    const s = span.stream || {};
    el.segTitle.textContent = s.title || `Segment ${span.index + 1}`;
    el.segUrl.textContent = s.url || "";
    if (s.truncated) {
      el.segBadge.textContent = "truncated by the size cap";
      el.segBadge.hidden = false;
    } else if (s.endedAt == null) {
      el.segBadge.textContent = "still open";
      el.segBadge.hidden = false;
    } else {
      el.segBadge.textContent = "";
      el.segBadge.hidden = true;
    }
  }

  function dropPlayer() {
    const p = state.player;
    state.player = null;
    if (p && typeof p.$destroy === "function") {
      try {
        p.$destroy();
      } catch {}
    }
  }

  async function mount(span) {
    state.mounted = span;
    dropPlayer();
    showHeader(span);
    clear(el.player);
    const events = (span.stream && span.stream.events) || [];
    if (events.length < 2) {
      note(el.player, "Too few events to replay this segment.");
      return;
    }
    const Player = await playerClass(doc, options.playerLoadTimeoutMs);
    if (state.mounted !== span) return;
    if (!Player) {
      note(el.player, "The replay player did not load.");
      return;
    }
    try {
      // The column's real width: the replay is scaled to it, so it never
      // pushes the transport past the edge. A hidden panel measures 0.
      const box = el.player.getBoundingClientRect ? el.player.getBoundingClientRect().width : 0;
      const room = Math.floor(box || el.player.clientWidth || (el.player.parentElement && el.player.parentElement.clientWidth) || 0);
      const width = Math.max(240, Math.min(room > 0 ? room - 2 : 640, 1000));
      state.player = new Player({ target: el.player, props: { events, width, height: 420, autoPlay: false, showController: false } });
      state.player.goto(initialOffset(span), false);
    } catch (e) {
      state.player = null;
      note(el.player, `The replay player failed: ${(e && e.message) || e}`);
    }
  }

  function seekPlayer(span, t, play) {
    if (!state.player) return;
    try {
      state.player.goto(playerOffset(span, t), play);
    } catch (e) {
      note(el.player, `The replay player failed: ${(e && e.message) || e}`);
      state.player = null;
    }
  }

  /** Jump the viewer to timeline position t (ms). Swaps in a different player when t falls in another segment. */
  async function render(t, play) {
    const { total } = state.tl;
    t = clamp(t, 0, total);
    state.t = t;
    const span = spanAt(state.tl, t);
    if (!span) return;
    if (span !== state.mounted) await mount(span);
    if (state.mounted !== span) return;
    seekPlayer(span, t, play);
    updateLabels();
  }

  function updateLabels() {
    const t = state.t;
    el.scrub.value = String(Math.round(t));
    el.tNow.textContent = fmtClock(t);
    const span = spanAt(state.tl, t);
    el.nowTab.textContent = span ? `${span.site} (tab ${span.tabId ?? "?"})` : "";
    highlight();
  }

  function highlight() {
    const t = state.t;
    if (state.pinned && t >= state.pinned.at - REACH_MS) state.pinned = null;
    const active = activeAction(state.tl, t, state.pinned);
    const span = spanAt(state.tl, t);
    for (const [s, g] of state.spanGroups) {
      if (s === span) g.setAttribute("data-active", "true");
      else g.removeAttribute("data-active");
    }
    for (const [entry, b] of state.actionButtons) {
      if (entry === active) {
        b.setAttribute("data-active", "true");
        if (typeof b.scrollIntoView === "function") {
          try {
            b.scrollIntoView({ block: "nearest" });
          } catch {}
        }
      } else b.removeAttribute("data-active");
    }
  }

  // --- transport ---

  function setPlayLabel(playing) {
    el.play.textContent = playing ? "Pause" : "Play";
    el.play.setAttribute("aria-label", playing ? "Pause" : "Play");
  }

  function play() {
    if (!state.tl.spans.length) return;
    if (state.t >= state.tl.total) state.t = 0;
    state.playing = true;
    state.playFrom = state.t;
    state.playWall = wall();
    setPlayLabel(true);
    render(state.t, true);
    // Wall-clock based: a background tab throttles timers to about 1 Hz, so
    // adding a fixed step per tick would run slow.
    state.ticker = setInterval(tick, TICK_MS);
  }

  function tick() {
    if (!state.playing) return;
    const next = state.playFrom + (wall() - state.playWall);
    if (next >= state.tl.total) {
      pause();
      render(state.tl.total, false);
      return;
    }
    if (spanAt(state.tl, next) !== state.mounted) {
      render(next, true);
      return;
    }
    // Inside one segment the player runs on its own; follow it.
    state.t = next;
    updateLabels();
  }

  function pause() {
    if (state.ticker) clearInterval(state.ticker);
    state.ticker = null;
    if (state.playing && state.player) {
      try {
        state.player.pause();
      } catch {}
    }
    state.playing = false;
    setPlayLabel(false);
  }

  el.play.addEventListener("click", () => (state.playing ? pause() : play()));
  el.scrub.addEventListener("input", () => {
    pause();
    state.pinned = null;
    render(Number(el.scrub.value) || 0, false);
  });
  el.refresh.addEventListener("click", () => refresh());
  el.del.addEventListener("click", async () => {
    const id = state.data && state.data.session && state.data.session.sessionId;
    if (!id) return;
    el.del.disabled = true;
    try {
      await deleteSession(id, store);
    } catch (e) {
      note(el.timeline, `Could not delete this audit: ${(e && e.message) || e}`, "audit-error");
    }
    state.selectedId = null;
    await refresh();
  });

  // Recordings is the default tab; the Audits pane stays hidden until chosen,
  // unless the page already selected it.
  const startOnAudits = tabAudits && tabAudits.getAttribute("aria-selected") === "true";
  if (tabAudits || tabRecordings) showTab(startOnAudits ? "audits" : "recordings");

  return { refresh, select, showTab, state, render, play, pause };
}
