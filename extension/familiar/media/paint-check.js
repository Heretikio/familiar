// Screenshots of a page that stopped painting.
//
// A tab can stop producing new frames while it still has content (seen with
// a heavy page that only ever got synthetic scrolls in an unfocused window):
// every capture then comes back as one flat colour, usually black. This file
// notices that case and tells it apart from a page that really is dark or
// empty, by asking the page what it shows: a capture can only be "not
// painting" when the page has readable text in the viewport (text whose
// colour stands out from the page background) and no canvas, video or frame
// fills the middle of the screen.
//
// Recovery, at most once per capture and invisible to the person: focus
// emulation off and on again (a nudge that makes the renderer produce a
// frame), then two animation frames, then capture again. Nothing is
// reloaded; when the page still shows nothing the result says so.

/** Mean and spread of the luminance of a JPEG/PNG (base64), from a small sample. Null when it cannot be decoded here. */
export async function imageStats(base64, env = globalThis) {
  if (typeof env.createImageBitmap !== "function" || typeof env.OffscreenCanvas !== "function") return null;
  try {
    const bin = atob(String(base64 || ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const type = bytes[0] === 0x89 ? "image/png" : "image/jpeg";
    const bitmap = await env.createImageBitmap(new Blob([bytes], { type }));
    const size = 24;
    const canvas = new env.OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0, size, size);
    return statsOf(ctx.getImageData(0, 0, size, size).data);
  } catch {
    return null;
  }
}

/** { mean, sd } of the luminance (0 to 255) of RGBA pixel data. */
export function statsOf(data) {
  let n = 0;
  let sum = 0;
  let sq = 0;
  for (let i = 0; i + 3 < data.length; i += 4) {
    const l = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    n += 1;
    sum += l;
    sq += l * l;
  }
  if (!n) return null;
  const mean = sum / n;
  return { mean, sd: Math.sqrt(Math.max(0, sq / n - mean * mean)) };
}

/** "black", "blank" (flat white or near it) or null for an image with something in it. */
export function flatKind(stats) {
  if (!stats || stats.sd > 3) return null;
  if (stats.mean < 16) return "black";
  if (stats.mean > 240) return "blank";
  return null;
}

/**
 * Page script: what the viewport shows. Returns JSON with
 *   text   characters of visible text whose colour stands out from the page background
 *   media  true when a canvas, video, img, iframe or embed covers the middle of the viewport
 */
export const VIEWPORT_CONTENT_EXPR = `(() => {
  const lum = (c) => { const m = /rgba?\\(([^)]+)\\)/.exec(c || ""); if (!m) return null; const p = m[1].split(",").map(Number); if (p.length > 3 && p[3] === 0) return null; return 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]; };
  const bgOf = (el) => { for (let e = el; e; e = e.parentElement) { const l = lum(getComputedStyle(e).backgroundColor); if (l !== null) return l; } return 255; };
  const vw = innerWidth, vh = innerHeight;
  let text = 0, seen = 0;
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node && seen < 400; node = walker.nextNode()) {
    const s = (node.nodeValue || "").trim();
    if (!s) continue;
    seen += 1;
    const el = node.parentElement;
    if (!el) continue;
    range.selectNodeContents(node);
    const r = range.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw) continue;
    const st = getComputedStyle(el);
    if (st.visibility === "hidden" || Number(st.opacity) === 0) continue;
    const fg = lum(st.color);
    if (fg === null || Math.abs(fg - bgOf(el)) < 40) continue;
    text += s.length;
    if (text > 200) break;
  }
  const mid = document.elementFromPoint(vw / 2, vh / 2);
  const media = !!(mid && mid.closest && mid.closest("canvas, video, img, iframe, embed, object"));
  return JSON.stringify({ text, media });
})()`;

/** Does the page say it shows something the flat capture does not? */
export function pageHasVisibleContent(page) {
  return !!page && !page.media && Number(page.text) >= 20;
}

/**
 * Check a capture and recover once if the page stopped painting.
 * deps:
 *   stats(base64)        -> { mean, sd } | null   (imageStats by default)
 *   pageContent()        -> { text, media } | null
 *   nudge()              -> wake the renderer (focus emulation off/on, two frames)
 *   recapture()          -> base64
 * Returns { base64, note, recovered }.
 */
export async function checkPainting(base64, deps) {
  const stats = deps.stats || ((b) => imageStats(b));
  const kind = flatKind(await stats(base64));
  if (!kind) return { base64, note: "", recovered: false };
  let page = null;
  try {
    page = await deps.pageContent();
  } catch {}
  if (!pageHasVisibleContent(page)) return { base64, note: "", recovered: false };
  try {
    await deps.nudge();
  } catch {}
  let again = base64;
  try {
    again = (await deps.recapture()) || base64;
  } catch {}
  if (!flatKind(await stats(again))) return { base64: again, note: "", recovered: true };
  return {
    base64: again,
    recovered: false,
    note:
      `\nNote: this capture is ${kind === "black" ? "all black" : "blank"}, but the page has visible text: the page itself has stopped painting (this is not a capture fault). ` +
      "A reload of the tab usually fixes it (Familiar did not reload it)."
  };
}

/** The usual nudge through a core's cdp(): focus emulation off and on, then two animation frames. */
export async function nudgeRenderer(cdp, tabId) {
  try {
    await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: false });
  } catch {}
  try {
    await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
  } catch {}
  // Wait for two animation frames (at most 1.5 s), so a new frame is drawn.
  const twoFrames = {
    expression: "new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(() => r(1))); setTimeout(() => r(0), 1500); })",
    awaitPromise: true,
    returnByValue: true
  };
  try {
    await cdp(tabId, "Runtime.evaluate", twoFrames);
  } catch {}
}

/** The page content check through a core's cdp(). */
export async function readViewportContent(cdp, tabId) {
  const r = await cdp(tabId, "Runtime.evaluate", { expression: VIEWPORT_CONTENT_EXPR, returnByValue: true });
  const v = r && r.result && r.result.value;
  return typeof v === "string" ? JSON.parse(v) : null;
}
