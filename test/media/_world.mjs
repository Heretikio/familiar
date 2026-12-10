// Test helpers for the media package: a makeWorld() with the media module
// installed, and a fake native host that answers with the REAL handlers from
// host/native/media.js against a temp config directory.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeWorld } from "../_harness.mjs";
import { install } from "../../extension/familiar/media/index.js";
import { handlers as hostHandlers } from "../../host/native/media.js";

export const IN = 1; // tab in the MCP group
export const OUT = 2; // tab outside it

export function tempDir(prefix = "familiar-media-") {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/**
 * A native(message) function for makeWorld that answers like the native host:
 * media messages go to the real handlers (ctx.configDir = configDir), and
 * write_temp_file writes under configDir/tmp like native-host.js does.
 */
export function fakeHost(configDir, { log = [] } = {}) {
  return async (msg) => {
    log.push(msg);
    if (msg.type === "write_temp_file") {
      const dir = path.join(configDir, "tmp");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${Date.now()}_${String(msg.filename || "upload.png").replace(/[^\w.-]/g, "_")}`);
      fs.writeFileSync(file, Buffer.from(String(msg.dataUrl || "").replace(/^data:[^;]+;base64,/, ""), "base64"));
      return file;
    }
    const h = hostHandlers[msg.type];
    if (!h) throw new Error("Native request timed out");
    let reply = null;
    h({ ...msg, id: "nr_test" }, { configDir, reply: (_m, payload) => (reply = payload) });
    if (!reply) throw new Error("no reply");
    if (reply.ok) return reply.result;
    throw new Error(String(reply.error));
  };
}

/** CDP calls the mock recorded, as [method, params, tabId]. */
export function cdpCalls(chrome) {
  return chrome._calls.filter((c) => c.name === "debugger.sendCommand").map((c) => [c.args[1], c.args[2], c.args[0].tabId]);
}

/** True when the mock recorded no debugger use at all for tabId. */
export function untouched(chrome, tabId) {
  return !chrome._calls.some((c) => (c.name === "debugger.attach" || c.name === "debugger.sendCommand") && c.args[0] && c.args[0].tabId === tabId);
}

/**
 * makeWorld + install(media) + finalize. options are makeWorld's, plus
 *   gif: options for the GIF recorder (frameStore, raster, now, yieldFn, exportBudgetMs)
 */
export function mediaWorld(options = {}) {
  const { gif, ...rest } = options;
  // These tests check the upload gates as the standard profile sets them;
  // the open profile (the default) is checked in settings.test.mjs.
  rest.config = { safety_profile: "standard", ...(rest.config || {}) };
  const w = makeWorld({
    tabs: [
      { id: IN, windowId: 1, url: "https://a.test/", title: "A", groupId: 10 },
      { id: OUT, windowId: 1, url: "https://bank.test/", title: "Bank", groupId: -1 }
    ],
    groups: [{ id: 10, title: "MCP" }],
    ...rest
  });
  install(w.familiar, { gif: gif || {} });
  w.finalize();
  return w;
}
