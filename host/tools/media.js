// Media package: tool schemas.
//
// computer gains `scale` (addParams only: the permissions package extends the
// same tool). upload_image gains `coordinate` and loses the required `ref`.
// gif_creator gains `coordinate` and a watermark that is off by default. file_upload
// keeps its parameters and gets a description that states the path policy.

export const SCALE_DESCRIPTION =
  "For `screenshot` and `zoom` only. Shrinks the returned image by this factor, between 0.1 and 1: 1 (the default) keeps full size, " +
  "0.5 halves width and height and costs roughly a quarter of the tokens. Coordinates you send stay in the full-size frame " +
  "(every scaled screenshot reports it), never in the pixels of the smaller image.";

export const UPLOAD_IMAGE_DESCRIPTION =
  "Put an image you hold (a screenshot you took, or an image the user gave you) into a page, through a file input or by dropping it. " +
  "Point at the target in one of two ways: ref, which suits a specific element and also reaches hidden file inputs, " +
  "or coordinate, which drops onto a visible spot such as a Google Docs page. Use one of the two, never both. " +
  "Screenshot ids stop working a few minutes after capture.";

export const FILE_UPLOAD_DESCRIPTION =
  "Give a page's <input type=\"file\"> files that are already on this computer, named by absolute path. Pass the " +
  "input's ref (read_page and find list file inputs, hidden ones included). Clicking the input instead only opens " +
  "the operating system's file dialog, which you have no way to operate. Paths are allowed unless a rule refuses them: " +
  "credential-like files (.env, *.pem, *.key, SSH keys, anything under .ssh, files containing a private key) are " +
  "refused by default, and the combined size of one call is limited to 10 MB (setting upload_max_mb). " +
  "A refusal starts with Error [upload_path_denied] or Error [upload_too_large] and names the rule.";

export const GIF_DESCRIPTION =
  "Record browser actions (clicks, scrolls, navigation) in the tab's group and turn them into an animated GIF, with optional " +
  "overlays such as click markers, step captions, a progress bar and a watermark. Take a screenshot right after starting, so the " +
  "first frame shows where you began, and another right before stopping, so the last frame shows the result. Every export is " +
  "saved on this machine and the reply gives its path; in addition, pass 'coordinate' to drop the GIF onto a page element, or " +
  "'download: true' to save it through the browser as well.";

export function extendTools(api) {
  const { z } = api;

  api.addParams("computer", {
    scale: z.number().min(0.1).max(1).optional().describe(SCALE_DESCRIPTION)
  });

  api.patchTool("upload_image", (t) => ({
    ...t,
    description: UPLOAD_IMAGE_DESCRIPTION,
    paramShape: {
      // Keep whatever another module added before this one; the five below are replaced.
      ...t.paramShape,
      imageId: z.string().describe("Id of the image: a screenshot taken with the computer tool, or an image the user uploaded"),
      tabId: z.number().describe("Tab holding the target; the image ends up in this tab."),
      ref: z
        .string()
        .optional()
        .describe('Target element ref from read_page or find, such as "ref_1". Best for file inputs, hidden ones included, or for one particular element. Use ref or coordinate, not both.'),
      coordinate: z
        .array(z.number())
        .min(2)
        .max(2)
        .optional()
        .describe("Viewport point [x, y] to drop the image on, for visible drop targets such as a Google Docs page. Use ref or coordinate, not both."),
      filename: z.string().optional().describe('Name the uploaded file gets; "image.png" when left out')
    }
  }));

  api.setDescription("file_upload", FILE_UPLOAD_DESCRIPTION);

  api.patchTool("gif_creator", (t) => ({
    ...t,
    description: GIF_DESCRIPTION,
    paramShape: {
      ...t.paramShape,
      coordinate: z
        .array(z.number())
        .min(2)
        .max(2)
        .optional()
        .describe("Viewport coordinates [x, y] to drag and drop the exported GIF onto a page element. For 'export' action only."),
      options: z
        .object({
          showClickIndicators: z.boolean().optional().describe("Mark each click with an orange ring (default: true)"),
          showDragPaths: z.boolean().optional().describe("Draw a red arrow along each drag (default: true)"),
          showActionLabels: z.boolean().optional().describe("Caption each step in a dark label (default: true)"),
          showProgressBar: z.boolean().optional().describe("Run an orange bar along the bottom edge to show progress (default: true)"),
          showWatermark: z.boolean().optional().describe("Stamp a small 'Familiar' mark on the frames (default: false)"),
          quality: z.number().optional().describe("Encoder quality from 1 to 30: lower values look better and take longer to encode. Default: 10")
        })
        .optional()
        .describe(
          "Overlay and encoder settings for 'export': showClickIndicators, showDragPaths, showActionLabels and showProgressBar (booleans, true by default), showWatermark (boolean, false by default) and quality (1 to 30, default 10)."
        )
    }
  }));

  api.addTool({
    name: "downloads_list",
    description:
      "List the most recent downloads this session started so you can confirm a file was saved: id, file name, state (with the reason when it failed, or a warning the person has to answer), size and the final path on disk. " +
      "Source URLs are never returned. An action that starts a download already reports it in its own result. Only downloads this session's own actions started are listed, not the person's own.",
    paramShape: {
      limit: z.number().min(1).max(50).optional().describe("How many downloads to list, newest first (default 10, max 50).")
    }
  });
}

// export of a long recording decodes and encodes every frame; it registers more
// than the default 60 seconds (its own cut-off is 150 s, see gif-recorder.js).
export const timeouts = { gif_creator: 170000 };
