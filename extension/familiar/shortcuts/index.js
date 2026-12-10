// Shortcuts and workflows (slot: shortcuts, pkg/shortcuts-workflows).
//
// Saved prompts and fixed tool-step workflows, run by an MCP tool call
// (shortcuts_execute), on a schedule (chrome.alarms), or from the settings
// page ("Run now"). See docs/guide/shortcuts.md.
//
// install() is synchronous and registers every chrome.* listener before it
// returns: Manifest V3 only wakes the worker for listeners added at start.

import { makeStore, STORE_KEY } from "./store.js";
import { makeHistory, newRunId } from "./history.js";
import { makeRunner } from "./runner.js";
import { installTools } from "./tools.js";
import { makeShortcutMenu } from "./menu.js";
import { alarmName, idFromAlarm, nextRun, reconcileAlarms } from "./schedule.js";
import { TRANSCRIBE_KEY, normalizeTranscribeConfig } from "../../recorder/transcribe.js";

export const MISSED_GRACE_MS = 5 * 60 * 1000;
/**
 * The planned time of each shortcut's next run ({ [id]: epoch ms }), kept
 * next to the alarms: an alarm can be gone after a browser restart or an
 * unpacked reload, and this is how a run that fell due meanwhile is found.
 */
export const PLAN_KEY = "familiar_schedule_plan";

/** R2: only the extension's own pages may send shortcuts:* messages. */
export function isOwnPage(sender, chromeApi = globalThis.chrome) {
  return (
    !!sender &&
    !!chromeApi &&
    sender.id === chromeApi.runtime.id &&
    typeof sender.url === "string" &&
    sender.url.startsWith(chromeApi.runtime.getURL(""))
  );
}

/**
 * options (tests only): area, now, random, setTimer, clearTimer,
 * headlessTimeoutMs, hardStopMs, closeGraceMs, missedGraceMs. Returns the internals so a
 * test can await reconcile() and the alarm handler.
 */
