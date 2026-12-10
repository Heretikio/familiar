// Settings page of the sessions package: this browser's name on the bridge,
// the session settings, the live session list, and the "Use this browser"
// prompt of switch_browser (#connect=<requestId>) when the browser has no
// notifications API.
//
// Every string shown here can come from a web page or a model (session names,
// display names), so text is only ever set with textContent (R3).

import { mountNav, setStatus, askWorker } from "./common.js";

const $ = (id) => document.getElementById(id);

function cell(row, value, className) {
  const td = document.createElement("td");
  td.textContent = value;
  if (className) td.className = className;
  row.appendChild(td);
}

function renderSessions(list) {
  const body = $("sessions");
  while (body.firstChild) body.removeChild(body.firstChild);
  $("sessions-empty").hidden = list.length > 0;
  for (const s of list) {
    const tr = document.createElement("tr");
    cell(tr, s.session === "__shared__" ? "shared" : s.name || s.session, s.name ? "" : "mono");
    cell(tr, s.source || "mcp");
    cell(tr, s.state);
    cell(tr, String(s.tabs));
    body.appendChild(tr);
  }
}

function applySettings(settings) {
  for (const el of document.querySelectorAll("[data-setting]")) {
    const v = settings[el.dataset.setting];
    if (el.dataset.kind === "boolean") el.checked = v === true;
    else el.value = v === undefined || v === null ? "" : String(v);
  }
}

async function load() {
  const st = await askWorker({ familiar: "sessions:state" });
  if (!st || !st.ok) {
    setStatus($("settings-status"), "The extension's worker did not answer. Reload the page.", "err");
    return;
  }
  $("display-name").value = st.device.displayName || "";
  $("device-id").textContent = st.device.deviceId || "";
  $("native").textContent = st.connected ? "connected" : "not connected";
  applySettings(st.settings || {});
  renderSessions(st.sessions || []);
  const lo = st.leftover;
  $("leftover").hidden = !(lo && lo.groups > 0);
  if (lo && lo.groups > 0) {
    $("leftover").textContent = `${lo.groups} leftover group${lo.groups === 1 ? "" : "s"} from earlier sessions (${lo.tabs} tab${lo.tabs === 1 ? "" : "s"}: ${lo.closable} blank or local, ${lo.other} other). Tidy covers them.`;
  }
}

function valueOf(el) {
  if (el.dataset.kind === "boolean") return el.checked;
  if (el.dataset.kind === "number") return el.value === "" ? null : Number(el.value);
  return el.value;
}

for (const el of document.querySelectorAll("[data-setting]")) {
  el.addEventListener("change", async () => {
    const r = await askWorker({ familiar: "sessions:set_config", key: el.dataset.setting, value: valueOf(el) });
    setStatus($("settings-status"), r && r.ok ? "Saved." : `Not saved: ${(r && r.error) || "no answer"}`, r && r.ok ? "ok" : "err");
    if (!(r && r.ok)) load();
  });
}

$("save-name").addEventListener("click", async () => {
  const r = await askWorker({ familiar: "sessions:set_name", displayName: $("display-name").value });
  setStatus($("name-status"), r && r.ok ? "Saved." : `Not saved: ${(r && r.error) || "no answer"}`, r && r.ok ? "ok" : "err");
});

$("tidy").addEventListener("click", async () => {
  const r = await askWorker({ familiar: "sessions:tidy" });
  setStatus(
    $("tidy-status"),
    r && r.ok
      ? `Closed ${r.closed} tab(s); took ${r.ungrouped || 0} tab(s) of yours out of leftover groups and kept them open.` +
          (r.skipped ? ` Skipped ${r.skipped} group(s) you are looking at.` : "")
      : "Tidy failed.",
    r && r.ok ? "ok" : "err"
  );
  load();
});

$("refresh").addEventListener("click", load);

// switch_browser's prompt: the small "Use this browser?" popup window.
async function connectView(requestId) {
  document.title = "Use this browser?";
  $("connect").hidden = false;
  $("main").hidden = true;
  const r = await askWorker({ familiar: "sessions:connect_info", requestId });
  if (!r || !r.ok || !r.request) {
    $("connect-text").textContent = "This request has expired or was answered in another browser.";
    $("connect-accept").disabled = true;
    return;
  }
  $("connect-text").textContent = `"${r.request.sessionName}" asks which browser to use for automation.`;
  $("connect-this").textContent = `This is: ${r.request.thisBrowser || "this browser"}`;
  $("connect-accept").addEventListener("click", async () => {
    const a = await askWorker({ familiar: "sessions:connect_accept", requestId });
    setStatus($("connect-status"), a && a.ok ? "This browser is now in use. You can close this window." : "Too late: the request expired.", a && a.ok ? "ok" : "err");
    $("connect-accept").disabled = true;
    if (a && a.ok) setTimeout(() => window.close(), 1500);
  });
}

const m = /^#connect=([^&]+)$/.exec(location.hash || "");
if (m) {
  connectView(decodeURIComponent(m[1]));
} else {
  mountNav("sessions.html");
  load();
}
