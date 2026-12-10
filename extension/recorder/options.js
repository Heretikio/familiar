// The extension's options page: transcription key and endpoint, microphone
// grant, the list of recordings with a timeline viewer, and the host for the
// Audits pane (audits.js).
//
// Every element is built with createElement and textContent. Recorded data
// (page text, URLs, narration) never becomes markup.

import { validateOpenAiKey } from "./transcribe.js";
import { openDb, getAll } from "./db.js";
import { referenceText } from "./schema.js";
import { layoutTimeline, nearestFrame, hasViewport } from "./timeline.js";
import { addSaveAsShortcut } from "./save-as-shortcut.js";
import { wireTranscribeSettings, loadTranscribeConfig } from "./transcribe-settings.js";

const $ = (id) => document.getElementById(id);

/** Small element builder: h("div", { className: "x", onclick }, child, "text"). */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (k === "style") el.setAttribute("style", v);
    else if (k in el && k !== "list") el[k] = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) {
    if (c === undefined || c === null || c === false) continue;
    el.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
  return el;
}

function clearNode(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

function say(el, textValue, kind = "") {
  el.textContent = textValue;
  el.className = `status ${kind}`.trim();
}

const secs = (ms) => `${(Number(ms || 0) / 1000).toFixed(1)}s`;
const cut = (s, n) => {
  const t = String(s ?? "");
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};
function hostOf(url) {
  try {
    return new URL(String(url)).hostname || "-";
  } catch {
    return "-";
  }
}

// ---------------------------------------------------------------------------
// API key
// ---------------------------------------------------------------------------

function wireKey() {
  const input = $("key");
  const status = $("keyState");
  chrome.storage.local.get("openai_api_key").then((got) => {
    if (got && typeof got.openai_api_key === "string") input.value = got.openai_api_key;
  });
  $("keyToggle").addEventListener("click", () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    $("keyToggle").textContent = show ? "Hide key" : "Show key";
  });
  $("save").addEventListener("click", async () => {
    const key = input.value.trim();
    const button = $("save");
    button.disabled = true;
    say(status, "Checking with a short test transcription...");
    try {
      const v = await validateOpenAiKey(key, await loadTranscribeConfig());
      if (v.ok) {
        await chrome.storage.local.set({ openai_api_key: key });
        say(status, "Saved. Transcription works with this key.", "ok");
      } else {
        say(status, `Not saved: ${v.error}`, "err");
      }
    } catch (e) {
      say(status, `Not saved: ${e && e.message ? e.message : e}`, "err");
    } finally {
      button.disabled = false;
    }
  });
}

// ---------------------------------------------------------------------------
// Microphone
// ---------------------------------------------------------------------------

const MIC_HELP = "To allow it, open this extension's site settings (the icon at the left of the address bar on this page) and set Microphone to Allow, then press Allow microphone again.";

function showMicState(state) {
  const status = $("micState");
  if (state === "granted") say(status, "Allowed. Recordings will include your narration.", "ok");
  else if (state === "denied") say(status, `Blocked. ${MIC_HELP}`, "err");
  else say(status, "Not allowed yet. Press the button and accept the browser's prompt.");
}

async function wireMic() {
  try {
    const perm = await navigator.permissions.query({ name: "microphone" });
    showMicState(perm.state);
    perm.onchange = () => showMicState(perm.state);
  } catch {
    say($("micState"), "The permission state is unknown; press the button to check.");
  }
  $("micGrant").addEventListener("click", async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const tr of stream.getTracks()) tr.stop();
      say($("micState"), "Allowed. Recordings will include your narration.", "ok");
    } catch (e) {
      if (e && (e.name === "NotAllowedError" || e.name === "SecurityError")) say($("micState"), `Refused. ${MIC_HELP}`, "err");
      else say($("micState"), `The microphone could not start: ${e && e.name ? e.name + ": " : ""}${e && e.message ? e.message : e}`, "err");
    }
  });
}

// ---------------------------------------------------------------------------
// Tabs and the Audits pane
// ---------------------------------------------------------------------------

