// file_upload with a path policy.
//
// The built-in attaches whatever absolute paths it is given. This replacement
// asks the native host to judge them first (credential files, folders, size;
// see host/native/media.js) and then hands the built-in the REAL paths the
// host judged, so a symlink swapped in between cannot change what is attached.
// When the host cannot be reached the upload is refused: fail closed.

import { buildUploadPolicy, globalSettings, parseHostRefusal, refusalResult } from "./upload-policy.js";

export function installFileUpload(familiar) {
  familiar.defineTool(
    "file_upload",
    async (args, meta) => {
      const core = familiar.core;
      const { tabId, paths, ref } = args || {};
      if (!(await core.isInGroup(tabId))) return familiar.text(`Tab ${tabId} is not in the MCP group.`);
      const pathsOk = Array.isArray(paths) && paths.length > 0 && paths.every((p) => typeof p === "string" && p.length > 0);
      if (!pathsOk) {
        return familiar.error("invalid_args", "Give 'paths' as a list of one or more absolute paths to files on this computer.");
      }
      const refOk = typeof ref === "string" && ref.length > 0;
      if (!refOk) {
        return familiar.error("invalid_args", "Give 'ref': the reference (from read_page or find) of the page's file input element.");
      }

      // Security settings come from the global config only, after the worker
      // has loaded it (a woken worker starts with defaults).
      try {
        await core.configHydrated;
      } catch {}
      // Dangerous bypass mode: the upload checks are off for this call.
      const settings = typeof familiar.isBypass === "function" && familiar.isBypass(meta) ? familiar.config(undefined, meta) : globalSettings(familiar);
      const policy = buildUploadPolicy(settings);

      let judged;
      try {
        judged = await core.askHost({ type: "familiar_check_upload", paths, policy });
      } catch (e) {
        const message = String((e && e.message) || e);
        const refusal = parseHostRefusal(message);
        if (refusal) return refusalResult(familiar, refusal);
        return familiar.error(
          "upload_path_denied",
          `Could not check the paths, so nothing was uploaded (${message}).`,
          "The native host must be running to check uploads: ask the user to run node host/doctor.js, then try again."
        );
      }
      const files = judged && Array.isArray(judged.files) ? judged.files : null;
      // One judged file per path, in the same order: anything else is not an answer about THESE paths.
      if (!files || files.length !== paths.length || !files.every((f, i) => f && f.path === paths[i] && typeof f.realPath === "string" && f.realPath)) {
        return familiar.error(
          "upload_path_denied",
          "The native host gave no usable answer about these paths, so nothing was uploaded.",
          "Update the native host (it may be older than the extension), then try again."
        );
      }
      const builtin = familiar.original("file_upload");
      if (!builtin) return familiar.error("not_supported", "The built-in file_upload is missing from this build.");
      return builtin({ ...args, paths: files.map((f) => f.realPath) }, meta);
    },
    "media"
  );
}
