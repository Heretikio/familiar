// Downloads an action starts, reported in that action's result.
//
// A click or a script that starts a download used to return as if nothing
// happened, whether the file was saved, renamed because the name was taken,
// interrupted, or held by the browser as dangerous. The tracker below listens
// to chrome.downloads (Firefox: browser.downloads, the same events) and keeps
// what it saw, so:
//   - computer, javascript_tool, navigate, form_input and handle_dialog get a
//     line per download that started while they ran: id, state, final path;
//     a download still running is given a few seconds to finish;
//   - a download that started after the previous action had already answered
//     (the browser often reports it a moment later) is reported in the next
//     action's result, "since the last action";
//   - downloads_list shows id, state with the reason, danger, final path, and
//     also downloads the browser has dropped from its own list meanwhile.
//
// What the downloads API cannot show is a download the browser never started:
// a site that starts several downloads at once needs the person's permission
// ("download multiple files", the icon in the address bar), and until then no
// download exists. The notes say so instead of staying silent.

import { cleanLine, oneLine } from "./util.js";

export const DOWNLOAD_TOOLS = new Set(["computer", "javascript_tool", "navigate", "form_input", "handle_dialog"]);
const KEEP = 100;
const SETTLE_MS = 5000;

// DownloadItem.error values (Chrome and Firefox share them), in plain words.
const REASONS = {
  FILE_FAILED: "the file could not be written",
  FILE_ACCESS_DENIED: "no permission to write the file",
  FILE_NO_SPACE: "the disk is full",
  FILE_NAME_TOO_LONG: "the file name is too long",
  FILE_TOO_LARGE: "the file is too large",
  FILE_VIRUS_INFECTED: "a virus scanner removed it",
  FILE_TRANSIENT_ERROR: "a temporary file error",
  FILE_BLOCKED: "blocked by the browser or a policy",
  FILE_SECURITY_CHECK_FAILED: "the security check failed",
  FILE_TOO_SHORT: "the file was shorter than expected",
  FILE_HASH_MISMATCH: "the file did not match its checksum",
  FILE_SAME_AS_SOURCE: "the file would overwrite its own source",
  NETWORK_FAILED: "a network error",
  NETWORK_TIMEOUT: "the network timed out",
  NETWORK_DISCONNECTED: "the network went away",
  NETWORK_SERVER_DOWN: "the server is down",
  NETWORK_INVALID_REQUEST: "the address could not be downloaded (a blob: address the page released too early does this)",
  SERVER_FAILED: "the server failed",
  SERVER_NO_RANGE: "the server cannot resume",
  SERVER_BAD_CONTENT: "the server sent nothing usable",
  SERVER_UNAUTHORIZED: "the server refused (not signed in)",
  SERVER_CERT_PROBLEM: "a certificate problem",
  SERVER_FORBIDDEN: "the server refused (forbidden)",
  SERVER_UNREACHABLE: "the server could not be reached",
  SERVER_CONTENT_LENGTH_MISMATCH: "the server sent a different size than announced",
  SERVER_CROSS_ORIGIN_REDIRECT: "a cross-site redirect",
  USER_CANCELED: "cancelled (by the person or the browser)",
  USER_SHUTDOWN: "the browser closed",
  CRASH: "the browser crashed"
};

// danger values that mean "nothing to confirm".
const SAFE_DANGER = new Set(["", "safe", "accepted", "deepScannedSafe", "allowlistedByPolicy"]);

const baseName = (p) => String(p || "").split(/[/\\]/).pop();

/** Does a final file name look renamed by the browser to avoid an existing file ("name (1).csv", Firefox "name(1).csv")? */
export function looksRenamed(path) {
  return /\(\d+\)(\.[^./\\]+)?$/.test(baseName(path));
}

/** Copy the fields of a DownloadItem (or a delta's .current values) into a record. */
function absorb(rec, item) {
  for (const k of ["filename", "state", "error", "danger", "exists", "paused", "totalBytes", "bytesReceived", "fileSize", "mime"]) {
    if (item[k] !== undefined) rec[k] = item[k] && typeof item[k] === "object" && "current" in item[k] ? item[k].current : item[k];
  }
}

/** True while a download still needs something: it is running, or waits for the person (danger). */
export function pending(d) {
  return !!d && (d.state === "in_progress" || d.state === undefined) && !(d.paused === true) && SAFE_DANGER.has(String(d.danger || ""));
}