export function install(familiar, options = {}) {
  const chromeApi = globalThis.chrome;
  const now = options.now || (() => Date.now());
  const random = options.random || Math.random;
  const missedGraceMs = options.missedGraceMs ?? MISSED_GRACE_MS;

  familiar.registerConfig("shortcut_runner", {
    description:
      'Who carries out a PROMPT shortcut: "caller" hands the prompt back to the agent that called shortcuts_execute; "panel" runs it with the in-browser model in a small window; "auto" (default) is caller for a tool call and panel for a schedule. Steps shortcuts never need a model.',
    default: "auto",
    validate: (v) => v === "auto" || v === "caller" || v === "panel"
  });
  familiar.registerConfig("shortcut_step_budget_s", {
    description: "Seconds a steps shortcut may run before the remaining steps are skipped (5 to 170, default 100). A single step is always stopped 170 s after the start.",
    default: 100,
    validate: (v) => typeof v === "number" && Number.isFinite(v) && v >= 5 && v <= 170
  });
  familiar.registerConfig("shortcut_keep_tabs", {
    description: "Keep the tabs a scheduled run, Run now or a toolbar-menu run opened after it finishes (default false: they and their group are closed; the result is in the run history).",
    default: false,
    validate: (v) => typeof v === "boolean"
  });
  familiar.registerConfig("shortcut_notify", {
    description: "Show a desktop notification when a scheduled or headless shortcut run finishes or fails (default true).",
    default: true,
    validate: (v) => typeof v === "boolean"
  });

  const store = makeStore({ area: options.area, now, random });
  const history = makeHistory({ area: options.area });
  const runner = makeRunner({
    familiar,
    store,
    history,
    chrome: chromeApi,
    now,
    random,
    setTimer: options.setTimer,
    clearTimer: options.clearTimer,
    headlessTimeoutMs: options.headlessTimeoutMs,
    hardStopMs: options.hardStopMs,
    closeGraceMs: options.closeGraceMs
  });
  installTools(familiar, { store, history, runner, now, random });

  // Alarms are reconciled one pass at a time; a pass asked for while one runs
  // happens right after it, with the latest store.
  let reconciling = null;
  let again = false;
  let floor = 0;
  function reconcile(minNow = 0) {
    floor = Math.max(floor, minNow);
    if (reconciling) {
      again = true;
      return reconciling;
    }
    reconciling = (async () => {
      try {
        do {
          again = false;
          if (!chromeApi || !chromeApi.alarms) return;
          const list = await store.listShortcuts();
          await reconcileAlarms(chromeApi.alarms, list, Math.max(now(), floor));
          await savePlan();
        } while (again);
      } catch {
        // A failed pass is retried on the next store change or worker start.
      } finally {
        reconciling = null;
      }
    })();
    return reconciling;
  }

  const area = () => options.area || (chromeApi && chromeApi.storage && chromeApi.storage.local);

  async function readPlan() {
    try {
      const got = await area().get(PLAN_KEY);
      const plan = got && got[PLAN_KEY];
      return plan && typeof plan === "object" ? plan : {};
    } catch {
      return {};
    }
  }

  /** Remember when each alarm is set to fire. */
  async function savePlan() {
    try {
      const plan = {};
      for (const a of (await chromeApi.alarms.getAll()) || []) {
        const id = idFromAlarm(a && a.name);
        if (id && Number.isFinite(a.scheduledTime)) plan[id] = a.scheduledTime;
      }
      await area().set({ [PLAN_KEY]: plan });
    } catch {}
  }

  // Each planned run is handled once, whether the alarm fired or the start
  // of the worker found it overdue (both can happen after a restart).
  const handled = new Set();

  /** Run a due shortcut, or record it as Missed when it is too late. */
  async function handleDue(sc, planned) {
    const key = `${sc.id}|${planned}`;
    if (handled.has(key)) return false;
    handled.add(key);
    const t = now();
    if (t - planned > missedGraceMs) {
      // The browser was closed or asleep at the planned time. Not made up.
      await history.addRun({
        runId: newRunId(t, random),
        shortcutId: sc.id,
        command: sc.command,
        trigger: "schedule",
        mode: sc.steps ? "steps" : "panel",
        startedAt: t,
        finishedAt: t,
        ok: false,
        summary: "Missed",
        error: `missed the run planned for ${new Date(planned).toLocaleString()} (the browser was closed or asleep); missed runs are not made up`
      });
    } else {
      await runner.runDetached(sc, { trigger: "schedule" });
    }
    if (sc.schedule.kind === "once") {
      await store.patchShortcut(sc.id, { schedule: { ...sc.schedule, enabled: false } });
    }
    return true;
  }

  async function onAlarm(alarm) {
    const id = idFromAlarm(alarm && alarm.name);
    if (!id) return; // the worker's keepalive and every other alarm
    await started;
    const sc = (await store.listShortcuts()).find((s) => s.id === id);
    if (!sc || !sc.schedule || !sc.schedule.enabled) {
      await reconcile();
      return;
    }
    const t = now();
    const planned = Number.isFinite(alarm.scheduledTime) ? alarm.scheduledTime : t;
    await handleDue(sc, planned);
    // Plan the next run from after this one, so an alarm that fired a moment
    // early can never schedule itself for the same minute again.
    await reconcile(Math.max(t, planned) + 1000);
  }

  /**
   * Worker start, before any alarm is planned again: a run whose time came
   * while the browser was closed (its alarm, or the remembered plan when the
   * alarm is gone) runs now if it is at most missedGraceMs late, and is
   * recorded as Missed otherwise. Returns the time to plan the next runs from.
   */
  async function catchUp() {
    if (!chromeApi || !chromeApi.alarms) return 0;
    const t = now();
    let alarms = [];
    try {
      alarms = (await chromeApi.alarms.getAll()) || [];
    } catch {}
    const plan = await readPlan();
    let latest = 0;
    for (const sc of await store.listShortcuts()) {
      if (!sc || !sc.schedule || !sc.schedule.enabled) continue;
      const alarm = alarms.find((a) => a && a.name === alarmName(sc.id));
      const planned = alarm && Number.isFinite(alarm.scheduledTime) ? alarm.scheduledTime : Number(plan[sc.id]);
      if (!Number.isFinite(planned) || planned > t) continue;
      try {
        if (await handleDue(sc, planned)) latest = Math.max(latest, planned);
      } catch {}
    }
    return latest ? Math.max(now(), latest) + 1000 : 0;
  }

  if (chromeApi && chromeApi.alarms && chromeApi.alarms.onAlarm) {
    chromeApi.alarms.onAlarm.addListener((alarm) => {
      onAlarm(alarm).catch(() => {});
    });
  }

  // "Run shortcut" in the toolbar icon's right-click menu (menu.js).
  const shortcutMenu = makeShortcutMenu(chromeApi, {
    listShortcuts: () => store.listShortcuts(),
    run: (sc) => runner.runDetached(sc, { trigger: "menu" }).catch(() => {}),
    openAll: () => {
      try {
        Promise.resolve(chromeApi.tabs.create({ url: chromeApi.runtime.getURL("settings/shortcuts.html") })).catch(() => {});
      } catch {}
    }
  });
  if (chromeApi && chromeApi.contextMenus && chromeApi.contextMenus.onClicked) {
    chromeApi.contextMenus.onClicked.addListener((info) => {
      shortcutMenu.onClicked(info).catch(() => {});
    });
  }
  if (chromeApi && chromeApi.runtime && chromeApi.runtime.onInstalled) chromeApi.runtime.onInstalled.addListener(() => shortcutMenu.rebuild());
  shortcutMenu.rebuild();

  if (chromeApi && chromeApi.storage && chromeApi.storage.onChanged) {
    chromeApi.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes && changes[STORE_KEY]) {
        reconcile();
        shortcutMenu.rebuild();
      }
    });
  }

  // A run window closed before its answer: end the run instead of leaving it
  // "running" (and its session joined) until the 15 minute timeout.
  if (chromeApi && chromeApi.windows && chromeApi.windows.onRemoved) {
    chromeApi.windows.onRemoved.addListener((windowId) => {
      runner.windowClosed(windowId).catch(() => {});
    });
  }

  if (chromeApi && chromeApi.runtime && chromeApi.runtime.onMessage) {
    chromeApi.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || typeof msg.familiar !== "string" || !msg.familiar.startsWith("shortcuts:")) return undefined;
      if (!isOwnPage(sender, chromeApi)) return undefined;
      if (msg.familiar === "shortcuts:run_finished") {
        if (typeof msg.runId !== "string") return undefined;
        runner
          .finishRun(msg.runId, { ok: msg.ok === true, summary: msg.summary, error: msg.error })
          .then((done) => sendResponse({ ok: done }), () => sendResponse({ ok: false }));
        return true;
      }
      if (msg.familiar === "shortcuts:transcribe_config") {
        // The recorder's offscreen document cannot read chrome.storage.
        Promise.resolve(chromeApi.storage.local.get(TRANSCRIBE_KEY))
          .then((got) => sendResponse({ ok: true, config: normalizeTranscribeConfig(got && got[TRANSCRIBE_KEY]) }))
          .catch(() => sendResponse({ ok: false }));
        return true;
      }
      if (msg.familiar === "shortcuts:run") {
        if (typeof msg.id !== "string") return undefined;
        (async () => {
          const sc = (await store.listShortcuts()).find((s) => s.id === msg.id);
          if (!sc) return sendResponse({ ok: false, error: "No such shortcut." });
          const inputs = msg.inputs && typeof msg.inputs === "object" ? msg.inputs : {};
          // Answer at once; the page follows the run in the history.
          runner.runDetached(sc, { trigger: "settings", inputs }).catch(() => {});
          sendResponse({ ok: true });
        })().catch(() => sendResponse({ ok: false }));
        return true;
      }
      return undefined;
    });
  }

  // Worker start: bring alarms in line with the store, pick up headless runs
  // that were waiting when the worker last stopped, and close the records of
  // runs an earlier worker left unfinished.
  // Overdue runs are looked at first: planning the alarms again would move an
  // overdue one to its next time before it could be seen.
  const started = catchUp().then(
    (from) => reconcile(from),
    () => reconcile()
  );
  const ready = Promise.all([started, runner.sweepInterrupted().catch(() => {})]);

  return { store, history, runner, reconcile, onAlarm, catchUp, ready, nextRun, shortcutMenu };
}