function selectTab(which) {
  const audits = which === "audits";
  $("tab-audits").setAttribute("aria-selected", String(audits));
  $("tab-recordings").setAttribute("aria-selected", String(!audits));
  $("pane-audits").hidden = !audits;
  $("pane-recordings").hidden = audits;
}

function wireTabs() {
  // audits.js may add its own listeners (refreshing its list); both only
  // set the same selection state, so the order does not matter.
  $("tab-audits").addEventListener("click", () => selectTab("audits"));
  $("tab-recordings").addEventListener("click", () => selectTab("recordings"));
}

// The viewer is recorder/audits.js (08-audit.md); the audit package's own
// viewer module is the fallback when that file is absent.
async function wireAudits() {
  try {
    let mod;
    try {
      mod = await import("./audits.js");
    } catch {
      mod = await import("../audit/viewer.js");
    }
    if (typeof mod.wireAuditTabs !== "function") throw new Error("wireAuditTabs is missing");
    mod.wireAuditTabs();
  } catch (e) {
    const list = $("auditList");
    if (list) {
      clearNode(list);
      list.appendChild(h("p", { className: "status err" }, `The audit viewer could not load: ${e && e.message ? e.message : e}`));
    }
  }
}

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------

function openModal(...content) {
  const body = $("modalBody");
  clearNode(body);
  for (const c of content.flat()) if (c) body.appendChild(c);
  $("modal").hidden = false;
}

function closeModal() {
  $("modal").hidden = true;
  clearNode($("modalBody"));
}

function wireModal() {
  for (const el of document.querySelectorAll("#modal [data-close]")) el.addEventListener("click", closeModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("modal").hidden) closeModal();
  });
}

function details(pairs) {
  const dl = h("dl");
  for (const [label, value] of pairs) {
    if (value === undefined || value === null || value === "") continue;
    const shown = typeof value === "string" || typeof value === "number" ? String(value) : JSON.stringify(value);
    dl.appendChild(h("dt", {}, label));
    dl.appendChild(h("dd", {}, shown));
  }
  return dl;
}

function rawJson(obj) {
  return h("details", { className: "raw" }, h("summary", {}, "Raw JSON"), h("pre", {}, JSON.stringify(obj, null, 2)));
}

// ---------------------------------------------------------------------------
// Frames with overlays
// ---------------------------------------------------------------------------

/**
 * A canvas showing a frame with marks drawn in viewport coordinates
 * (overlay: { dots: [[x,y]], line: [[x1,y1],[x2,y2]], path: [[x,y]...] }).
 * Without a viewport size the frame is shown plain.
 */
function frameView(frame, overlay = {}, maxWidth = 760) {
  if (!frame || !frame.dataUrl) return null;
  if (!hasViewport(frame)) return h("img", { src: frame.dataUrl, alt: "Nearest frame" });
  const scale = Math.min(maxWidth / frame.w, 3);
  const canvas = h("canvas", { width: Math.round(frame.w * scale), height: Math.round(frame.h * scale) });
  const img = new Image();
  img.onload = () => {
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    drawOverlay(ctx, overlay, canvas.width / frame.vw, canvas.height / frame.vh);
  };
  img.src = frame.dataUrl;
  return canvas;
}

