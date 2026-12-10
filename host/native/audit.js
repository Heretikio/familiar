// Familiar: session audit, native-host side.
//
// The extension checkpoints an audit session to disk as
//   <configDir>/audits/<sessionId>/audit.json
// Small sessions arrive as one `save_audit` message (handled by native-host.js
// itself). A session too big for one native message (the browser caps a
// message from the extension at 64 MB) arrives as a run of
//   { type: "save_audit_chunk", session_id, save_id, index, last, data }
// messages, in order on the same port. The pieces are appended to a temporary
// file next to audit.json, which replaces audit.json when the piece marked
// `last` arrives. Joined, the pieces are exactly the pretty JSON save_audit
// would have written. No reply is sent.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let configDir = null;

/** Make an id from the extension exactly one path segment (same rule as native-host.js). */
export function oneSegment(value, fallback) {
  const s = String(value ?? "").replace(/[\/\\\0]/g, "_");
  if (!s || s === "." || s === "..") return fallback;
  return s.slice(0, 200);
}

function baseDir(ctx) {
  return (ctx && ctx.configDir) || configDir || process.env.FAMILIAR_CONFIG_DIR || path.join(os.homedir(), ".config", "familiar");
}

/** Folder an audit session is written to. */
export function auditFolder(dir, sessionId) {
  return path.join(dir, "audits", oneSegment(sessionId, "unknown"));
}

/**
 * Write a whole payload the way save_audit does. Exported so native-host.js
 * may reuse it; returns the file path.
 */
export function writeAuditPayload(dir, sessionId, payload) {
  const folder = auditFolder(dir, sessionId);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, "audit.json");
  fs.writeFileSync(file, JSON.stringify(payload ?? {}, null, 2), { mode: 0o600 });
  return file;
}

// folder -> { saveId, next, temp }
const inProgress = new Map();

function discard(folder) {
  const st = inProgress.get(folder);
  inProgress.delete(folder);
  if (st) {
    try {
      fs.rmSync(st.temp, { force: true });
    } catch {}
  }
}

/**
 * Handle one chunk. Returns "started", "appended", "written" or a reason it
 * was dropped (for tests). Never throws.
 */
export function handleChunk(msg, ctx) {
  let folder = null;
  try {
    folder = auditFolder(baseDir(ctx), msg.session_id);
    const saveId = oneSegment(msg.save_id, null);
    const data = typeof msg.data === "string" ? msg.data : null;
    if (!saveId || data === null || !Number.isInteger(msg.index) || msg.index < 0) {
      return "invalid";
    }
    let st = inProgress.get(folder);
    if (msg.index === 0) {
      // A new save replaces whatever earlier save was still incomplete.
      if (st) discard(folder);
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      st = { saveId, next: 0, temp: path.join(folder, `audit.json.part-${saveId}`) };
      fs.writeFileSync(st.temp, "", { mode: 0o600 });
      inProgress.set(folder, st);
    } else if (!st || st.saveId !== saveId || st.next !== msg.index) {
      // Missing start or a gap: the file would be corrupt, so give up on it.
      if (st && st.saveId === saveId) discard(folder);
      return "out-of-order";
    }
    fs.appendFileSync(st.temp, data, { mode: 0o600 });
    st.next++;
    if (msg.last === true) {
      fs.renameSync(st.temp, path.join(folder, "audit.json"));
      inProgress.delete(folder);
      return "written";
    }
    return msg.index === 0 ? "started" : "appended";
  } catch (e) {
    process.stderr.write(`[familiar] audit save failed: ${e && e.message}\n`);
    if (folder) discard(folder);
    return "error";
  }
}

export const handlers = {
  save_audit_chunk: (msg, ctx) => {
    handleChunk(msg, ctx);
  }
};

export function init(ctx) {
  configDir = (ctx && ctx.configDir) || null;
}
