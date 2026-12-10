// "Run shortcut" in the toolbar icon's right-click menu: one item per saved
// shortcut, run exactly like "Run now" on the settings page (detached, in its
// own session, result in the run history). Chrome shows at most 6 top-level
// items there, so the shortcuts sit in a submenu. A shortcut with an input
// that has no default cannot run from a menu: it is listed disabled.

export const MENU_PARENT = "familiar-shortcuts";
export const MENU_PREFIX = "familiar-shortcut-run:";
export const MENU_ALL = "familiar-shortcuts-all";
export const MENU_MAX = 20;

const oneLine = (s, max) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
};

/** Does the shortcut need an input nobody gave a default for? */
export function needsInputs(sc) {
  return (Array.isArray(sc && sc.inputs) ? sc.inputs : []).some((i) => i && (i.default === null || i.default === undefined));
}

/** Pure. The items to create, in order: [{ id, parentId?, title, enabled }]. */
export function menuItems(shortcuts) {
  const list = (Array.isArray(shortcuts) ? shortcuts : []).filter((s) => s && s.id && s.command);
  const items = [{ id: MENU_PARENT, title: "Run shortcut", enabled: true }];
  if (!list.length) {
    items.push({ id: `${MENU_PREFIX}none`, parentId: MENU_PARENT, title: "(no shortcuts saved yet)", enabled: false });
    return items;
  }
  for (const sc of list.slice(0, MENU_MAX)) {
    const desc = sc.description ? `: ${sc.description}` : "";
    const base = oneLine(`/${sc.command}${desc}`, 60);
    const blocked = needsInputs(sc);
    items.push({ id: MENU_PREFIX + sc.id, parentId: MENU_PARENT, title: blocked ? `${base} (needs inputs)` : base, enabled: !blocked });
  }
  if (list.length > MENU_MAX) items.push({ id: MENU_ALL, parentId: MENU_PARENT, title: "All shortcuts...", enabled: true });
  return items;
}

/**
 * Keep the submenu in step with the store. listShortcuts() -> shortcuts;
 * run(sc) runs one; openAll() opens the settings page. Returns { rebuild,
 * onClicked } (onClicked returns true for an item of this menu).
 */
export function makeShortcutMenu(chromeApi, { listShortcuts, run, openAll }) {
  let chain = Promise.resolve();
  const menus = () => chromeApi && chromeApi.contextMenus;

  const quiet = () => void (chromeApi.runtime && chromeApi.runtime.lastError);
  const call = (fn) =>
    new Promise((resolve) => {
      try {
        const p = fn(() => {
          quiet();
          resolve();
        });
        if (p && typeof p.then === "function") p.then(resolve, resolve);
      } catch {
        resolve();
      }
    });

  function rebuild() {
    chain = chain.then(async () => {
      const m = menus();
      if (!m || typeof m.create !== "function") return;
      let shortcuts = [];
      try {
        shortcuts = await listShortcuts();
      } catch {}
      // Removing the parent removes its items too.
      if (typeof m.remove === "function") await call((cb) => m.remove(MENU_PARENT, cb));
      for (const it of menuItems(shortcuts)) {
        const props = { id: it.id, title: it.title, contexts: ["action"], enabled: it.enabled };
        if (it.parentId) props.parentId = it.parentId;
        await call((cb) => m.create(props, cb));
      }
    }).catch(() => {});
    return chain;
  }

  async function onClicked(info) {
    const id = info && typeof info.menuItemId === "string" ? info.menuItemId : "";
    if (id === MENU_ALL) {
      openAll();
      return true;
    }
    if (!id.startsWith(MENU_PREFIX)) return false;
    const sc = (await listShortcuts()).find((s) => s.id === id.slice(MENU_PREFIX.length));
    if (sc && !needsInputs(sc)) run(sc);
    return true;
  }

  return { rebuild, onClicked };
}
