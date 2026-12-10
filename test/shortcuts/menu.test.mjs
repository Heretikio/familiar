// "Run shortcut" in the toolbar icon's right-click menu.
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { install } from "../../extension/familiar/shortcuts/index.js";
import { menuItems, MENU_PARENT, MENU_PREFIX, MENU_ALL, MENU_MAX } from "../../extension/familiar/shortcuts/menu.js";
import { RUNS_KEY } from "../../extension/familiar/shortcuts/history.js";

const tick = () => new Promise((r) => setImmediate(r));

section("the items");
{
  const none = menuItems([]);
  ok(none[0].id === MENU_PARENT && none[0].title === "Run shortcut" && none[1].enabled === false && /no shortcuts/.test(none[1].title), "no shortcuts: the submenu says so");
  const items = menuItems([
    { id: "sc_1", command: "hn", description: "open news.ycombinator.com and tell me the top story", inputs: [] },
    { id: "sc_2", command: "find", description: "search for a thing", inputs: [{ name: "q", default: null }] },
    { id: "sc_3", command: "price", description: "", inputs: [{ name: "item", default: "milk" }] }
  ]);
  ok(items.length === 4 && items.slice(1).every((i) => i.parentId === MENU_PARENT), "one item per shortcut, in a submenu");
  ok(items[1].title.startsWith("/hn: open news.ycombinator.com") && items[1].title.length <= 60 && items[1].enabled, `"/<command>: <description>", trimmed (${items[1].title})`);
  ok(items[2].enabled === false && /\(needs inputs\)$/.test(items[2].title), "an input without a default: disabled, marked (needs inputs)");
  ok(items[3].title === "/price" && items[3].enabled === true, "an input with a default can run");
  const many = menuItems(Array.from({ length: 25 }, (_, i) => ({ id: `sc_${i}`, command: `c${i}`, inputs: [] })));
  ok(many.length === 1 + MENU_MAX + 1 && many[many.length - 1].id === MENU_ALL && many[many.length - 1].title === "All shortcuts...", "more than 20: the first 20, then All shortcuts...");
}

section("installed: built from the store, rebuilt on changes, a click runs it");
{
  const w = makeWorld({ tabs: [{ id: 1, windowId: 1, url: "https://a.test/", groupId: -1, active: true }] });
  const sc = install(w.familiar, {});
  w.finalize();
  await sc.ready;
  await sc.shortcutMenu.rebuild();
  ok(w.chrome._state.menus.has(MENU_PARENT) && w.chrome._state.menus.get(MENU_PARENT).contexts.includes("action"), "the Run shortcut item is on the toolbar icon's menu");
  const saved = (await sc.store.saveShortcut({ command: "hn", description: "top story", prompt: "", steps: [{ name: "get_page_text", input: {} }], inputs: [], url: null, schedule: null, source: "manual" })).shortcut;
  for (let i = 0; i < 50 && !w.chrome._state.menus.has(MENU_PREFIX + saved.id); i++) await tick();
  await sc.shortcutMenu.rebuild();
  ok(w.chrome._state.menus.has(MENU_PREFIX + saved.id), "a saved shortcut appears after the store changes");
  w.chrome._events.contextMenuClicked._emit({ menuItemId: MENU_PREFIX + saved.id }, { id: 1 });
  let runs = [];
  for (let i = 0; i < 200 && !runs.length; i++) {
    await tick();
    runs = ((await w.chrome.storage.local.get(RUNS_KEY))[RUNS_KEY] || { runs: [] }).runs;
  }
  ok(runs.length >= 1 && runs[0].command === "hn" && runs[0].trigger === "menu", `clicking it runs the shortcut like Run now, recorded in the history (${JSON.stringify(runs[0] && { c: runs[0].command, t: runs[0].trigger })})`);
}

done();
