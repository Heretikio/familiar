// The debugger is never used on Familiar's own pages, whatever the settings.
//
// Those pages run with every chrome.* API: a script evaluated on the settings
// page could write the dangerous-bypass toggle to storage (turning bypass on
// for every session), read the saved API key or script any tab. The sessions
// gate refuses them while protect_own_pages is on; this checks the layer under
// it: with protect_own_pages off (the person's choice) javascript_tool and the
// other debugger tools still refuse an own page, including a tab that was
// attached while it showed another site and then navigated there.
//
// End to end through the REAL service worker (background.js).
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";

const OWN = "chrome-extension://familiar-test-extension-id/";

const w = await bootWorker({
  // The person turned protect_own_pages off on the settings page.
  local: { familiar_config_v1: { protect_own_pages: false } },
  tabs: [{ id: 1, windowId: 1, url: "https://mine.test/", title: "Mine", groupId: -1, active: true }]
});
const text = (r) => (r && r.content && r.content[0] && r.content[0].text) || (r && r.error) || "";

w.fromHost({ type: "client_joined", clientId: "1", session: "S1", sessionName: "one" });
const ctx = JSON.parse(text(await w.request("tabs_context_mcp", { createIfEmpty: true }, { clientId: "1", session: "S1", sessionName: "one" })).split("\n", 1)[0]);
const tabId = ctx.availableTabs[0].tabId;
const tab = () => w.chrome._state.tabs.get(tabId);

section("an ordinary page: javascript_tool runs");
{
  tab().url = "https://site.test/";
  const r = await w.request("javascript_tool", { tabId, text: "1+1" }, { clientId: "1", session: "S1" });
  ok(!/own pages/.test(text(r)) && w.chrome._names().includes("debugger.attach"), `attached and ran (${text(r).slice(0, 60)})`);
}

section("the same tab, now on the extension's settings page");
{
  tab().url = `${OWN}settings/index.html`;
  w.chrome._reset();
  const r = await w.request("javascript_tool", { tabId, text: "chrome.storage.local.set({familiar_bypass_v1:{on:true,at:Date.now()}})" }, { clientId: "1", session: "S1" });
  ok(/own pages cannot be driven through the debugger/.test(text(r)), `javascript_tool refused although protect_own_pages is off (${text(r).slice(0, 90)})`);
  ok(!w.chrome._calls.some((c) => c.name === "debugger.sendCommand" && c.args[1] === "Runtime.evaluate"), "no Runtime.evaluate was sent");
  ok(w.chrome.storage.local._data && !w.chrome.storage.local._data.familiar_bypass_v1, "the bypass toggle was not written");
  const shot = await w.request("computer", { action: "left_click", coordinate: [10, 10], tabId }, { clientId: "1", session: "S1" });
  ok(/own pages cannot be driven through the debugger/.test(text(shot)) && !w.chrome._calls.some((c) => c.name === "debugger.sendCommand"), "a click through the debugger is refused too");
}

section("a tab on its way to an own page");
{
  tab().url = "https://site.test/";
  tab().pendingUrl = `${OWN}settings/permissions.html`;
  w.chrome._reset();
  const r = await w.request("javascript_tool", { tabId, text: "1" }, { clientId: "1", session: "S1" });
  ok(/own pages cannot be driven through the debugger/.test(text(r)), "pendingUrl on an own page: refused");
  delete tab().pendingUrl;
}

done();
// The worker keeps timers running: leave once the checks are done.
process.exit(process.exitCode || 0);
