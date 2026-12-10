// Small pure helpers shared by the media package's files.

// Control, zero-width and bidi-override characters: removed from page text.
const CONTROL_RE = new RegExp("[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]", "g");

/**
 * A page- or model-controlled string made safe to print on one line: every
 * run of whitespace becomes one space, control characters go, " becomes ',
 * and it is cut to max characters with "...". Without quotes: see oneLine.
 */
export function cleanLine(str, max = 120) {
  let s = String(str === undefined || str === null ? "" : str);
  s = s.replace(CONTROL_RE, " ");
  s = s.replace(/\s+/g, " ").trim().replace(/"/g, "'");
  if (max > 3 && s.length > max) s = s.slice(0, max - 3) + "...";
  return s;
}

/** cleanLine, printed inside double quotes (R4). */
export function oneLine(str, max = 120) {
  return `"${cleanLine(str, max)}"`;
}

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

/** Uint8Array -> base64, in chunks so a large GIF does not overflow the stack. */
export function bytesToBase64(bytes) {
  if (typeof btoa !== "function") return Buffer.from(bytes).toString("base64");
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function base64ToBytes(b64) {
  const clean = String(b64 || "").replace(/^data:[^;]+;base64,/, "");
  if (typeof atob !== "function") return new Uint8Array(Buffer.from(clean, "base64"));
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Mime type of base64 image data, from its first bytes. */
export function sniffImageMime(b64) {
  const s = String(b64 || "");
  if (s.startsWith("/9j/")) return "image/jpeg";
  if (s.startsWith("iVBOR")) return "image/png";
  if (s.startsWith("R0lGOD")) return "image/gif";
  if (s.startsWith("UklGR")) return "image/webp";
  return "application/octet-stream";
}

const MIME_BY_EXTENSION = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };

/** The image type a file name promises by its extension, or null when it promises none we can make. */
export function imageMimeForName(filename) {
  const m = /\.([a-z0-9]+)$/i.exec(String(filename || ""));
  return m ? MIME_BY_EXTENSION[m[1].toLowerCase()] || null : null;
}

/**
 * Image bytes that match the file name: a screenshot is JPEG, so uploading it
 * as "shot.png" would hand the page JPEG bytes under a PNG name and type. The
 * image is re-encoded when the name asks for another format (png, jpg/jpeg,
 * webp) and the browser can do it; otherwise the bytes are kept as they are.
 * Returns { base64, mimeType, converted }.
 */
export async function imageBytesForName(data, filename, env = globalThis) {
  const s = String(data || "");
  const comma = s.indexOf(",");
  const raw = s.startsWith("data:") && comma !== -1 ? s.slice(comma + 1) : s;
  const have = sniffImageMime(raw);
  const want = imageMimeForName(filename);
  const keep = { base64: raw, mimeType: have, converted: false };
  if (!want || want === have || !have.startsWith("image/")) return keep;
  if (typeof env.createImageBitmap !== "function" || typeof env.OffscreenCanvas !== "function") return keep;
  try {
    const bitmap = await env.createImageBitmap(new Blob([base64ToBytes(raw)], { type: have }));
    const canvas = new env.OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    const blob = await canvas.convertToBlob({ type: want, quality: 0.92 });
    if (!blob || blob.type !== want) return keep;
    return { base64: bytesToBase64(new Uint8Array(await blob.arrayBuffer())), mimeType: want, converted: true };
  } catch {
    return keep;
  }
}

/** A coordinate pair of finite numbers, or null. */
export function asPoint(v) {
  if (!Array.isArray(v) || v.length !== 2) return null;
  const [x, y] = v.map(Number);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return [x, y];
}

/** Round to at most `digits` decimals, without trailing zeros. */
export function roundNum(v, digits = 3) {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/** Resolve after ms, unless the promise settles first. */
export function withDeadline(promise, ms, label = "operation") {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

// --- viewport ------------------------------------------------------------------
// Page.captureScreenshot reads its clip in DOCUMENT coordinates, also with
// captureBeyondViewport false (Playwright and Puppeteer both add the scroll
// position for a viewport-relative rectangle). A clip of { x: 0, y: 0 } is
// therefore the top of the page, not what is on screen, once the page has
// scrolled. So every capture of this package reads the scroll position with
// the viewport size and adds it to the clip origin.

/** Evaluated in the page: [innerWidth, innerHeight, devicePixelRatio, pageLeft, pageTop]. */
export const VIEWPORT_EXPR =
  "JSON.stringify((function(){var v=window.visualViewport;" +
  "return [innerWidth,innerHeight,devicePixelRatio,v?v.pageLeft:(window.scrollX||0),v?v.pageTop:(window.scrollY||0)]})())";

/** The Runtime.evaluate value of VIEWPORT_EXPR as { vw, vh, dpr, px, py }. Throws when there is no size. */
export function parseViewport(value) {
  const a = JSON.parse(value);
  const [vw, vh, dpr, px, py] = Array.isArray(a) ? a.map(Number) : [];
  if (!(vw > 0 && vh > 0)) throw new Error("the viewport has no size");
  return { vw, vh, dpr: dpr > 0 ? dpr : 1, px: Number.isFinite(px) ? px : 0, py: Number.isFinite(py) ? py : 0 };
}

/** Ask the page for its viewport. */
export async function readViewport(core, tabId) {
  const res = await core.cdp(tabId, "Runtime.evaluate", { expression: VIEWPORT_EXPR, returnByValue: true });
  const vp = parseViewport(res && res.result ? res.result.value : "null");
  // screenshot_scroll_offset false: every capture path (this package's and the
  // worker's own takeScreenshot) goes back to a clip origin of 0,0 together.
  let useScroll = true;
  try {
    useScroll = !(core.resolvedSettings && core.resolvedSettings().screenshot_scroll_offset === false);
  } catch {}
  return useScroll ? vp : { ...vp, px: 0, py: 0 };
}
