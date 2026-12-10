// Session audit viewer: the timeline math (pure) and a wiring run of the
// Audits pane against a small fake DOM and a fake rrweb-player.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";
import { fakeDocument } from "../panel/_fake-dom.mjs";
import { memoryStore } from "../../extension/audit/store.js";
import {
  buildTimeline,
  spanAt,
  playerOffset,
  initialOffset,
  activeAction,
  clickTime,
  fmtClock,
  plural,
  sessionLabel,
  wireAuditTabs
} from "../../extension/audit/viewer.js";
import { segmentsOf } from "../../extension/audit/read.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const T0 = 1_700_000_000_000;
const ev = (t) => ({ type: 3, timestamp: t, data: {} });
const stream = (id, tabId, first, last, extra = {}) => ({
  streamId: id,
  tabId,
  startedAt: first,
  endedAt: last,
  url: `https://${id}.test/page`,
  title: `Title ${id}`,
  truncated: false,
  events: [ev(first), ev((first + last) / 2), ev(last)],
  ...extra
});
const action = (t, streamId, tabId, tool = "computer", act = "left_click") => ({ t, tool, action: act, tabId, streamId, detail: `${tool} at ${t}` });

section("timeline windows");
{
  const session = { actions: [action(T0 + 5000, "a", 1), action(T0 + 8000, "a", 1), action(T0 + 20000, "b", 2)] };
  const data = {
    session,
    segments: segmentsOf(session),
    streams: { a: stream("a", 1, T0, T0 + 9000), b: stream("b", 2, T0 + 19800, T0 + 21000) }
  };
  const tl = buildTimeline(data);
  ok(tl.spans.length === 2, "two spans");
  const [a, b] = tl.spans;
  ok(a.winStart === T0 + 4000, "window starts 1 s before the first action");
  ok(a.duration === 7000 && a.start === 0 && a.end === 7000, "and ends 3 s after the last (7 s)");
  ok(b.winStart === T0 + 19800, "never before the stream's first event");
  ok(b.duration === 3200 && b.start === 7000, "spans are laid end to end");
  ok(tl.total === 10200, "total is the sum");
  ok(a.actions[0].at === 1000 && a.actions[1].at === 4000 && b.actions[0].at === 7200, "action times on the global clock");
  ok(a.site === "a.test" && b.site === "b.test", "site is the stream host");

  ok(spanAt(tl, 0) === a && spanAt(tl, 6999) === a && spanAt(tl, 7000) === b && spanAt(tl, 99999) === b, "spanAt picks the last span starting at or before t");
  ok(playerOffset(a, 0) === 4000, "player offset counts from the stream's first event");
  ok(playerOffset(a, 6999) === 9001, "offset is clamped just past the stream's last event so the last frame holds");
  ok(initialOffset(a) === 4000 && initialOffset(b) === 0, "initial seek is 1 s before the first action, never below 0");

  ok(activeAction(tl, 0) === null, "nothing active before the first action");
  ok(activeAction(tl, 760) === a.actions[0], "an action is reached 250 ms early");
  ok(activeAction(tl, 5000) === a.actions[1], "the last reached action is active");
  ok(activeAction(tl, 1000, b.actions[0]) === b.actions[0], "a pinned action ahead of the clock stays active");
  ok(activeAction(tl, 7000, b.actions[0]) === b.actions[0], "and is reached at 250 ms before it");
  ok(clickTime(b.actions[0]) === 7000, "clicking jumps 1.2 s before, not before its span start");
  ok(clickTime(a.actions[1]) === 2800, "1.2 s before the action inside its span");
}

section("short and empty segments");
{
  const session = { actions: [action(T0 + 100, "a", 1), action(T0 + 200, "c", 3)] };
  const data = {
    session,
    segments: segmentsOf(session),
    streams: { a: stream("a", 1, T0, T0 + 50), c: { ...stream("c", 3, T0, T0), events: [ev(T0)] } }
  };
  const tl = buildTimeline(data);
  ok(tl.spans.length === 1, "a stream with fewer than 2 events gets no span");
  ok(tl.spans[0].duration === 3100, "a single action still gets its lead and hold");
  ok(buildTimeline({ session: {}, segments: [], streams: {} }).total === 0, "nothing recorded: empty timeline");
  const missing = buildTimeline({ session, segments: segmentsOf(session), streams: {} });
  ok(missing.spans.length === 0, "segments without a stream record are skipped");
}

section("labels");
ok(fmtClock(0) === "0:00" && fmtClock(61_000) === "1:01" && fmtClock(600_500) === "10:00", "m:ss");
ok(plural(1, "tab", "tabs") === "1 tab" && plural(2, "action", "actions") === "2 actions", "singular and plural");
ok(sessionLabel({ sessionName: "Agent", sessionKey: "k" }) === "Agent" && sessionLabel({ sessionKey: "k" }) === "k" && sessionLabel({ clientId: "3" }) === "client 3", "chip label");