function drawOverlay(ctx, overlay, sx, sy) {
  ctx.lineWidth = 2;
  ctx.strokeStyle = "#ef4444";
  ctx.fillStyle = "#ef4444";
  const P = ([x, y]) => [x * sx, y * sy];
  if (overlay.path && overlay.path.length) {
    ctx.beginPath();
    overlay.path.forEach((pt, i) => {
      const [x, y] = P(pt);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    const [ax, ay] = P(overlay.path[0]);
    const [bx, by] = P(overlay.path[overlay.path.length - 1]);
    ctx.fillStyle = "#16a34a";
    ctx.fillRect(ax - 4, ay - 4, 8, 8);
    ctx.fillStyle = "#ef4444";
    ctx.beginPath();
    ctx.arc(bx, by, 4, 0, Math.PI * 2);
    ctx.fill();
    if (overlay.labels) {
      ctx.font = "11px system-ui";
      ctx.fillText("start", ax + 6, ay - 6);
      ctx.fillText("end", bx + 6, by - 6);
    }
  }
  if (overlay.line) {
    const [a, b] = overlay.line.map(P);
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(b[0], b[1]);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(b[0], b[1], 5, 0, Math.PI * 2);
    ctx.fill();
  }
  for (const d of overlay.dots || []) {
    const [x, y] = P(d);
    ctx.beginPath();
    ctx.arc(x, y, 7, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x, y, 2, 0, Math.PI * 2);
    ctx.fill();
  }
}

// A path with no frame: scaled to fit its own bounding box.
function pathOnly(points, width = 480, height = 300) {
  const canvas = h("canvas", { width, height });
  const ctx = canvas.getContext("2d");
  if (!points.length) return canvas;
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const spanX = Math.max(1, Math.max(...xs) - minX);
  const spanY = Math.max(1, Math.max(...ys) - minY);
  const s = Math.min((width - 40) / spanX, (height - 40) / spanY);
  const map = (p) => [20 + (p.x - minX) * s, 20 + (p.y - minY) * s];
  drawOverlay(ctx, { path: points.map(map), labels: true }, 1, 1);
  return canvas;
}

// ---------------------------------------------------------------------------
// Timeline item details
// ---------------------------------------------------------------------------

function showBehavior(e, frames) {
  const input = (e.command && e.command.input) || {};
  const a = e.anchor || {};
  const flags = [e.suppressed ? "suppressed (Alt held, not delivered)" : "", e.inferred ? "inferred" : ""].filter(Boolean).join(", ");
  const frame = nearestFrame(frames, e.t);
  const overlay = {};
  if (Array.isArray(input.start_coordinate) && Array.isArray(input.coordinate)) overlay.line = [input.start_coordinate, input.coordinate];
  else if (Array.isArray(input.coordinate)) overlay.dots = [input.coordinate];
  openModal(
    h("h3", { style: "margin-top:0" }, `${e.action}${flags ? ` (${flags})` : ""}`),
    details([
      ["Time", secs(e.t)],
      ["Tab / frame", `${e.tab} / ${e.frame}`],
      ["Element", a.name],
      ["Role", a.role],
      ["Selector", a.selector],
      ["Text", a.text],
      ["Attributes", a.attrs],
      ["Ancestors", Array.isArray(a.path) ? a.path.join(" > ") : undefined],
      ["Command", e.command ? `${e.command.tool} ${JSON.stringify(input)}` : undefined],
      ["Coordinate", Array.isArray(input.coordinate) ? input.coordinate.join(", ") : undefined],
      ["Drag start", Array.isArray(input.start_coordinate) ? input.start_coordinate.join(", ") : undefined],
      ["Modifiers", input.modifiers],
      ["Text typed / key", input.text],
      ["URL", e.url || input.url],
      ["Scroll", input.scroll_direction ? `${input.scroll_direction} x${input.scroll_amount}` : undefined],
      ["Value", e.value],
      ["Effect", e.effect]
    ]),
    frame ? h("div", { className: "sub" }, `Nearest frame at ${secs(frame.t)}`) : null,
    frameView(frame, overlay),
    rawJson(e)
  );
}

function showGesture(g) {
  const frame = g.frame;
  const path = g.points.map((p) => [p.x, p.y]);
  openModal(
    h("h3", { style: "margin-top:0" }, "Cursor gesture"),
    details([
      ["From", secs(g.t0)],
      ["To", secs(g.t1)],
      ["Points", g.points.length]
    ]),
    hasViewport(frame) && frame.dataUrl ? frameView(frame, { path, labels: true }) : pathOnly(g.points)
  );
}

function showUtterance(u, frames) {
  const frame = nearestFrame(frames, u.t);
  openModal(
    h("h3", { style: "margin-top:0" }, "Narration"),
    details([
      ["From", secs(u.t)],
      ["To", secs(u.end)]
    ]),
    h("p", {}, u.text),
    frameView(frame),
    rawJson(u)
  );
}

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------

const LANE_LEFT = ["var(--rail)", "calc(var(--rail) + (100% - var(--rail)) / 3)", "calc(var(--rail) + 2 * (100% - var(--rail)) / 3)"];
const LANE_WIDTH = "calc((100% - var(--rail)) / 3 - 6px)";

function behaviorLabel(e) {
  const a = e.anchor || {};
  const target = cut(a.name || a.selector || (e.url ? hostOf(e.url) : ""), 32);
  return `${secs(e.t)} ${e.action}${e.suppressed ? " [alt]" : ""}${e.inferred ? " ~" : ""}${target ? " " + target : ""}`;
}

function gestureThumb(g, height) {
  const frame = g.frame;
  const canvas = h("canvas", { width: 240, height: height * 2 });
  const img = new Image();
  img.onload = () => {
    const ctx = canvas.getContext("2d");
    // Cover the block with the frame, keeping its aspect ratio.
    const s = Math.max(canvas.width / frame.w, canvas.height / frame.h);
    const dw = frame.w * s;
    const dh = frame.h * s;
    const ox = (canvas.width - dw) / 2;
    const oy = (canvas.height - dh) / 2;
    ctx.drawImage(img, ox, oy, dw, dh);
    ctx.save();
    ctx.translate(ox, oy);
    drawOverlay(ctx, { path: g.points.map((p) => [p.x, p.y]) }, dw / frame.vw, dh / frame.vh);
    ctx.restore();
  };
  img.src = frame.dataUrl;
  return canvas;
}

function renderTimeline(s) {
  const trace = s.trace || {};
  const frames = Array.isArray(s.images) ? s.images : [];
  const layout = layoutTimeline(trace, frames);
  const wrap = h("div");
  wrap.appendChild(h("div", { className: "tl-head" }, h("span", {}, "time"), h("span", {}, "actions"), h("span", {}, "cursor"), h("span", {}, "narration")));
  const tl = h("div", { className: "tl", style: `height:${layout.height}px` });
  for (const tick of layout.ticks) {
    tl.appendChild(h("div", { className: "grid", style: `top:${tick.top}px` }));
    tl.appendChild(h("div", { className: "tick", style: `top:${tick.top + 1}px` }, `${Math.round(tick.t / 1000)}s`));
  }
  for (const it of layout.items) {
    const pos = `top:${it.top}px;height:${it.height}px;left:${LANE_LEFT[it.lane]};width:${LANE_WIDTH}`;
    let el;
    if (it.kind === "behavior") {
      const e = it.data;
      const cls = ["item", "mark", e.inferred ? "inferred" : "", e.suppressed ? "suppressed" : ""].filter(Boolean).join(" ");
      el = h("button", { type: "button", className: cls, style: pos, title: behaviorLabel(e), onclick: () => showBehavior(e, frames) }, behaviorLabel(e));
    } else if (it.kind === "gesture") {
      const g = it.data;
      const framed = hasViewport(g.frame) && g.frame.dataUrl;
      const opacity = framed ? 1 : Math.min(1, 0.25 + g.points.length / 60);
      el = h("button", {
        type: "button",
        className: `item gesture${framed ? "" : " plain"}`,
        style: `${pos};opacity:${opacity.toFixed(2)}`,
        title: `Cursor ${secs(g.t0)} to ${secs(g.t1)}, ${g.points.length} points`,
        onclick: () => showGesture(g)
      });
      if (framed) el.appendChild(gestureThumb(g, it.height));
    } else {
      const u = it.data;
      el = h("button", { type: "button", className: "item utter", style: pos, title: `${secs(u.t)} to ${secs(u.end)}`, onclick: () => showUtterance(u, frames) }, u.text);
    }
    tl.appendChild(el);
  }
  wrap.appendChild(tl);
  return wrap;
}

// ---------------------------------------------------------------------------
// Recording list
// ---------------------------------------------------------------------------

function statusParts(status) {
  const st = String(status || "pending");
  if (st === "pending") return { kind: "pending", reason: "transcription had not finished when this record was last written (it may have been interrupted)" };
  const m = /^(failed|partial):\s*(.*)$/s.exec(st);
  return m ? { kind: m[1], reason: m[2] } : { kind: st, reason: "" };
}

function copyButton(s) {
  const status = s.transcriptStatus || (s.trace && s.trace.transcript_status) || "pending";
  const btn = h("button", {
    type: "button",
    className: "copy-ref sec",
    dataset: { id: s.recording_id, path: s.path || "", status },
    title: "Copy a paragraph that points a coding agent at this recording"
  }, "Copy reference");
  btn.addEventListener("click", async () => {
    const textValue = referenceText({ path: btn.dataset.path || null, transcriptStatus: btn.dataset.status, recordingId: btn.dataset.id });
    try {
      await navigator.clipboard.writeText(textValue);
      btn.textContent = "Copied";
    } catch {
      btn.textContent = "Copy failed";
    }
    setTimeout(() => (btn.textContent = "Copy reference"), 1500);
  });
  return btn;
}

function sessionElement(s) {
  const trace = s.trace || {};
  const utterances = Array.isArray(trace.cognitive) ? trace.cognitive : [];
  const frames = Array.isArray(s.images) ? s.images.length : 0;
  const seconds = s.ended_at && s.started_at ? Math.round((s.ended_at - s.started_at) / 1000) : 0;
  const when = s.started_at ? new Date(s.started_at).toLocaleString() : "";
  const meta = [
    hostOf(s.url0),
    `${seconds}s`,
    `${s.events ?? (trace.behavior || []).length} events`,
    `${s.utterances ?? utterances.length} utterances`,
    frames ? `${frames} frames` : "",
    when
  ].filter(Boolean).join(" · ");
  const said = utterances.slice(0, 2).map((u) => u.text).join(" ");

  const summary = h("summary", {}, h("span", { className: "rid" }, s.recording_id), h("span", { className: "meta" }, meta), said ? h("span", { className: "said" }, `"${cut(said, 160)}"`) : null);

  const body = h("div", { className: "body" });
  const status = s.transcriptStatus || trace.transcript_status || "pending";
  if (status !== "ok") {
    const { kind, reason } = statusParts(status);
    body.appendChild(
      h("div", { className: "warnbox" }, `Narration ${kind}${reason ? `: ${reason}` : ""}. The recorded audio is kept in the bundle's audio/ folder${s.path ? "" : " (once written to disk)"}.`)
    );
  }
  body.appendChild(h("div", { className: "pathrow" }, s.path ? h("code", {}, s.path) : h("span", { className: "sub" }, "Not written to disk (was the native host connected?)."), copyButton(s)));
  if (s.audio instanceof Blob && s.audio.size) body.appendChild(h("audio", { controls: true, preload: "none", src: URL.createObjectURL(s.audio) }));
  else body.appendChild(h("p", { className: "sub" }, "No audio was stored for this recording."));
  body.appendChild(renderTimeline(s));
  body.appendChild(rawJson(trace));

  return h("details", { className: "sess" }, summary, body);
}

async function loadSessions() {
  const box = $("sessions");
  let rows = [];
  try {
    const d = await openDb();
    rows = await getAll(d, "sessions");
  } catch (e) {
    clearNode(box);
    box.appendChild(h("p", { className: "status err" }, `Could not read recordings: ${e && e.message ? e.message : e}`));
    return;
  }
  if (!rows.length) return;
  rows.sort((a, b) => (b.started_at || 0) - (a.started_at || 0));
  clearNode(box);
  for (const s of rows) {
    const el = sessionElement(s);
    box.appendChild(el);
    addSaveAsShortcut(el, s);
  }
}

// ---------------------------------------------------------------------------

wireKey();
wireMic();
wireTabs();
wireModal();
selectTab("recordings");
wireAudits();
loadSessions();

// Transcription endpoint: see transcribe-settings.js.
wireTranscribeSettings();
