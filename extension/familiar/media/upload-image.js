// upload_image: ref (the built-in) or coordinate (drop at a point), with ids
// that expire like the official ones.

import { dropFileAt } from "./drop.js";
import { asPoint, roundNum, imageBytesForName } from "./util.js";

/** Epoch ms in a screenshot_<ms> id, or null for any other id. */
export function screenshotIdTime(imageId) {
  const m = /^screenshot_(\d{10,})$/.exec(String(imageId || ""));
  return m ? Number(m[1]) : null;
}

/** Why an image id cannot be used, or null. */
export function imageIdProblem(imageId, store, ttlSeconds, now = Date.now()) {
  if (typeof imageId !== "string" || !imageId) return "imageId is missing";
  const t = screenshotIdTime(imageId);
  if (t !== null && now - t > ttlSeconds * 1000) {
    return `${imageId} expired: it is ${Math.round((now - t) / 1000)} s old and screenshot IDs last ${ttlSeconds} s (setting screenshot_ttl_s)`;
  }
  if (!store || !store.has(imageId)) return `${imageId} is no longer available (only the last 10 screenshots are kept)`;
  return null;
}

export function installUploadImage(familiar) {
  familiar.defineTool(
    "upload_image",
    async (args, meta) => {
      const core = familiar.core;
      const { imageId, tabId, ref, coordinate } = args || {};
      const filename = args && args.filename !== undefined ? args.filename : "image.png";
      if (!(await core.isInGroup(tabId))) return familiar.text(`Tab ${tabId} is not in the MCP group.`);

      const hasRef = ref !== undefined && ref !== null && ref !== "";
      const hasPoint = coordinate !== undefined && coordinate !== null;
      if (hasRef === hasPoint) {
        return familiar.error(
          "invalid_args",
          hasRef ? "Give either ref or coordinate, not both." : "upload_image needs ref or coordinate.",
          "Use ref for a file input (find it with read_page or find), or coordinate [x, y] to drop the image on a visible drop zone."
        );
      }
      if (hasRef && typeof ref !== "string") return familiar.error("invalid_args", "ref must be a string such as \"ref_3\".");
      const point = hasPoint ? asPoint(coordinate) : null;
      if (hasPoint && !point) return familiar.error("invalid_args", "coordinate must be [x, y] with two numbers.");
      if (typeof filename !== "string" || !filename) return familiar.error("invalid_args", "filename must be a non-empty string.");

      const ttl = familiar.config(tabId).screenshot_ttl_s;
      const problem = imageIdProblem(imageId, core.screenshotStore, ttl);
      if (problem) {
        return familiar.error("image_expired", `Image ${problem}.`, "Take a new screenshot with computer action screenshot and use its ID.");
      }

      if (hasRef) {
        const builtin = familiar.original("upload_image");
        if (!builtin) return familiar.error("not_supported", "The built-in upload_image is missing from this build.");
        const { coordinate: _drop, ...rest } = args;
        return builtin(rest, meta);
      }

      const image = await imageBytesForName(core.screenshotStore.get(imageId), filename);
      const base64 = image.base64;
      let tempPath;
      try {
        tempPath = await core.askHost({ type: "write_temp_file", dataUrl: base64, filename });
      } catch (e) {
        return familiar.error("not_supported", `Could not stage ${imageId} as a file: ${String((e && e.message) || e)}.`, "The native host must be running: ask the user to run node host/doctor.js.");
      }
      if (!tempPath || typeof tempPath !== "string") return familiar.error("not_supported", `Could not stage ${imageId} as a file.`);

      const [x, y] = point;
      let how;
      try {
        how = await dropFileAt(tabId, x, y, tempPath, { bytesBase64: base64, filename, mimeType: image.mimeType, core });
      } catch (e) {
        return familiar.error("not_supported", `Could not drop ${filename} at (${roundNum(x)}, ${roundNum(y)}): ${String((e && e.message) || e)}.`, "Pass ref with the page's <input type=file> instead; read_page and find list such inputs even when they are hidden.");
      }
      return familiar.text(
        `Dropped ${filename} (${imageId}) at (${roundNum(x)}, ${roundNum(y)}) via ${how.method}: ${how.detail}. ` +
          `Temp file: ${tempPath}. The page's reaction cannot be seen from here: take a screenshot to confirm it landed.`
      );
    },
    "media"
  );
}