section("Audits pane wiring");
{
  const store = memoryStore();
  const sid = "sess-A_1";
  const actions = [action(T0 + 5000, "a", 1), action(T0 + 8000, "a", 1), action(T0 + 20000, "b", 2, "navigate", null)];
  actions[2].detail = '<img src=x onerror="alert(1)">';
  await store.putSession({ sessionId: sid, sessionKey: "sess-A", sessionName: "Agent A", clientId: "3", startedAt: T0, lastActivityAt: T0 + 20000, actions });
  for (const s of [stream("a", 1, T0, T0 + 9000), stream("b", 2, T0 + 19800, T0 + 21000, { endedAt: null, title: "<b>bold</b>" })]) {
    const { events, ...rec } = s;
    await store.saveBatch(rec, { streamId: s.streamId, seq: 0, events });
  }

  const players = [];
  globalThis.rrwebPlayer = {
    default: class FakePlayer {
      constructor(opts) {
        this.opts = opts;
        this.gotos = [];
        this.paused = 0;
        this.destroyed = false;
        players.push(this);
      }
      goto(ms, play) {
        this.gotos.push([ms, !!play]);
      }
      pause() {
        this.paused++;
      }
      $destroy() {
        this.destroyed = true;
      }
    }
  };

  const doc = fakeDocument(
    '<button id="tab-audits" aria-selected="false"></button><button id="tab-recordings" aria-selected="true"></button><div id="pane-audits" hidden></div><div id="pane-recordings"></div>'
  );
  const settle = () => new Promise((r) => setTimeout(r, 15));
  const v = wireAuditTabs({ document: doc, store });
  const $ = (id) => doc.getElementById(id);
  ok(v && $("auditList") && $("player") && $("scrub") && $("playBtn") && $("timeline"), "the pane content is created when the page has none");
  ok($("pane-audits").hidden === true && $("pane-recordings").hidden === false, "Recordings is shown by default");
  ok(doc.body.querySelectorAll("link").some((l) => /rrweb-player\.min\.css$/.test(l.getAttribute("href"))), "links the player styles");

  $("tab-audits").dispatch("click");
  await settle();
  ok($("tab-audits").getAttribute("aria-selected") === "true" && $("tab-recordings").getAttribute("aria-selected") === "false", "aria-selected follows the click");
  ok($("pane-audits").hidden === false && $("pane-recordings").hidden === true, "the Audits pane shows");
  const cards = $("auditList").children;
  ok(cards.length === 1 && cards[0].getAttribute("aria-current") === "true", "one card, selected");
  ok(cards[0].getAttribute("title") === sid, "the session id is the tooltip");
  const cardText = cards[0].textContent;
  ok(cardText.includes("Agent A") && cardText.includes("a.test → b.test") && cardText.includes("3 actions, 2 tabs"), `card text (${cardText})`);
  ok($("auditDetail").hidden === false && $("transport").hidden === false, "panel and transport visible");
  ok($("tTotal").textContent === "0:10" && $("scrub").max === "10200", "total time and scrubber max");
  const groups = $("timeline").children;
  ok(groups.length === 2, "one timeline group per span");
  ok(groups[0].textContent.includes("a.test") && groups[0].textContent.includes("tab 1"), "group shows site and tab");
  ok(groups[1].textContent.includes("0:07") && groups[1].textContent.includes("navigate"), "action button shows m:ss and tool (no action)");
  ok(groups[0].textContent.includes("computer.left_click"), "and tool.action when there is one");
  const navBtn = groups[1].children[1];
  ok(navBtn.getAttribute("title") === '<img src=x onerror="alert(1)">', "detail is a plain tooltip");
  ok(groups[0].getAttribute("data-active") === "true", "the first span is active at 0");

  const p0 = players[0];
  ok(p0 && p0.opts.props.width === 640 && p0.opts.props.height === 420 && p0.opts.props.autoPlay === false && p0.opts.props.showController === false, "player built 640x420 when the column cannot be measured, no autoplay, no controller");
  ok(p0.opts.props.events.length === 3 && p0.opts.target === $("player"), "with the stream's events, in #player");
  ok(p0.gotos[0][0] === 4000, "initial seek 1 s before the first action");
  ok($("segTitle").textContent === "Title a" && $("segUrl").textContent === "https://a.test/page" && $("segBadge").hidden === true, "segment header of an ended stream");

  // Click the navigate action: pauses, pins, jumps to its span (new player).
  navBtn.dispatch("click");
  await settle();
  ok(players.length === 2 && p0.destroyed, "crossing into the other span swaps the player");
  ok(players[1].gotos.at(-1)[0] === 0 && players[1].gotos.at(-1)[1] === false, "seek to the clamped start, paused");
  ok($("segTitle").textContent === "<b>bold</b>", "titles are text, not markup");
  ok($("segBadge").hidden === false && /still open/.test($("segBadge").textContent), "still open badge");
  ok(navBtn.getAttribute("data-active") === "true", "the clicked action is highlighted");
  ok($("nowTab").textContent.includes("b.test"), "current site label");

  // Scrubber back into the first span.
  $("scrub").value = "2000";
  $("scrub").dispatch("input");
  await settle();
  ok(players.length === 3 && players[2].gotos.at(-1)[0] === 6000, "scrubbing renders at the chosen time");
  ok($("tNow").textContent === "0:02", "current time label");

  // Play from the end restarts at 0.
  v.state.t = v.state.tl.total;
  $("playBtn").dispatch("click");
  await settle();
  ok(v.state.playing === true && $("playBtn").textContent === "Pause" && $("playBtn").getAttribute("aria-label") === "Pause", "play toggles the label");
  ok(v.state.t < 1000, "playing from the end restarts at 0");
  $("playBtn").dispatch("click");
  ok(v.state.playing === false && $("playBtn").textContent === "Play", "pause toggles back");
  ok(players.at(-1).paused >= 1, "pausing pauses the player");

  // Delete the audit.
  $("auditRemove").dispatch("click");
  await settle();
  ok(store.sessions.size === 0 && store.streams.size === 0, "delete removes the session and its streams");
  ok(/set_config/.test($("auditList").textContent) && /audit_mode=audit/.test($("auditList").textContent), "empty state tells how to turn auditing on");
  ok($("auditDetail").hidden === true, "and hides the panel");
}

