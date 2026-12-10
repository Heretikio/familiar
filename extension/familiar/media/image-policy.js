// Image result policy (wrapper order 650): with image_results "path" each
// image in a tool result is saved to disk and replaced by its path; with
// "omit" it is dropped. For models without vision and clients that cannot
// show images. "inline" (the default) leaves results alone.

/** Apply a mode to a result. save(base64) resolves to an absolute path. */
export async function applyImagePolicy(result, mode, save) {
  if (mode !== "path" && mode !== "omit") return result;
  if (!result || !Array.isArray(result.content) || !result.content.some((c) => c && c.type === "image")) return result;
  const content = [];
  for (const item of result.content) {
    if (!item || item.type !== "image") {
      content.push(item);
      continue;
    }
    if (mode === "omit") {
      content.push({ type: "text", text: "[image omitted: image_results is omit]" });
      continue;
    }
    try {
      const path = await save(item.data, item.mimeType);
      content.push({ type: "text", text: `Image saved: ${path}` });
    } catch (e) {
      content.push({ type: "text", text: `(image_results is path, but saving failed: ${(e && e.message) || e}; the image is kept inline)` });
      content.push(item);
    }
  }
  return { ...result, content };
}

export function installImagePolicy(familiar) {
  familiar.wrapTools({
    id: "media-image-policy",
    order: 650,
    filter: (name) => !familiar.isComposite(name),
    wrap: (name, next) => {
      if (familiar.isComposite(name)) return next;
      return async (args, meta) => {
        const result = await next(args, meta);
        const mode = familiar.config(args && args.tabId).image_results;
        if (mode !== "path" && mode !== "omit") return result;
        return applyImagePolicy(result, mode, (b64) => familiar.core.saveShotFile(b64));
      };
    }
  });
}
