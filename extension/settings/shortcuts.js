// Settings page: Shortcuts. List, create, edit, delete, run now, schedules,
// run history, export and import.
//
// Every string shown here (descriptions, prompts, run summaries) may come
// from a web page or a model, so the page builds its DOM with createElement
// and sets text with textContent only.

import { mountNav, askWorker, setStatus } from "./common.js";
import { makeStore, prepareImport, parseJsonField, STORE_KEY } from "../familiar/shortcuts/store.js";
import { makeHistory, RUNS_KEY, NOTIFY_FAILED_KEY } from "../familiar/shortcuts/history.js";
import { describeSchedule, nextRun, WEEKDAYS } from "../familiar/shortcuts/schedule.js";
import { draftFromHash } from "../familiar/shortcuts/from-recording.js";

mountNav("shortcuts.html");

const store = makeStore();
const history = makeHistory();
const $ = (id) => document.getElementById(id);


/** Who saved a shortcut, in plain words. */
export function sourceText(source) {
  if (source === "agent") return "saved by an agent";
  if (source === "recording") return "saved from a recording";
  return "saved by you";
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "className") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "onClick") node.addEventListener("click", v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c !== null && c !== undefined) node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function fmtTime(ms) {
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

for (let i = 0; i < 7; i++) $("fWeekday").appendChild(el("option", { value: String(i), text: WEEKDAYS[i] }));

// ---- list -------------------------------------------------------------------

let current = []; // last listed shortcuts

async function renderList() {
  current = await store.listShortcuts();
  const body = $("listBody");
  clear(body);
  liveNodes.clear();
  $("listEmpty").hidden = current.length > 0;
  for (const sc of current) {
    const kind = sc.steps ? `${sc.steps.length} step${sc.steps.length === 1 ? "" : "s"}, no model` : "prompt";
    const what = el(
      "td",
      {},
      el("div", { text: sc.description || "(no description)" }),
      el("div", { className: "muted", text: `${kind} · ${sourceText(sc.source)}${sc.inputs.length ? ` · inputs: ${sc.inputs.map((i) => i.name).join(", ")}` : ""}` })
    );
    const when = sc.schedule ? nextRun(sc.schedule) : null;
    const sched = el(
      "td",
      {},
      el("div", { text: describeSchedule(sc.schedule) }),
      when
        ? el("div", { className: "muted", text: `next: ${fmtTime(when)}` })
        : sc.schedule && sc.schedule.enabled
          ? el("div", { className: "muted", text: "no future run" })
          : null
    );
    const actions = el(
      "td",
      { className: "actions" },
      el("button", { type: "button", className: "sec", text: "Run now", onClick: () => openRun(sc) }),
      el("button", { type: "button", className: "sec", text: "Edit", onClick: () => openEditor(sc, false) }),
      el("button", { type: "button", className: "danger", text: "Delete", onClick: () => remove(sc) })
    );
    // The run started from this page, live: Running..., then Done or Failed.
    const live = el("div", { className: "muted" });
    liveNodes.set(sc.id, live);
    what.appendChild(live);
    body.appendChild(el("tr", {}, el("td", {}, el("code", { text: `/${sc.command}` })), what, sched, actions));
  }
  await showLiveRuns();
}

// ---- live results of runs started here ------------------------------------------

// Shortcut id -> when this page started it (Run now).
const startedHere = new Map();
// Shortcut id -> the line under it in the list that shows its run.
const liveNodes = new Map();

/** "Running...", "Done: <summary>" or "Failed: <error>" for a run. */
export function runLine(r) {
  if (!r) return "";
  if (r.ok === null || r.ok === undefined) return "Running...";
  return r.ok ? `Done: ${r.summary || "finished"}` : `Failed: ${r.error || r.summary || "failed"}`;
}

/** Show, next to each shortcut run from this page, how its newest run went. */
async function showLiveRuns() {
  const runs = await history.listRuns();
  for (const [id, since] of startedHere) {
    const r = runs.find((x) => x.shortcutId === id && x.startedAt >= since - 2000);
    const line = r ? runLine(r) : "Starting...";
    const node = liveNodes.get(id);
    if (node) {
      node.textContent = line;
      node.className = r && r.ok === false ? "bad" : r && r.ok ? "ok" : "muted";
    }
    if (running && running.id === id) setStatus($("runStatus"), line, r && r.ok === false ? "err" : r && r.ok ? "ok" : "");
  }
}

async function remove(sc) {
  if (!confirm(`Delete /${sc.command}? This cannot be undone.`)) return;
  await store.deleteShortcut(sc.id);
  setStatus($("listStatus"), `Deleted /${sc.command}.`, "ok");
  if (editing && editing.id === sc.id) closeEditor();
}

// ---- run now ----------------------------------------------------------------

let running = null;

function openRun(sc) {
  running = sc;
  $("runTitle").textContent = `Run /${sc.command}`;
  const box = $("runInputs");
  clear(box);
  for (const inp of sc.inputs) {
    const id = `run_in_${inp.name}`;
    box.appendChild(el("label", { for: id, text: inp.description ? `${inp.name}: ${inp.description}` : inp.name }));
    const field = el("input", { id, type: "text", "data-name": inp.name });
    if (inp.default !== null) field.value = inp.default;
    box.appendChild(field);
  }
  setStatus($("runStatus"), "");
  $("runBox").hidden = false;
  $("runBox").scrollIntoView({ block: "nearest" });
}

$("runCancel").addEventListener("click", () => {
  $("runBox").hidden = true;
  running = null;
});

$("runStart").addEventListener("click", async () => {
  if (!running) return;
  const inputs = {};
  for (const f of $("runInputs").querySelectorAll("input[data-name]")) {
    if (f.value !== "") inputs[f.getAttribute("data-name")] = f.value;
  }
  setStatus($("runStatus"), "Starting...");
  startedHere.set(running.id, Date.now());
  const r = await askWorker({ familiar: "shortcuts:run", id: running.id, inputs });
  if (r && r.ok) await showLiveRuns();
  else {
    startedHere.delete(running.id);
    setStatus($("runStatus"), (r && r.error) || "The extension did not answer. Reload it and try again.", "err");
  }
});

// ---- editor -----------------------------------------------------------------

let editing = null; // the shortcut being edited, or a draft (no id)

function showScheduleFields() {
  const kind = $("fKind").value;
  for (const node of document.querySelectorAll("[data-for]")) {
    node.hidden = !kind || !node.getAttribute("data-for").split(" ").includes(kind);
  }
  for (const id of ["fTime", "fEnabled"]) $(id).disabled = !kind;
  updateScheduleInfo();
}

function readSchedule() {
  const kind = $("fKind").value;
  if (!kind) return null;
  return {
    kind,
    time: $("fTime").value || "",
    weekday: kind === "weekly" ? Number($("fWeekday").value) : null,
    day: kind === "monthly" || kind === "yearly" ? Number($("fDay").value) : null,
    month: kind === "yearly" ? Number($("fMonth").value) : null,
    date: kind === "once" ? $("fDate").value : null,
    enabled: $("fEnabled").checked
  };
}

function updateScheduleInfo() {
  const s = readSchedule();
  if (!s) {
    $("scheduleInfo").textContent = "";
    return;
  }
  const when = nextRun(s);
  $("scheduleInfo").textContent = s.enabled
    ? when
      ? `${describeSchedule(s)}. Next run: ${fmtTime(when)}.`
      : `${describeSchedule(s)}. It has no future run.`
    : `${describeSchedule(s)}. Switched off.`;
}

for (const id of ["fKind", "fTime", "fWeekday", "fDay", "fMonth", "fDate", "fEnabled"]) {
  $(id).addEventListener("change", id === "fKind" ? showScheduleFields : updateScheduleInfo);
  $(id).addEventListener("input", updateScheduleInfo);
}

function openEditor(sc, isDraft, note = "") {
  editing = sc;
  $("editorTitle").textContent = sc && sc.id && !isDraft ? `Edit /${sc.command}` : "New shortcut";
  $("editorNote").textContent = note;
  $("fCommand").value = (sc && sc.command) || "";
  $("fDescription").value = (sc && sc.description) || "";
  $("fPrompt").value = (sc && sc.prompt) || "";
  $("fSteps").value = sc && Array.isArray(sc.steps) && sc.steps.length ? JSON.stringify(sc.steps, null, 2) : "";
  $("fInputs").value = sc && Array.isArray(sc.inputs) && sc.inputs.length ? JSON.stringify(sc.inputs, null, 2) : "";
  $("fUrl").value = (sc && sc.url) || "";
  const s = sc && sc.schedule;
  $("fKind").value = s && s.kind ? s.kind : "";
  $("fTime").value = (s && s.time) || "09:00";
  $("fEnabled").checked = s ? s.enabled === true : true;
  $("fWeekday").value = String(s && Number.isInteger(s.weekday) ? s.weekday : 1);
  $("fDay").value = String(s && Number.isInteger(s.day) ? s.day : 1);
  $("fMonth").value = String(s && Number.isInteger(s.month) ? s.month : 1);
  $("fDate").value = (s && s.date) || "";
  $("stepsErr").textContent = "";
  $("inputsErr").textContent = "";
  $("problems").hidden = true;
  setStatus($("editorStatus"), "");
  showScheduleFields();
  $("editor").hidden = false;
  $("editor").scrollIntoView({ block: "start" });
  $("fCommand").focus();
}

function closeEditor() {
  editing = null;
  $("editor").hidden = true;
  if (location.hash) clearHash();
}

// Drop "#new=<draft>" so a reload does not reopen a draft already handled.
function clearHash() {
  try {
    window.history.replaceState(null, "", location.pathname);
  } catch {}
}

$("newBtn").addEventListener("click", () => openEditor(null, true));
$("cancelBtn").addEventListener("click", closeEditor);

function showProblems(list) {
  const ul = $("problems");
  clear(ul);
  for (const p of list) ul.appendChild(el("li", { text: p }));
  ul.hidden = list.length === 0;
}

$("saveBtn").addEventListener("click", async () => {
  const steps = parseJsonField($("fSteps").value, "steps");
  const inputs = parseJsonField($("fInputs").value, "inputs");
  $("stepsErr").textContent = steps.error || "";
  $("inputsErr").textContent = inputs.error || "";
  if (steps.error || inputs.error) {
    showProblems(["Fix the fields marked in red."]);
    return;
  }
  const url = $("fUrl").value.trim();
  const existing = editing && editing.id ? current.find((s) => s.id === editing.id) : null;
  // Anything the owner saves here is the owner's: an agent can no longer
  // replace it with shortcuts_save. A reviewed recording keeps "recording".
  const source = editing && editing.source === "recording" ? "recording" : "manual";
  const payload = {
    ...(existing ? { id: existing.id } : {}),
    command: $("fCommand").value,
    description: $("fDescription").value.trim(),
    prompt: $("fPrompt").value,
    steps: steps.value,
    inputs: inputs.value,
    url: url || null,
    schedule: readSchedule(),
    source,
    isWorkflow: !!steps.value || source === "recording"
  };
  const r = await store.saveShortcut(payload);
  if (!r.ok) {
    showProblems(r.problems);
    setStatus($("editorStatus"), "Not saved.", "err");
    return;
  }
  showProblems([]);
  setStatus($("listStatus"), `Saved /${r.shortcut.command}.`, "ok");
  closeEditor();
});

// ---- notifications ---------------------------------------------------------------

/**
 * A desktop notification is a bonus: when Chrome reports notifications
 * denied, or one could not be shown, say that results appear here only.
 */
async function showNotifyNote() {
  let off = false;
  try {
    const level = await new Promise((resolve) => {
      if (!chrome.notifications || typeof chrome.notifications.getPermissionLevel !== "function") return resolve("granted");
      chrome.notifications.getPermissionLevel((l) => resolve(l));
    });
    off = level === "denied";
  } catch {}
  try {
    const got = await chrome.storage.local.get(NOTIFY_FAILED_KEY);
    if (got && got[NOTIFY_FAILED_KEY]) off = true;
  } catch {}
  const note = $("notifyNote");
  if (!note) return;
  note.textContent = off ? "Desktop notifications are off for Chrome (in macOS System Settings, Notifications), so results show here only." : "";
  note.hidden = !off;
}
showNotifyNote();

// ---- history ----------------------------------------------------------------

async function renderRuns() {
  const runs = await history.listRuns();
  const body = $("runsBody");
  clear(body);
  $("runsEmpty").hidden = runs.length > 0;
  for (const r of runs) {
    const state = r.ok === null || r.ok === undefined ? "running" : r.ok ? "ok" : "bad";
    const label = state === "running" ? "Running" : state === "ok" ? "Done" : "Failed";
    const detail = (r.ok === false && r.error ? r.error : r.summary) || "";
    // A long answer folds; the whole text is one click away.
    const shown =
      detail.length > 160
        ? el("details", {}, el("summary", { className: "muted", text: `${detail.slice(0, 157)}...` }), el("div", { className: "full", text: detail }))
        : el("div", { className: "muted", text: detail });
    body.appendChild(
      el(
        "tr",
        {},
        el("td", { text: fmtTime(r.startedAt) }),
        el("td", {}, el("code", { text: `/${r.command}` })),
        el("td", { text: `${r.trigger}, ${r.mode}` }),
        el("td", {}, el("span", { className: state, text: label }), shown)
      )
    );
  }
}

$("clearRuns").addEventListener("click", async () => {
  await history.clear();
});

// ---- export and import --------------------------------------------------------

$("exportBtn").addEventListener("click", async () => {
  const list = await store.listShortcuts();
  const blob = new Blob([JSON.stringify({ version: 1, shortcuts: list }, null, 2)], { type: "application/json" });
  const a = el("a", { download: "familiar-shortcuts.json" });
  a.href = URL.createObjectURL(blob);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  setStatus($("listStatus"), `Exported ${list.length} shortcut${list.length === 1 ? "" : "s"}.`, "ok");
});

$("importBtn").addEventListener("click", () => $("importFile").click());
$("importFile").addEventListener("change", async () => {
  const file = $("importFile").files && $("importFile").files[0];
  $("importFile").value = "";
  if (!file) return;
  const report = $("importReport");
  clear(report);
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    setStatus($("listStatus"), "That file is not JSON.", "err");
    return;
  }
  const result = prepareImport(data, await store.listShortcuts());
  if (result.accepted.length) await store.addMany(result.accepted);
  for (const n of result.notes) report.appendChild(el("li", { text: n }));
  for (const r of result.rejected) report.appendChild(el("li", { text: `${r.command ? `/${r.command}` : "An entry"} was not imported: ${r.problems.join(" ")}` }));
  report.hidden = report.childNodes.length === 0;
  setStatus($("listStatus"), `Imported ${result.accepted.length}, skipped ${result.rejected.length}.`, result.rejected.length ? "warn" : "ok");
});

// ---- start ------------------------------------------------------------------

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes[STORE_KEY]) renderList();
  if (changes[RUNS_KEY]) {
    renderRuns();
    showLiveRuns();
  }
  if (changes[NOTIFY_FAILED_KEY]) showNotifyNote();
});

await renderList();
await renderRuns();
showScheduleFields();

// A draft from a recording (recorder options, "Save as shortcut").
const draft = draftFromHash(location.hash);
if (draft) {
  openEditor(
    // A draft link never carries a schedule: one is only ever set here, by hand.
    { ...draft, id: undefined, source: "recording", schedule: null },
    true,
    "Draft from a recording. Check the steps and inputs, then press Save. Nothing is saved until you do."
  );
}
