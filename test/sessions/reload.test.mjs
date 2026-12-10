// A reload of the extension empties storage.session. The snapshot in
// storage.local puts each session's tabs back: its group when the browser
// kept it, its tabs grouped again when the browser dropped the group, and a
// note in the next result for every tab that could not be put back.
import { ok, section, done } from "../_harness.mjs";
import { world, flush } from "./_setup.mjs";
import { SNAPSHOT_KEY, STORAGE_KEY } from "../../extension/familiar/sessions/groups.js";

const text = (r) => r.content.map((c) => c.text).join("\n");
const T0 = 1_000_000; // fakeClock's start

function snapshot(records, at = T0 - 5000) {
  return { [SNAPSHOT_KEY]: { version: 1, at, records } };
}

section("the snapshot follows the sessions' tabs");
{
  const w = world({ tabs: [], groups: [] });
  await w.mgr.ready;
  await w.callAs("navigate", { url: "https://a.test/" }, "S1", "orders");
  await flush();
  const snap = w.chrome.storage.local._data[SNAPSHOT_KEY];
  const rec = snap && snap.records.find((x) => x.session === "S1");
  ok(rec && rec.name === "orders" && rec.groups.length === 1 && rec.groups[0].tabs.length === 1, "storage.local holds the session, its group and its tab");
  ok(rec && rec.groups[0].tabs[0].url === "https://a.test/", `with the tab's page (${rec && rec.groups[0].tabs[0].url})`);
}

section("reload: the browser kept the group, the session gets it back");
{
  const w = world({
    tabs: [
      { id: 1, windowId: 1, url: "https://shop.test/orders", groupId: 10 },
      { id: 2, windowId: 1, url: "https://shop.test/a", groupId: 10 }
    ],
    groups: [{ id: 10, title: "Familiar: orders", color: "blue", windowId: 1 }],
    local: snapshot([
      {
        session: "S1",
        name: "orders",
        source: "mcp",
        groups: [{ id: 10, title: "Familiar: orders", windowId: 1, tabs: [{ id: 1, url: "https://shop.test/orders", windowId: 1 }, { id: 2, url: "https://shop.test/a", windowId: 1 }] }]
      }
    ])
  });
  await w.mgr.ready;
  const r = w.mgr.records.get("S1");
  ok(r && r.groupId === 10 && r.awaitJoinUntil > T0, "the record owns its group again and waits for its client");
  let res = await w.callAs("computer", { action: "screenshot", tabId: 1 }, "S2");
  ok(/belongs to another session \("orders"\)/.test(text(res)), "another session cannot take the group meanwhile");
  res = await w.callAs("computer", { action: "screenshot", tabId: 1 }, "S1", "orders");
  ok(!res.isError && !/reloaded/.test(text(res)), "the session itself works on, with no note (nothing was lost)");
  ok(w.calls("tabs.create").length === 0, "no blank tab was opened");
}

section("reload: the browser dropped the group, the tabs are grouped again");
{
  const w = world({
    tabs: [
      { id: 1, windowId: 1, url: "https://shop.test/orders#top", groupId: -1 },
      { id: 2, windowId: 1, url: "https://shop.test/a", groupId: -1 },
      { id: 4, windowId: 1, url: "https://shop.test/b", groupId: 20 },
      { id: 5, windowId: 1, url: "https://elsewhere.test/", groupId: -1 },
      { id: 9, windowId: 1, url: "https://mine.test/", groupId: -1 }
    ],
    groups: [{ id: 20, title: "My reading", color: "green", windowId: 1 }],
    local: snapshot([
      {
        session: "S1",
        name: "orders",
        source: "mcp",
        groups: [
          {
            id: 10,
            title: "Familiar: orders",
            windowId: 1,
            tabs: [
              { id: 1, url: "https://shop.test/orders", windowId: 1 },
              { id: 2, url: "https://shop.test/a", windowId: 1 },
              { id: 3, url: "https://shop.test/closed", windowId: 1 },
              { id: 4, url: "https://shop.test/b", windowId: 1 },
              { id: 5, url: "https://shop.test/c", windowId: 1 }
            ]
          }
        ]
      }
    ])
  });
  await w.mgr.ready;
  const r = w.mgr.records.get("S1");
  const g = r && w.group(r.groupId);
  ok(g && g.title === "Familiar: orders" && w.tab(1).groupId === r.groupId && w.tab(2).groupId === r.groupId, "tabs 1 and 2 (same page, same window) are in a new group with the session's title");
  ok(w.tab(4).groupId === 20 && w.tab(5).groupId === -1 && w.tab(9).groupId === -1, "a tab in the person's group, a tab on another page and an unrelated tab are left alone");
  let res = await w.callAs("computer", { action: "screenshot", tabId: 5 }, "S1", "orders");
  const t = text(res);
  ok(/^Tab 5 is not in the MCP group\./.test(t), "a dropped tab is still refused");
  ok(/Familiar was reloaded, and these 3 tabs of your group could not be put back/.test(t), `the first result names the dropped tabs (${t.split("\n")[1]})`);
  ok(/tab 3 \(https:\/\/shop\.test\/closed\): it was closed/.test(t) && /tab 4 \(.*\): it is in another group now/.test(t) && /tab 5 \(.*\): it shows another page now/.test(t), "each with its reason");
  ok(/Tabs 1, 2 are in your group again/.test(t), "and which tabs are back");
  res = await w.callAs("computer", { action: "screenshot", tabId: 1 }, "S1", "orders");
  ok(!res.isError && !/reloaded/.test(text(res)), "said once; the regrouped tab works");
  ok(w.calls("tabs.create").length === 0, "no blank tab was opened");
}

