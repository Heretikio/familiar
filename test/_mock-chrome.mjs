// An in-memory stand-in for the chrome.* extension API, for node tests.
//
// It models the parts of the API the Familiar modules use: storage (with change
// events), tabs, tab groups, windows, the debugger, alarms, notifications,
// downloads, the side panel, context menus, runtime messaging and ports.
// Every call is appended to chrome._calls as { name, args } so a test can
// assert on what was (and was not) asked of the browser.
//
// Shared by every work package. Do not edit it from a package branch: pass
// overrides to mockChrome({ ... }) or patch the returned object in your test.

export function makeEvent() {
  const listeners = new Set();
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    hasListener: (fn) => listeners.has(fn),
    hasListeners: () => listeners.size > 0,
    /** Fire the event; returns what each listener returned. */
    _emit: (...args) => Array.from(listeners).map((fn) => fn(...args)),
    _listeners: listeners
  };
}

function makeStorageArea(areaName, onChanged, initial = {}) {
  const data = { ...initial };
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  return {
    _data: data,
    async get(keys) {
      if (keys === undefined || keys === null) return clone(data);
      if (typeof keys === "string") return data[keys] === undefined ? {} : { [keys]: clone(data[keys]) };
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) if (data[k] !== undefined) out[k] = clone(data[k]);
        return out;
      }
      const out = {};
      for (const [k, def] of Object.entries(keys)) out[k] = data[k] === undefined ? def : clone(data[k]);
      return out;
    },
    async set(items) {
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: clone(data[k]), newValue: clone(v) };
        data[k] = clone(v);
      }
      onChanged._emit(changes, areaName);
    },
    async remove(keys) {
      const changes = {};
      for (const k of [].concat(keys)) {
        if (data[k] === undefined) continue;
        changes[k] = { oldValue: clone(data[k]) };
        delete data[k];
      }
      if (Object.keys(changes).length) onChanged._emit(changes, areaName);
    },
    async clear() {
      const changes = {};
      for (const k of Object.keys(data)) {
        changes[k] = { oldValue: clone(data[k]) };
        delete data[k];
      }
      if (Object.keys(changes).length) onChanged._emit(changes, areaName);
    }
  };
}

/**
 * Build a fake chrome object.
 *
 * options:
 *   tabs:      initial tabs, e.g. [{ id: 1, windowId: 1, url: "https://a.test/", groupId: -1 }]
 *   groups:    initial tab groups, e.g. [{ id: 10, title: "MCP", color: "blue", windowId: 1 }]
 *   local / session: initial storage contents
 *   cdp:       (tabId, method, params) => result, the debugger's sendCommand
 *   onTabMessage: (tabId, message) => response, for chrome.tabs.sendMessage
 */
