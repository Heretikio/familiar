// Sessions package: tool schemas, timeouts, and the one tool
// that has to answer even when no browser is connected.
//
// The multi-browser tools are answered by the native host
// (host/native/sessions.js); browser_status and the tab tools by the
// extension (extension/familiar/sessions/). Every one needs its schema here, or an
// MCP client never sees it.

export function extendTools(api) {
  const z = api.z;

  api.patchTool("navigate", (t) => ({
    ...t,
    description:
      "Load a URL in a tab, or step back or forward through its history. Local, intranet and IP addresses open over http (localhost:3000, 10.0.0.50, my-server.lan); any other host without a scheme gets https. Without a known tab id you may leave tabId out: this session's tab group is used, and created when missing. When the page that loads is a captcha or bot check instead of the page asked for, the result says so and names the checkbox or button; nothing is clicked for you.",
    paramShape: {
      url: z
        .string()
        .describe(
          'Where to go, with or without a scheme (https:// is assumed, or http:// for local and intranet hosts). Pass "back" or "forward" to move through history instead.'
        ),
      tabId: z
        .number()
        .optional()
        .describe(
          "Tab to load the URL in; it has to be in this session's group. May be omitted for a URL navigation outside browser_batch: the first tab of this session's group is used and the tab list is returned. Required for back/forward and inside browser_batch."
        ),
      force: z
        .boolean()
        .optional()
        .describe('Discard a "Leave site?" prompt (unsaved changes on the page) and navigate anyway. Only after checking with the user.')
    }
  }));

  api.setDescription(
    "tabs_context_mcp",
    "List the tabs of THIS session's MCP tab group. Every MCP session has a group of its own; tabs of other sessions are not shown and cannot be used. Call this once before any other browser tool so you know which tabs exist. A session that has no group yet takes over an MCP group left behind by an earlier session. Begin each new conversation in a fresh tab made with tabs_create_mcp, and only work in a tab that already exists when the user asks for that."
  );
  api.setDescription(
    "tabs_create_mcp",
    "Open a blank tab in this session's MCP tab group, creating the group when needed. The new tab never takes focus. Call tabs_context_mcp at least once beforehand so you know which tabs already exist."
  );

  api.setDescription(
    "switch_browser",
    "Ask the user which connected browser to use for this session: every connected browser shows a 'Use this browser' prompt and the first one the user clicks is selected (waits up to 100 s). With only one browser connected it says so. To choose without asking, use list_connected_browsers and select_browser."
  );

  api.addTool({
    name: "list_connected_browsers",
    description:
      "List the browsers connected to this bridge (each running the Familiar extension), with the deviceId to pass to select_browser and which one this session uses.",
    paramShape: {}
  });

  api.addTool({
    name: "select_browser",
    description:
      "Run this session's browser tools in the browser with this deviceId (from list_connected_browsers). It also becomes the default for new sessions. Call tabs_context_mcp afterwards: tab ids belong to one browser.",
    paramShape: {
      deviceId: z.string().describe("The deviceId from list_connected_browsers.")
    }
  });

  api.addTool({
    name: "browser_status",
    description:
      "Short diagnostic report: browser and extension version, whether the native host is connected, this session's id, tab group and tabs, other sessions, installed modules, and any open JavaScript dialog. Use it when tools fail in a way you do not understand.",
    paramShape: {}
  });
}

export const timeouts = {
  // switch_browser waits up to 100 s for a person to click.
  switch_browser: 110000
};

export const localTools = {
  // Answered by the native host when one is there. When the bridge is down the
  // MCP server answers itself, so a model still gets the usual JSON shape
  // and a way forward instead of a bare connection error.
  async list_connected_browsers(args, ctx) {
    const r = await ctx.callExtension("list_connected_browsers", args || {});
    const first = (r && r.content && r.content[0] && r.content[0].text) || "";
    if (!first.startsWith("Error:")) return r;
    return ctx.textResult(
      `{"browsers":[]}\n\nNo browser is connected: the Familiar extension is not reachable through this bridge.\n` +
        "Check that a Chromium browser is running with the extension enabled, and run `node host/doctor.js` in the Familiar folder for a full check.\n" +
        `Details: ${first.replace(/^Error:\s*/, "")}`
    );
  }
};
