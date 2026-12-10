// Familiar fork, package media-uploads (slot: media).
//
// Uploads and capture, toward parity with the usual browser-agent tool set:
//   file_upload   path policy judged by the native host (credential files refused by default)
//   upload_image  ref or coordinate (drop at a point), screenshot ids expire
//   computer      screenshot `scale`, a zoom that returns only the region (wrapper, order 100)
//   gif_creator   a real recorder, encoder and exporter (capture wrapper, order 100)
//   image results inline, as file paths, or omitted (wrapper, order 650)
//   downloads_list  the most recent downloads: id, name, state with the reason, size, path
//   downloads       an action that starts a download says so: id, state, final path (downloads.js)
// See docs/guide/media.md.

import { registerSettings } from "./upload-policy.js";
import { installFileUpload } from "./file-upload.js";
import { installUploadImage } from "./upload-image.js";
import { installScreenshot } from "./screenshot.js";
import { installImagePolicy } from "./image-policy.js";
import { installGif } from "./gif-recorder.js";
import { createDownloadTracker, installDownloadReports, formatDownloadList, mergeDownloads, downloadSessionOf } from "./downloads.js";

/** downloads_list rows (kept under its old name for callers): see formatDownloadList. */
export const formatDownloads = formatDownloadList;

function installDownloadsList(familiar, tracker) {
  familiar.defineTool(
    "downloads_list",
    async (args, meta) => {
      const n = args && args.limit !== undefined ? Number(args.limit) : 10;
      if (!Number.isFinite(n) || n < 1 || n > 50) return familiar.error("invalid_args", "limit must be a number from 1 to 50.");
      const limit = Math.floor(n);
      if (typeof chrome === "undefined" || !chrome.downloads || typeof chrome.downloads.search !== "function") {
        return familiar.error("not_supported", "This browser has no downloads API.");
      }
      const tracked = tracker ? tracker.all() : [];
      // Outside dangerous bypass mode a session sees only the downloads its
      // own actions started (the tracker files each under the session it was
      // reported to), never the person's own download history or its paths.
      if (!familiar.isBypass(meta || {})) {
        const who = downloadSessionOf(meta);
        const mine = new Set(tracked.filter((d) => who && d.sessions && d.sessions.has(who)).map((d) => d.id));
        const items = mine.size ? await chrome.downloads.search({ limit: 200, orderBy: ["-startTime"] }) : [];
        const merged = mergeDownloads(items, tracked).filter((d) => mine.has(d.id));
        let text = merged.length ? formatDownloadList(merged, limit) : "No downloads started by this session's actions.";
        text += "\nOnly downloads this session's own actions started are listed; the person's own downloads and other sessions' are not.";
        return familiar.text(text);
      }
      const items = await chrome.downloads.search({ limit, orderBy: ["-startTime"] });
      const merged = mergeDownloads(items, tracked);
      let text = formatDownloadList(merged, limit);
      if (merged.length) {
        text +=
          "\nA download the browser never started (a site starting several at once needs the person's permission first) is not in this list.";
      }
      return familiar.text(text);
    },
    "media"
  );
}

export function install(familiar, options = {}) {
  registerSettings(familiar);
  installFileUpload(familiar);
  installUploadImage(familiar);
  // Same order (100) as the GIF capture wrapper: registered first, so the
  // capture wrapper sits outside it and sees the screenshot it returns.
  installScreenshot(familiar);
  installImagePolicy(familiar);
  installGif(familiar, options.gif || {});
  const tracker = createDownloadTracker({ chrome: typeof chrome === "undefined" ? undefined : chrome, ...(options.downloads || {}) });
  installDownloadReports(familiar, tracker, options.downloads || {});
  installDownloadsList(familiar, tracker);
  return { downloads: tracker };
}