export function mockChrome(options = {}) {
  const calls = [];
  const rec = (name, ...args) => calls.push({ name, args });

  let nextTabId = 1000;
  let nextWindowId = 100;
  let nextGroupId = 500;
  const tabs = new Map();
  const groups = new Map();
  const windows = new Map();
  for (const t of options.tabs || []) {
    tabs.set(t.id, { windowId: 1, url: "about:blank", title: "", active: false, status: "complete", groupId: -1, ...t });
  }
  for (const g of options.groups || []) groups.set(g.id, { title: "", color: "grey", collapsed: false, windowId: 1, ...g });
  for (const t of tabs.values()) if (!windows.has(t.windowId)) windows.set(t.windowId, { id: t.windowId, focused: false, state: "normal", type: "normal" });

  const storageChanged = makeEvent();
  const events = {
    tabsRemoved: makeEvent(), tabsUpdated: makeEvent(), tabsCreated: makeEvent(), tabsActivated: makeEvent(),
    groupRemoved: makeEvent(), groupUpdated: makeEvent(), windowRemoved: makeEvent(),
    runtimeMessage: makeEvent(), runtimeConnect: makeEvent(), runtimeInstalled: makeEvent(), runtimeStartup: makeEvent(),
    debuggerEvent: makeEvent(), debuggerDetach: makeEvent(),
    alarm: makeEvent(), notificationClicked: makeEvent(), notificationButton: makeEvent(), notificationClosed: makeEvent(),
    downloadChanged: makeEvent(), contextMenuClicked: makeEvent(), command: makeEvent(), actionClicked: makeEvent()
  };

  const alarms = new Map();
  const notifications = new Map();
  const downloads = [];
  const menus = new Map();
  const attached = new Set();

  const matchTab = (t, q) =>
    Object.entries(q || {}).every(([k, v]) => {
      if (v === undefined) return true;
      if (k === "lastFocusedWindow" || k === "currentWindow") return true;
      if (k === "url") return [].concat(v).some((u) => String(t.url).startsWith(String(u).replace(/\*$/, "")));
      return t[k] === v;
    });

  const chrome = {
    _calls: calls,
    _events: events,
    _state: { tabs, groups, windows, alarms, notifications, downloads, menus, attached },
    /** Names of the calls made so far, in order. */
    _names: () => calls.map((c) => c.name),
    _reset: () => {
      calls.length = 0;
    },

    runtime: {
      id: "familiar-test-extension-id",
      lastError: undefined,
      getURL: (p) => `chrome-extension://familiar-test-extension-id/${String(p).replace(/^\//, "")}`,
      getManifest: () => ({ manifest_version: 3, name: "Familiar", version: "0.0.0-test" }),
      onMessage: events.runtimeMessage,
      onConnect: events.runtimeConnect,
      onInstalled: events.runtimeInstalled,
      onStartup: events.runtimeStartup,
      /** Delivers to onMessage listeners; resolves with the first response. */
      sendMessage(message) {
        rec("runtime.sendMessage", message);
        return new Promise((resolve) => {
          let settled = false;
          const sendResponse = (r) => {
            if (!settled) {
              settled = true;
              resolve(r);
            }
          };
          let async = false;
          for (const fn of Array.from(events.runtimeMessage._listeners)) {
            const r = fn(message, { id: chrome.runtime.id }, sendResponse);
            if (r === true) async = true;
            else if (r && typeof r.then === "function") {
              async = true;
              r.then(sendResponse, () => sendResponse(undefined));
            }
          }
          if (!async) sendResponse(undefined);
        });
      },
      /** Opens a port and hands the other end to onConnect listeners. */
      connect(info = {}) {
        rec("runtime.connect", info);
        const mk = () => ({ name: info.name || "", onMessage: makeEvent(), onDisconnect: makeEvent(), sender: { id: chrome.runtime.id } });
        const a = mk();
        const b = mk();
        a.postMessage = (m) => queueMicrotask(() => b.onMessage._emit(m, b));
        b.postMessage = (m) => queueMicrotask(() => a.onMessage._emit(m, a));
        a.disconnect = () => queueMicrotask(() => b.onDisconnect._emit(b));
        b.disconnect = () => queueMicrotask(() => a.onDisconnect._emit(a));
        events.runtimeConnect._emit(b);
        return a;
      },
      connectNative(name) {
        rec("runtime.connectNative", name);
        const port = { name, onMessage: makeEvent(), onDisconnect: makeEvent(), _posted: [] };
        port.postMessage = (m) => port._posted.push(m);
        port.disconnect = () => {};
        return port;
      },
      openOptionsPage: async () => rec("runtime.openOptionsPage")
    },

    storage: {
      onChanged: storageChanged,
      local: makeStorageArea("local", storageChanged, options.local),
      session: makeStorageArea("session", storageChanged, options.session)
    },

    tabs: {
      TAB_ID_NONE: -1,
      onRemoved: events.tabsRemoved,
      onUpdated: events.tabsUpdated,
      onCreated: events.tabsCreated,
      onActivated: events.tabsActivated,
      async create(props = {}) {
        rec("tabs.create", props);
        const windowId = props.windowId ?? (windows.keys().next().value ?? 1);
        if (!windows.has(windowId)) windows.set(windowId, { id: windowId, focused: false, state: "normal", type: "normal" });
        const tab = { id: nextTabId++, windowId, url: props.url || "about:blank", title: "", active: props.active !== false, status: "complete", groupId: -1 };
        tabs.set(tab.id, tab);
        events.tabsCreated._emit({ ...tab });
        return { ...tab };
      },
      async get(tabId) {
        rec("tabs.get", tabId);
        const t = tabs.get(tabId);
        if (!t) throw new Error(`No tab with id: ${tabId}.`);
        return { ...t };
      },
      async query(q = {}) {
        rec("tabs.query", q);
        return Array.from(tabs.values()).filter((t) => matchTab(t, q)).map((t) => ({ ...t }));
      },
      async update(tabId, props = {}) {
        rec("tabs.update", tabId, props);
        const t = tabs.get(tabId);
        if (!t) throw new Error(`No tab with id: ${tabId}.`);
        Object.assign(t, props);
        if (props.url) events.tabsUpdated._emit(tabId, { url: props.url, status: "complete" }, { ...t });
        return { ...t };
      },
      async remove(ids) {
        rec("tabs.remove", ids);
        for (const id of [].concat(ids)) {
          const t = tabs.get(id);
          if (!t) continue;
          tabs.delete(id);
          // Like Chrome: a window whose last tab closes closes with it.
          const closing = !Array.from(tabs.values()).some((o) => o.windowId === t.windowId);
          events.tabsRemoved._emit(id, { windowId: t.windowId, isWindowClosing: closing });
          if (closing && windows.delete(t.windowId)) events.windowRemoved._emit(t.windowId);
          // Like Chrome: a group whose last tab is gone is gone too.
          if (t.groupId !== -1 && !Array.from(tabs.values()).some((o) => o.groupId === t.groupId)) groups.delete(t.groupId);
        }
      },
      async group({ tabIds, groupId, createProperties } = {}) {
        rec("tabs.group", { tabIds, groupId, createProperties });
        const ids = [].concat(tabIds);
        let gid = groupId;
        if (gid === undefined) {
          gid = nextGroupId++;
          const first = tabs.get(ids[0]);
          groups.set(gid, { id: gid, title: "", color: "grey", collapsed: false, windowId: createProperties?.windowId ?? first?.windowId ?? 1 });
        }
        for (const id of ids) if (tabs.has(id)) tabs.get(id).groupId = gid;
        return gid;
      },
      async ungroup(tabIds) {
        rec("tabs.ungroup", tabIds);
        const touched = new Set();
        for (const id of [].concat(tabIds)) {
          if (!tabs.has(id)) continue;
          touched.add(tabs.get(id).groupId);
          tabs.get(id).groupId = -1;
        }
        for (const gid of touched) if (gid !== -1 && !Array.from(tabs.values()).some((o) => o.groupId === gid)) groups.delete(gid);
      },
      async goBack(tabId) {
        rec("tabs.goBack", tabId);
      },
      async goForward(tabId) {
        rec("tabs.goForward", tabId);
      },
      async reload(tabId) {
        rec("tabs.reload", tabId);
      },
      async sendMessage(tabId, message) {
        rec("tabs.sendMessage", tabId, message);
        if (typeof options.onTabMessage === "function") return options.onTabMessage(tabId, message);
        return undefined;
      },
      async captureVisibleTab() {
        rec("tabs.captureVisibleTab");
        return "data:image/jpeg;base64,AAAA";
      }
    },

    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      onRemoved: events.groupRemoved,
      onUpdated: events.groupUpdated,
      async get(groupId) {
        rec("tabGroups.get", groupId);
        const g = groups.get(groupId);
        if (!g) throw new Error(`No group with id: ${groupId}.`);
        return { ...g };
      },
      async query(q = {}) {
        rec("tabGroups.query", q);
        return Array.from(groups.values())
          .filter((g) => Object.entries(q).every(([k, v]) => v === undefined || g[k] === v))
          .map((g) => ({ ...g }));
      },
      async update(groupId, props = {}) {
        rec("tabGroups.update", groupId, props);
        const g = groups.get(groupId);
        if (!g) throw new Error(`No group with id: ${groupId}.`);
        Object.assign(g, props);
        return { ...g };
      }
    },

    windows: {
      WINDOW_ID_NONE: -1,
      onRemoved: events.windowRemoved,
      async create(props = {}) {
        rec("windows.create", props);
        const id = nextWindowId++;
        const win = { id, focused: !!props.focused, state: props.state || "normal", type: props.type || "normal", width: props.width, height: props.height };
        windows.set(id, win);
        const tab = { id: nextTabId++, windowId: id, url: [].concat(props.url || "about:blank")[0], title: "", active: true, status: "complete", groupId: -1 };
        tabs.set(tab.id, tab);
        return { ...win, tabs: [{ ...tab }] };
      },
      async get(id) {
        rec("windows.get", id);
        const w = windows.get(id);
        if (!w) throw new Error(`No window with id: ${id}.`);
        return { ...w };
      },
      async getAll(q = {}) {
        rec("windows.getAll", q);
        const types = Array.isArray(q.windowTypes) ? q.windowTypes : null;
        return Array.from(windows.values())
          .filter((w) => !types || types.includes(w.type || "normal"))
          .map((w) => (q.populate ? { ...w, tabs: Array.from(tabs.values()).filter((t) => t.windowId === w.id).map((t) => ({ ...t })) } : { ...w }));
      },
      async getCurrent() {
        rec("windows.getCurrent");
        return { ...(windows.values().next().value || { id: 1, focused: true, state: "normal", type: "normal" }) };
      },
      async getLastFocused() {
        rec("windows.getLastFocused");
        return { ...(windows.values().next().value || { id: 1, focused: true, state: "normal", type: "normal" }) };
      },
      async update(id, props = {}) {
        rec("windows.update", id, props);
        const w = windows.get(id);
        if (!w) throw new Error(`No window with id: ${id}.`);
        Object.assign(w, props);
        return { ...w };
      },
      async remove(id) {
        rec("windows.remove", id);
        windows.delete(id);
        for (const t of Array.from(tabs.values())) if (t.windowId === id) tabs.delete(t.id);
        events.windowRemoved._emit(id);
      }
    },

    debugger: {
      onEvent: events.debuggerEvent,
      onDetach: events.debuggerDetach,
      async attach(target, version) {
        rec("debugger.attach", target, version);
        attached.add(target.tabId);
      },
      async detach(target) {
        rec("debugger.detach", target);
        attached.delete(target.tabId);
      },
      async sendCommand(target, method, params = {}) {
        rec("debugger.sendCommand", target, method, params);
        if (typeof options.cdp === "function") return options.cdp(target.tabId, method, params);
        return {};
      }
    },

    alarms: {
      onAlarm: events.alarm,
      async create(name, info = {}) {
        rec("alarms.create", name, info);
        alarms.set(name, { name, scheduledTime: info.when ?? Date.now() + (info.delayInMinutes || 0) * 60000, periodInMinutes: info.periodInMinutes });
      },
      async get(name) {
        return alarms.get(name);
      },
      async getAll() {
        return Array.from(alarms.values());
      },
      async clear(name) {
        rec("alarms.clear", name);
        return alarms.delete(name);
      },
      /** Test helper: fire an alarm as the browser would. */
      _fire: (name) => events.alarm._emit(alarms.get(name) || { name, scheduledTime: Date.now() })
    },

    notifications: {
      onClicked: events.notificationClicked,
      onButtonClicked: events.notificationButton,
      onClosed: events.notificationClosed,
      async create(id, opts) {
        const nid = typeof id === "string" ? id : `n${notifications.size + 1}`;
        const o = typeof id === "string" ? opts : id;
        rec("notifications.create", nid, o);
        notifications.set(nid, o);
        return nid;
      },
      async clear(id) {
        rec("notifications.clear", id);
        return notifications.delete(id);
      }
    },

    downloads: {
      onChanged: events.downloadChanged,
      async download(opts) {
        rec("downloads.download", opts);
        const id = downloads.length + 1;
        downloads.push({ id, state: "complete", filename: opts.filename || "download", url: opts.url });
        return id;
      },
      async search(q = {}) {
        rec("downloads.search", q);
        return downloads.slice();
      }
    },

    sidePanel: {
      async open(opts) {
        rec("sidePanel.open", opts);
      },
      async setOptions(opts) {
        rec("sidePanel.setOptions", opts);
      },
      async setPanelBehavior(opts) {
        rec("sidePanel.setPanelBehavior", opts);
      }
    },

    contextMenus: {
      onClicked: events.contextMenuClicked,
      create(props, cb) {
        rec("contextMenus.create", props);
        menus.set(props.id, props);
        if (cb) cb();
        return props.id;
      },
      update(id, props, cb) {
        rec("contextMenus.update", id, props);
        if (menus.has(id)) Object.assign(menus.get(id), props);
        if (cb) cb();
        return Promise.resolve();
      },
      remove(id, cb) {
        rec("contextMenus.remove", id);
        menus.delete(id);
        if (cb) cb();
        return Promise.resolve();
      },
      async removeAll() {
        rec("contextMenus.removeAll");
        menus.clear();
      }
    },

    commands: { onCommand: events.command },

    action: {
      onClicked: events.actionClicked,
      async setBadgeText(o) {
        rec("action.setBadgeText", o);
      },
      async setBadgeBackgroundColor(o) {
        rec("action.setBadgeBackgroundColor", o);
      },
      async setTitle(o) {
        rec("action.setTitle", o);
      }
    },

    scripting: {
      async executeScript(o) {
        rec("scripting.executeScript", o);
        return [{ result: undefined }];
      }
    },

    offscreen: {
      async hasDocument() {
        return false;
      },
      async createDocument(o) {
        rec("offscreen.createDocument", o);
      }
    }
  };

  return chrome;
}