section("reload: nothing left to put back");
{
  const w = world({
    tabs: [{ id: 9, windowId: 1, url: "https://mine.test/", groupId: -1 }],
    groups: [],
    local: snapshot([{ session: "S1", name: null, source: "mcp", groups: [{ id: 10, title: "Familiar", windowId: 1, tabs: [{ id: 3, url: "https://shop.test/x", windowId: 1 }] }] }])
  });
  await w.mgr.ready;
  const res = await w.callAs("tabs_context_mcp", {}, "S1");
  ok(/tab 3 \(https:\/\/shop\.test\/x\): it was closed/.test(text(res)) && /No tab of your group was left/.test(text(res)), "the session hears what happened instead of a silent new tab");
}

section("reload: window_map (read by programs, not the agent) leaves the note for the agent");
{
  const w = world({
    tabs: [{ id: 9, windowId: 1, url: "https://mine.test/", groupId: -1 }],
    groups: [],
    local: snapshot([{ session: "S1", name: null, source: "mcp", groups: [{ id: 10, title: "Familiar", windowId: 1, tabs: [{ id: 3, url: "https://shop.test/x", windowId: 1 }] }] }])
  });
  await w.mgr.ready;
  const mac = await w.callAs("window_map", {}, "S1", null, { client: "familiar-mac" });
  ok(!mac.isError && mac.content.length === 1 && !/it was closed/.test(text(mac)), "window_map for Familiar for Mac answers its JSON alone");
  const res = await w.callAs("tabs_context_mcp", {}, "S1");
  ok(/tab 3 \(https:\/\/shop\.test\/x\): it was closed/.test(text(res)), "the agent's next call still gets the note");
}
{
  const w = world({
    tabs: [{ id: 9, windowId: 1, url: "https://mine.test/", groupId: -1 }],
    groups: [],
    local: snapshot([{ session: "S1", name: null, source: "mcp", groups: [{ id: 10, title: "Familiar", windowId: 1, tabs: [{ id: 3, url: "https://shop.test/x", windowId: 1 }] }] }])
  });
  await w.mgr.ready;
  const step = await w.callAs("tabs_context_mcp", {}, "S1", null, { client: "familiar-mac" });
  ok(/it was closed/.test(text(step)), "a tool step Familiar for Mac runs for the agent (its result goes back to the agent) still carries it");
}

section("a browser start or an old snapshot restores nothing");
{
  const w = world({
    tabs: [{ id: 1, windowId: 1, url: "https://shop.test/orders", groupId: -1 }],
    groups: [],
    local: snapshot([{ session: "S1", source: "mcp", groups: [{ id: 10, title: "Familiar", windowId: 1, tabs: [{ id: 1, url: "https://shop.test/orders", windowId: 1 }] }] }])
  });
  w.chrome.runtime.onStartup._emit();
  await w.mgr.ready;
  await flush();
  ok(!w.mgr.records.has("S1") && w.tab(1).groupId === -1, "runtime.onStartup: tab ids from the last run are not trusted");
}
{
  const w = world({
    tabs: [{ id: 1, windowId: 1, url: "https://shop.test/orders", groupId: -1 }],
    groups: [],
    local: snapshot([{ session: "S1", source: "mcp", groups: [{ id: 10, title: "Familiar", windowId: 1, tabs: [{ id: 1, url: "https://shop.test/orders", windowId: 1 }] }] }], T0 - 25 * 3600 * 1000)
  });
  await w.mgr.ready;
  ok(!w.mgr.records.has("S1") && w.tab(1).groupId === -1, "a snapshot older than a day is ignored");
}
{
  // An ordinary worker restart (storage.session kept): the records come from there.
  const w = world({
    tabs: [{ id: 1, windowId: 1, url: "https://shop.test/orders", groupId: -1 }],
    groups: [],
    session: { [STORAGE_KEY]: { version: 1, records: [] } },
    local: snapshot([{ session: "S1", source: "mcp", groups: [{ id: 10, title: "Familiar", windowId: 1, tabs: [{ id: 1, url: "https://shop.test/orders", windowId: 1 }] }] }])
  });
  await w.mgr.ready;
  ok(!w.mgr.records.has("S1") && w.tab(1).groupId === -1, "with session records present, the snapshot is not used");
}

done();
