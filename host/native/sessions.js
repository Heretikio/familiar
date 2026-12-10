// Sessions package: the multi-browser tools, answered by the
// native host that owns the bridge (it is the only process that knows which
// browsers are attached). Schemas live in host/tools/sessions.js.
//
//   list_connected_browsers {}            every browser attached to this bridge
//   select_browser { deviceId }           route this client to one; also the default
//   switch_browser {}                     ask the person which browser to use
//
// ctx.bridge is provided by native-host.js.

import crypto from "node:crypto";

// How long switch_browser waits for a person to click "Use this browser".
// The MCP server's timeout for the tool is 110 s (host/tools/sessions.js).
const SWITCH_WAIT_MS = Number(process.env.FAMILIAR_SWITCH_WAIT_MS) > 0 ? Number(process.env.FAMILIAR_SWITCH_WAIT_MS) : 100000;

const text = (t) => ({ content: [{ type: "text", text: t }] });
const error = (code, message, hint) => ({
  content: [{ type: "text", text: `Error [${code}]: ${message}${hint ? `\nNext step: ${hint}` : ""}` }],
  isError: true
});

// Names come from browsers (a display name a person typed): one line, no quotes.
function clean(s, max = 60) {
  return String(s ?? "")
    .replace(/\s+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/"/g, "'")
    .trim()
    .slice(0, max);
}

export function describeBrowser(b) {
  return `- "${clean(b.name)}" (${clean(b.browser, 30)} on ${clean(b.platform, 30)}, extension ${clean(b.extensionVersion, 20)}) deviceId ${clean(b.deviceId, 80)}${b.inUse ? "  <- in use by this session" : ""}`;
}

export function formatBrowserList(browsers) {
  const json = JSON.stringify({ browsers });
  if (!browsers.length) return `${json}\n\nNo browser is connected.`;
  const numbered = browsers.some((b) => / \(profile \d+\)$/.test(String(b.name || "")));
  const hint = numbered
    ? '\nSome browsers share a name, so they are numbered "(profile 2)" and so on. The user can give each one its own name under "Browser name" on Familiar\'s Sessions settings page.'
    : "";
  return `${json}\n\n${browsers.length} browser(s) connected:\n${browsers.map(describeBrowser).join("\n")}${hint}`;
}

function bridgeOf(ctx) {
  if (!ctx || !ctx.bridge) throw new Error("this native host does not support several browsers");
  return ctx.bridge;
}

export const hostTools = {
  async list_connected_browsers(args, ctx) {
    const list = bridgeOf(ctx).list(ctx.clientId);
    let out = formatBrowserList(list);
    if (list.length > 1) out += "\nUse select_browser with a deviceId to choose one, or switch_browser to let the user pick.";
    return text(out);
  },

  async select_browser(args, ctx) {
    const bridge = bridgeOf(ctx);
    const deviceId = typeof args.deviceId === "string" ? args.deviceId.trim() : "";
    const list = bridge.list(ctx.clientId);
    if (!deviceId || !list.some((b) => b.deviceId === deviceId)) {
      const known = list.map((b) => `${b.deviceId} ("${clean(b.name)}")`).join(", ") || "none";
      return error(
        "browser_not_found",
        `No connected browser has deviceId "${clean(deviceId, 80)}". Connected: ${known}.`,
        "Call list_connected_browsers and pass one of its deviceId values."
      );
    }
    bridge.select(ctx.clientId, deviceId);
    const chosen = bridge.list(ctx.clientId).find((b) => b.deviceId === deviceId);
    return text(
      `Selected "${clean(chosen.name)}" (${deviceId}). This session's browser tools now run there, and it is the default for new sessions.\n` +
        "Call tabs_context_mcp next: tab ids belong to one browser."
    );
  },

  async switch_browser(args, ctx) {
    const bridge = bridgeOf(ctx);
    const list = bridge.list(ctx.clientId);
    if (list.length <= 1) {
      const only = list[0] ? `"${clean(list[0].name)}"` : "none";
      return text(
        `Only one browser is connected (${only}), so there is nothing to switch to. ` +
          "Another browser shows up in list_connected_browsers once it is running with the Familiar extension enabled (and install.sh was run for it); then call switch_browser again or select_browser with its deviceId."
      );
    }
    const requestId = crypto.randomUUID();
    const who = clean((ctx.client && (ctx.client.name || ctx.client.session)) || "an MCP session");
    // Each browser is told the name it goes by on the bridge, so its
    // "Use this browser?" window can say which one it is.
    if (typeof bridge.sendEach === "function") bridge.sendEach((b) => ({ type: "connect_request", requestId, sessionName: who, thisBrowser: b.name }));
    else bridge.sendAll({ type: "connect_request", requestId, sessionName: who });
    const deviceId = await bridge.waitForAccept(requestId, SWITCH_WAIT_MS);
    // Clear the prompt in every other browser.
    bridge.sendAll({ type: "connect_closed", requestId });
    if (!deviceId) {
      return text(
        `A small window titled "Use this browser?" opened in each of the ${list.length} connected browsers (with a notification where they show), but nobody chose one within ${Math.round(SWITCH_WAIT_MS / 1000)} s. The browsers:\n` +
          list.map(describeBrowser).join("\n") +
          "\nAsk the user which one to use, then call select_browser with its deviceId."
      );
    }
    bridge.select(ctx.clientId, deviceId);
    const chosen = bridge.list(ctx.clientId).find((b) => b.deviceId === deviceId) || { name: deviceId };
    return text(
      `The user chose "${clean(chosen.name)}" (${deviceId}) in the "Use this browser?" window that opened in each browser. This session's browser tools now run there.\n` +
        "Call tabs_context_mcp next: tab ids belong to one browser."
    );
  }
};
