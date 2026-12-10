// computer screenshot with `scale`, and a zoom that really returns the region.
//
// The built-in screenshot always returns the full viewport, and its zoom
// returns the whole screenshot and leaves the cropping to the client. This
// wrapper (order 100, closest to the tool) leaves a full-size screenshot to the
// built-in and captures the other cases itself with Page.captureScreenshot and
// a clip. It acts on args.tabId directly, so it checks the tab group first, as
// the built-in would have.

import { readViewport, roundNum } from "./util.js";
import { checkPainting, nudgeRenderer, readViewportContent } from "./paint-check.js";

const STORE_LIMIT = 10;

/** An MCP image content block holding a JPEG. */
const jpegBlock = (data) => ({ type: "image", mimeType: "image/jpeg", data });

/** The scale a call asks for: its own argument, else the setting. Null when the argument is bad. */
export function effectiveScale(argScale, settingScale) {
  if (argScale !== undefined && argScale !== null) {
    const s = Number(argScale);
    if (typeof argScale !== "number" || !Number.isFinite(s) || s < 0.1 || s > 1) return null;
    return s;
  }
  const d = Number(settingScale);
  return Number.isFinite(d) && d >= 0.1 && d <= 1 ? d : 1;
}

/** A screenshot_<ms> id not yet in the store: the worker may have used this millisecond. */
export function freshScreenshotId(store, now = Date.now()) {
  let ms = now;
  while (store.has(`screenshot_${ms}`)) ms++;
  return `screenshot_${ms}`;
}

/** Store an image as the worker does, keeping only the newest 10. */
export function storeScreenshot(store, id, base64) {
  store.set(id, base64);
  const keys = Array.from(store.keys());
  while (keys.length > STORE_LIMIT) store.delete(keys.shift());
}

/** Problems with a zoom region against the viewport, or null. */
export function regionProblem(region, vw, vh) {
  if (!Array.isArray(region) || region.length !== 4 || !region.every((v) => typeof v === "number" && Number.isFinite(v))) {
    return "region must be [x0, y0, x1, y1] with four numbers";
  }
  const [x0, y0, x1, y1] = region;
  if (!(x0 < x1) || !(y0 < y1)) return "region needs x0 < x1 and y0 < y1";
  if (x0 < 0 || y0 < 0 || (vw && x1 > vw) || (vh && y1 > vh)) return `region must lie inside the ${vw}x${vh} viewport`;
  return null;
}

/**
 * Clip and output size for a zoom: a small region is enlarged up to at most
 * the viewport size (never more than 3x), then multiplied by the requested
 * scale. Clip scale is divided by the pixel ratio so output pixels are exact.
 * The region is in viewport pixels; the clip is in document pixels, so the
 * scroll position (px, py) is added to its origin.
 */
export function zoomPlan(region, vw, vh, dpr, scale, px = 0, py = 0) {
  const [x0, y0, x1, y1] = region;
  const rw = x1 - x0;
  const rh = y1 - y0;
  const enlarge = Math.max(1, Math.min(3, vw / rw, vh / rh));
  const s = enlarge * scale;
  return {
    clip: { x: px + x0, y: py + y0, width: rw, height: rh, scale: s / (dpr > 0 ? dpr : 1) },
    factor: s,
    width: Math.max(1, Math.round(rw * s)),
    height: Math.max(1, Math.round(rh * s))
  };
}

async function capture(core, tabId, clip, quality) {
  const res = await core.cdp(tabId, "Page.captureScreenshot", {
    format: "jpeg",
    quality,
    optimizeForSpeed: true,
    captureBeyondViewport: false,
    clip
  });
  if (!res || typeof res.data !== "string" || !res.data) throw new Error("the browser returned no image");
  return res.data;
}

async function saveNote(core, args, base64) {
  if (!args.save_to_disk) return "";
  try {
    const path = await core.saveShotFile(base64);
    return `\nSaved to disk: ${path}`;
  } catch (e) {
    return `\n(Unable to save to disk: ${(e && e.message) || e})`;
  }
}

