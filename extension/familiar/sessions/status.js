// browser_status: one short report a weak model (or a person) can read to
// find out why something does not work: which browser, is the host there,
// which session am I, which tabs are mine, what is installed, is a dialog open.
// Under 1500 characters by construction.

import { oneLine } from "./url.js";

const MAX_CHARS = 1500;

export function installStatus(familiar, mgr, identity) {
  familiar.defineTool(
    "browser_status",
    async (args, meta) => {
      const chrome = globalThis.chrome;
      const core = familiar.core || {};
      const lines = [];
      let d = null;
      try {
        d = await identity.device();
      } catch {}
      let version = "";
      try {
        version = chrome.runtime.getManifest().version || "";
      } catch {}
      let build = "";
      try {
        const b = core.buildInfo ? await Promise.race([core.buildInfo, new Promise((r) => setTimeout(() => r(null), 2000))]) : null;
        if (b && b.build) build = ` build ${oneLine(b.build, 20)}`;
      } catch {}
      lines.push(`Browser: ${d ? d.browser : "unknown"} ("${d ? d.displayName : "?"}"), extension ${version || "?"}${build}, device ${d ? d.deviceId : "?"}`);
      lines.push(`Native host: ${core.nativePort ? "connected" : "NOT connected (run node host/doctor.js on this computer)"}`);

      const c = familiar.config();
      const r = mgr.recordFor(meta);
      const tabs = await mgr.sessionTabs(r);
      const who = r.session === "__shared__" ? "shared session" : `"${oneLine(r.name || "(no name)", 40)}" id ${oneLine(r.session, 60)}`;
      lines.push(`This session: ${who}`);
      if (typeof familiar.isBypass === "function" && familiar.isBypass(meta)) {
        lines.push(
          `  DANGEROUS BYPASS MODE is ON (${meta && meta.bypass === true ? "started with --dangerously-bypass" : "turned on for every session in the settings"}): any tab, no prompts, no safety gates; Familiar's own pages are still refused.`
        );
      }
      if (r.groupId === null) lines.push("  Group: none yet (tabs_context_mcp with createIfEmpty: true makes one)");
      else lines.push(`  Group ${r.groupId}${r.extraGroups.length ? ` (+${r.extraGroups.join(", ")})` : ""}, ${tabs.length} tab(s): ${tabs.map((t) => t.id).join(", ") || "none"}`);

      const others = mgr.list().filter((s) => s.session !== r.session && s.live && s.session !== "__shared__");
      const names = others.slice(0, 5).map((s) => `"${oneLine(s.name || s.session, 30)}"`);
      lines.push(`Other live sessions: ${others.length}${names.length ? ` (${names.join(", ")}${others.length > 5 ? ", ..." : ""})` : ""}`);
      lines.push(
        `Settings: isolation ${c.session_isolation}, cleanup ${c.session_tab_cleanup} after ${c.session_cleanup_grace_s}s, protect_own_pages ${c.protect_own_pages}, navigate_file_urls ${c.navigate_file_urls}`
      );

      const mods = typeof familiar.modules === "function" ? familiar.modules() : [];
      const okMods = mods.filter((x) => x.ok).map((x) => x.name);
      const bad = mods.filter((x) => !x.ok).map((x) => `${x.name} (${oneLine(x.error, 60)})`);
      lines.push(`Modules: ${okMods.join(", ") || "none"}${bad.length ? `; FAILED: ${bad.join(", ")}` : ""}`);

      const perm = familiar.getOverride("permissionSummary");
      if (perm) {
        try {
          const p = (await perm()) || {};
          lines.push(
            `Permissions: mode ${oneLine(p.mode, 20)}, site policy ${oneLine(p.sitePolicy, 30)}, pending ${Number(p.pending) || 0}` +
              (p.profile ? `, safety profile ${oneLine(p.profile, 20)}` : "")
          );
        } catch {}
      }

      const dialog = familiar.getOverride("dialogState");
      if (dialog) {
        for (const t of tabs) {
          try {
            const s = await dialog(t.id);
            if (s && s.type) lines.push(`Dialog open on tab ${t.id}: ${oneLine(s.type, 20)} "${oneLine(s.message, 120)}"`);
          } catch {}
        }
      }

      let text = lines.join("\n");
      if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS - 4) + "\n...";
      return familiar.text(text);
    },
    "sessions"
  );
}