/** One download, in Familiar's words. The path is page-influenced: one line, quoted. */
export function describeDownload(d) {
  const id = `Download ${d.id}`;
  const path = d.filename ? oneLine(d.filename, 300) : null;
  const size = Number.isFinite(d.fileSize) && d.fileSize >= 0 ? d.fileSize : Number.isFinite(d.totalBytes) && d.totalBytes >= 0 ? d.totalBytes : null;
  if (d.state === "complete") {
    let s = `${id}: complete, saved as ${path || "(no file name reported)"}${size === null ? "" : ` (${size} bytes)`}.`;
    if (d.filename && looksRenamed(d.filename)) s += " The name ends in a number in brackets: the browser probably renamed it because a file with that name already existed.";
    if (d.exists === false) s += " The file is no longer on disk.";
    if (d.erased) s += " (The browser has removed it from its downloads list.)";
    return s;
  }
  if (d.state === "interrupted") {
    const code = cleanLine(d.error || "unknown", 40);
    const why = REASONS[d.error] ? `: ${REASONS[d.error]}` : "";
    return `${id}: failed (${code}${why}). Nothing was saved${path ? ` as ${path}` : ""}.`;
  }
  const danger = String(d.danger || "");
  if (!SAFE_DANGER.has(danger)) {
    return `${id}: held by the browser as possibly dangerous (danger: ${cleanLine(danger, 40)}); the person has to keep or discard it in the browser's downloads list${path ? `. File: ${path}` : ""}.`;
  }
  if (d.paused === true) return `${id}: paused${path ? `, to ${path}` : ""}.`;
  const got = Number.isFinite(d.bytesReceived) ? `${d.bytesReceived}${size !== null ? ` of ${size}` : ""} bytes` : "";
  return `${id}: still downloading${got ? ` (${got})` : ""}${path ? ` to ${path}` : ""}. Check again with downloads_list.`;
}

/**
 * The tracker. deps: { chrome, now, setTimeout, clearTimeout }.
 * Registers its listeners at once (Manifest V3 wants them at start-up).
 */
export function createDownloadTracker(deps = {}) {
  const chrome = deps.chrome || globalThis.chrome;
  const now = deps.now || (() => Date.now());
  const setT = deps.setTimeout || ((fn, ms) => setTimeout(fn, ms));
  const clearT = deps.clearTimeout || ((t) => clearTimeout(t));
  const seen = new Map(); // id -> record { id, seq, at, reported, ...fields }
  const waiters = new Set();
  let seq = 0;
  const api = chrome && chrome.downloads;
  const available = !!(api && api.onCreated && typeof api.onCreated.addListener === "function");

  function changed() {
    for (const w of Array.from(waiters)) w();
  }

  function onCreated(item) {
    if (!item || item.id === undefined) return;
    let rec = seen.get(item.id);
    if (!rec) {
      // Downloads Familiar starts itself (a GIF export) are not a page's doing.
      let own = false;
      try {
        own = !!item.byExtensionId && item.byExtensionId === chrome.runtime.id;
      } catch {}
      rec = { id: item.id, seq: ++seq, at: now(), reported: own, own };
      seen.set(item.id, rec);
      while (seen.size > KEEP) seen.delete(seen.keys().next().value);
    }
    absorb(rec, item);
    changed();
  }

  function onChanged(delta) {
    if (!delta || delta.id === undefined) return;
    const rec = seen.get(delta.id);
    if (!rec) return;
    absorb(rec, delta);
    changed();
  }

  function onErased(id) {
    const rec = seen.get(id);
    if (rec) rec.erased = true;
  }

  if (available) {
    try {
      api.onCreated.addListener(onCreated);
      if (api.onChanged) api.onChanged.addListener(onChanged);
      if (api.onErased) api.onErased.addListener(onErased);
    } catch {}
  }

  /** Where the sequence stands now: downloads after this mark are "new". */
  const mark = () => seq;

  /** Downloads seen after a mark, oldest first (not Familiar's own). */
  const since = (m) => Array.from(seen.values()).filter((d) => d.seq > m && !d.own);

  /** Downloads no action has reported yet that started before a mark, between two times. */
  const unreportedBefore = (m, from, to) => Array.from(seen.values()).filter((d) => !d.reported && !d.own && d.seq <= m && d.at >= from && d.at <= to);

  /** Wait (at most ms) until none of these downloads is still running. */
  function settle(list, ms) {
    if (!list.some(pending)) return Promise.resolve();
    return new Promise((resolve) => {
      let timer = null;
      const check = () => {
        if (list.some(pending)) return;
        waiters.delete(check);
        clearT(timer);
        resolve();
      };
      timer = setT(() => {
        waiters.delete(check);
        resolve();
      }, ms);
      waiters.add(check);
    });
  }

  /** Every download the tracker still holds, newest first. */
  const all = () => Array.from(seen.values()).sort((a, b) => b.seq - a.seq);

  return { available, now, mark, since, unreportedBefore, settle, all, onCreated, onChanged, onErased };
}

const BLOCKED_HINT =
  "If the page meant to start more downloads than these, the browser may be holding them: a site that starts several downloads needs the person's permission (the download icon in the address bar), and until then they do not exist for Familiar.";