function qualityOf(cfg) {
  const q = Math.round(Number(cfg.screenshot_quality));
  return Number.isFinite(q) && q >= 10 && q <= 90 ? q : 45;
}

export function installScreenshot(familiar) {
  familiar.wrapTools({
    id: "media-screenshot",
    order: 100,
    filter: (name) => name === "computer",
    wrap: (name, next) => async (args, meta) => {
      const action = args && args.action;
      if (action !== "screenshot" && action !== "zoom") return next(args, meta);
      const core = familiar.core;
      const tabId = args.tabId;
      const cfg = familiar.config(tabId);
      const scale = effectiveScale(args.scale, cfg.screenshot_scale);
      if (scale === null) return familiar.error("invalid_args", "scale must be a number from 0.1 to 1.");
      // Full-size screenshots stay with the built-in, untouched.
      if (action === "screenshot" && scale >= 1) return next(args, meta);

      if (!(await core.isInGroup(tabId))) return familiar.text(`Tab ${tabId} is not in the MCP group.`);
      if (action === "zoom") {
        const early = regionProblem(args.region, 0, 0);
        if (early) return familiar.error("invalid_args", early + ".", "Give region as [x0, y0, x1, y1] in viewport pixels, from a screenshot.");
      }

      await core.ensureAttached(tabId);
      let vp;
      try {
        vp = await readViewport(core, tabId);
      } catch (e) {
        return familiar.error("not_supported", `Could not read the viewport size: ${(e && e.message) || e}.`, "Take a screenshot without scale.");
      }
      const { vw, vh, dpr, px, py } = vp;
      const quality = qualityOf(cfg);

      // A flat capture of a page that has visible text: nudge once, capture
      // again. (Not for zoom: a small region can be flat on any page.)
      const painted = async (clip, shot) =>
        checkPainting(shot, {
          pageContent: () => readViewportContent(core.cdp, tabId),
          nudge: () => nudgeRenderer(core.cdp, tabId),
          recapture: () => capture(core, tabId, clip, quality)
        });

      if (action === "screenshot") {
        const clip = { x: px, y: py, width: vw, height: vh, scale: scale / dpr };
        const checked = await painted(clip, await capture(core, tabId, clip, quality));
        const base64 = checked.base64;
        const id = freshScreenshotId(core.screenshotStore);
        storeScreenshot(core.screenshotStore, id, base64);
        const w = Math.round(vw * scale);
        const h = Math.round(vh * scale);
        const note = await saveNote(core, args, base64);
        return {
          content: [
            {
              type: "text",
              text:
                `Successfully captured screenshot (${vw}x${vh} viewport, image scaled to ${w}x${h}, jpeg) - ID: ${id}. ` +
                `Coordinates for clicks are in the full ${vw}x${vh} frame: multiply a position in this image by ${roundNum(1 / scale)}.${note}${checked.note}`
            },
            jpegBlock(base64)
          ]
        };
      }

      const problem = regionProblem(args.region, vw, vh);
      if (problem) return familiar.error("invalid_args", problem + ".", `Give region as [x0, y0, x1, y1] inside the ${vw}x${vh} viewport.`);
      const plan = zoomPlan(args.region, vw, vh, dpr, scale, px, py);
      const base64 = await capture(core, tabId, plan.clip, quality);
      const note = await saveNote(core, args, base64);
      const [x0, y0, x1, y1] = args.region;
      return {
        content: [
          {
            type: "text",
            text:
              `Zoomed region [${x0}, ${y0}, ${x1}, ${y1}] (${roundNum(x1 - x0)}x${roundNum(y1 - y0)} of the ${vw}x${vh} viewport), ` +
              `returned at ${plan.width}x${plan.height} (${roundNum(plan.factor)}x), jpeg. ` +
              `Coordinates for clicks stay in the full ${vw}x${vh} frame: a point (px, py) in this image is (${x0} + px / ${roundNum(plan.factor)}, ${y0} + py / ${roundNum(plan.factor)}).${note}`
          },
          jpegBlock(base64)
        ]
      };
    }
  });
}