section("player missing");
{
  delete globalThis.rrwebPlayer;
  const store = memoryStore();
  const s = stream("a", 1, T0, T0 + 9000);
  const { events, ...rec } = s;
  await store.saveBatch(rec, { streamId: "a", seq: 0, events });
  await store.putSession({ sessionId: "x_1", sessionKey: "x", startedAt: T0, lastActivityAt: T0, actions: [action(T0 + 100, "a", 1)] });
  globalThis.rrwebPlayer = { notAConstructor: true };
  const doc = fakeDocument('<button id="tab-audits" aria-selected="true"></button><button id="tab-recordings"></button><div id="pane-audits"></div><div id="pane-recordings"></div>');
  wireAuditTabs({ document: doc, store, playerLoadTimeoutMs: 5 });
  doc.getElementById("tab-audits").dispatch("click");
  await new Promise((r) => setTimeout(r, 60));
  ok(/did not load/.test(doc.getElementById("player").textContent), "a note when the player bundle has no constructor");
  delete globalThis.rrwebPlayer;
}

section("source hygiene");
{
  const files = [
    "extension/audit/index.js",
    "extension/audit/inject.js",
    "extension/audit/read.js",
    "extension/audit/store.js",
    "extension/audit/viewer.js",
    "extension/audit/viewer.css",
    "extension/vendor/README.md",
    "host/native/audit.js",
    ...fs.readdirSync(path.join(ROOT, "test/audit")).map((f) => `test/audit/${f}`),
    ...fs.readdirSync(path.join(ROOT, "host/test/audit")).map((f) => `host/test/audit/${f}`)
  ];
  const EM_DASH = String.fromCharCode(0x2014);
  for (const f of files) ok(!fs.readFileSync(path.join(ROOT, f), "utf8").includes(EM_DASH), `no em dash in ${f}`);
  for (const f of ["extension/audit/viewer.js", "extension/audit/index.js", "extension/audit/inject.js"]) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src), `${f} never writes HTML`);
  }
}

section("layout and colours (viewer.css)");
{
  const fs = await import("node:fs");
  const css = fs.readFileSync(new URL("../../extension/audit/viewer.css", import.meta.url), "utf-8");
  ok(/grid-template-columns:\s*minmax\(200px, 280px\) minmax\(0, 1fr\)/.test(css), "the replay column can shrink (minmax(0, 1fr)), so the transport stays on screen");
  ok(/@media \(max-width: 860px\)[\s\S]*?grid-template-columns:\s*minmax\(0, 1fr\)/.test(css), "narrow windows stack the list above the replay");
  ok(/\.audit-transport \{[^}]*flex-wrap: wrap/.test(css), "the transport wraps instead of overflowing");
  // Every rule that sets a background also sets the text colour, from the
  // page's theme: no light text on a light card in the dark theme.
  for (const [, sel, body] of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if (!/background:\s*(?!none)/.test(body) || /audit-badge|audit-player/.test(sel)) continue;
    ok(/(^|;|\s)color:/.test(body), `${sel.trim()}: sets its text colour with its background`);
  }
  ok(!/background:\s*#(?:fff|f3f7ff|e3ecff|e8ecf3)\b/i.test(css), "no fixed light backgrounds left");
}

done();