/** The note for an action, or "". */
export function downloadNote(during, earlier) {
  const lines = [];
  if (earlier.length) {
    lines.push(`Since the last action, ${earlier.length === 1 ? "a download started" : `${earlier.length} downloads started`}:`);
    for (const d of earlier) lines.push(`- ${describeDownload(d)}`);
  }
  if (during.length) {
    lines.push(during.length === 1 ? "This action started a download:" : `This action started ${during.length} downloads:`);
    for (const d of during) lines.push(`- ${describeDownload(d)}`);
  }
  if (!lines.length) return "";
  lines.push(BLOCKED_HINT);
  return lines.join("\n");
}

/** downloads_list rows: id, file name, state (with the reason), size, final path. Never the source URL (it can carry tokens). */
export function formatDownloadList(items, limit) {
  const rows = (items || []).slice(0, limit).map((d) => {
    const name = baseName(d.filename) || "(no name yet)";
    const size = Number.isFinite(d.fileSize) && d.fileSize >= 0 ? d.fileSize : Number.isFinite(d.totalBytes) && d.totalBytes >= 0 ? d.totalBytes : null;
    let state = cleanLine(d.state || "unknown", 20);
    if (d.state === "interrupted" && d.error) state += ` (${cleanLine(d.error, 40)}${REASONS[d.error] ? `: ${REASONS[d.error]}` : ""})`;
    else if (d.error) state += ` (${cleanLine(d.error, 40)})`;
    const danger = String(d.danger || "");
    if (d.state === "in_progress" && !SAFE_DANGER.has(danger)) state = `held as possibly dangerous (danger: ${cleanLine(danger, 40)}), waiting for the person`;
    const extras = [];
    if (size !== null) extras.push(`${size} bytes`);
    if (d.state === "complete" && d.filename && looksRenamed(d.filename)) extras.push("renamed: the name was taken");
    if (d.exists === false) extras.push("no longer on disk");
    if (d.erased) extras.push("removed from the browser's list");
    const path = d.filename ? `, path ${oneLine(d.filename, 300)}` : "";
    return `- id ${d.id}: ${oneLine(name, 120)}: ${state}${extras.length ? `, ${extras.join(", ")}` : ""}${path}`;
  });
  if (!rows.length) return "No downloads found.";
  return `Most recent downloads (newest first):\n${rows.join("\n")}`;
}

/**
 * The browser's own list merged with what the tracker saw (downloads the
 * browser has erased meanwhile stay listed), newest first.
 */
export function mergeDownloads(fromBrowser, tracked) {
  const byId = new Map();
  for (const d of fromBrowser || []) byId.set(d.id, { ...d });
  for (const t of tracked || []) {
    if (byId.has(t.id)) continue;
    if (t.erased) byId.set(t.id, { ...t });
  }
  const order = (d) => {
    const t = Date.parse(d.startTime || "");
    return Number.isFinite(t) ? t : d.at || 0;
  };
  return Array.from(byId.values()).sort((a, b) => order(b) - order(a));
}

/** The session a download is filed under (the permissions gate's sessionKey). */
export function downloadSessionOf(meta) {
  const m = meta || {};
  if (m.session) return String(m.session);
  return m.clientId ? `client-${m.clientId}` : null;
}

// A download reported this long after the previous action answered is not
// taken for that action's doing (the person may have started it).
const LATE_MS = 10000;

/** The wrapper: report the downloads an action started. */
export function installDownloadReports(familiar, tracker, deps = {}) {
  const settleMs = deps.settleMs || SETTLE_MS;
  if (!tracker.available) return;
  // The previous wrapped action: when it started and when it answered.
  let lastStart = Infinity;
  let lastEnd = -Infinity;
  familiar.wrapTools({
    id: "media-downloads",
    order: 600,
    filter: (name) => DOWNLOAD_TOOLS.has(name),
    wrap: (name, next) => {
      if (familiar.isComposite(name)) return next;
      return async (args, meta) => {
        const before = tracker.mark();
        const startedAt = tracker.now();
        const prevStart = lastStart;
        const prevEnd = lastEnd;
        lastStart = startedAt;
        let result;
        try {
          result = await next(args, meta);
        } finally {
          lastEnd = tracker.now();
        }
        const earlier = tracker.unreportedBefore(before, prevStart, prevEnd + LATE_MS);
        const during = tracker.since(before);
        if (!earlier.length && !during.length) return result;
        await tracker.settle(during, settleMs);
        const who = downloadSessionOf(meta);
        for (const d of earlier.concat(during)) {
          d.reported = true;
          // downloads_list shows a session only the downloads reported to it.
          if (who) (d.sessions || (d.sessions = new Set())).add(who);
        }
        const note = downloadNote(during, earlier);
        const content = Array.isArray(result && result.content) ? result.content.slice() : [];
        content.push({ type: "text", text: note });
        return { ...result, content };
      };
    }
  });
}
