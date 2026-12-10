// Familiar fork: the Permissions and safety settings page.
//
// Writes chrome.storage.local directly (settings in familiar_config_v1, site rules
// and history in familiar_permissions_v1); the worker picks changes up through
// storage events. This page is the owner's own control, so it is not gated.
// Pending prompts can be answered here too, with the same message the prompt
// window sends. Every string from a page or a model is set with textContent.

import { mountNav, getLocal, setLocal, onLocalChange, setStatus, askWorker } from "./common.js";
import { RULES_KEY, sanitizeRules, parseSiteInput } from "../familiar/permissions/store.js";
import { PENDING_KEY, describePrompt } from "../familiar/permissions/prompts.js";
import { SETTINGS } from "../familiar/permissions/index.js";
import { PROFILES, PROFILE_SUMMARIES, PROFILE_GATES, shownValue, mergeFollowingProfile, activeProfile } from "../familiar/profile.js";
import { BYPASS_STORAGE_KEY, BYPASS_ALLOW_KEY, globalBypassOn } from "../familiar/bypass.js";

const CONFIG_KEY = "familiar_config_v1";
const $ = (id) => document.getElementById(id);

mountNav("permissions.html");

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function valueOf(cfg, key) {
  return shownValue(cfg, key, SETTINGS[key]);
}

async function readConfig() {
  const cfg = await getLocal(CONFIG_KEY, {});
  return cfg && typeof cfg === "object" ? cfg : {};
}

async function storeSetting(values) {
  for (const [k, v] of Object.entries(values)) {
    if (!SETTINGS[k].validate(v)) throw new Error(`${k}: invalid value`);
  }
  await setLocal(CONFIG_KEY, mergeFollowingProfile(await readConfig(), values));
}

// --- safety profile ---------------------------------------------------------

function renderProfile(cfg) {
  const current = activeProfile(cfg);
  $("profile").value = current;
  const list = $("profileList");
  while (list.firstChild) list.removeChild(list.firstChild);
  for (const p of PROFILES) {
    const li = el("li");
    li.appendChild(el("strong", p === current ? `${p} (in force)` : p));
    li.appendChild(document.createTextNode(`: ${PROFILE_SUMMARIES[p]}`));
    list.appendChild(li);
  }
  const own = Object.keys(PROFILE_GATES).filter((k) => cfg[k] !== undefined && cfg[k] !== null);
  $("profileOverrides").textContent = own.length
    ? `Set by you, so the profile does not change them: ${own.join(", ")}.`
    : "No gate is set by hand: every gate follows the profile.";
}

$("saveProfile").addEventListener("click", async () => {
  try {
    await setLocal(CONFIG_KEY, { ...(await readConfig()), safety_profile: $("profile").value });
    setStatus($("profileStatus"), "Saved.", "ok");
    await loadConfig();
  } catch (e) {
    setStatus($("profileStatus"), String(e.message || e), "err");
  }
});

$("clearOverrides").addEventListener("click", async () => {
  const cfg = { ...(await readConfig()) };
  for (const k of Object.keys(PROFILE_GATES)) delete cfg[k];
  await setLocal(CONFIG_KEY, cfg);
  setStatus($("profileStatus"), "Every gate follows the profile again.", "ok");
  await loadConfig();
});

// --- dangerous bypass ---------------------------------------------------------

async function loadBypass() {
  $("bypass").checked = globalBypassOn(await getLocal(BYPASS_STORAGE_KEY, null));
  $("bypassAllow").checked = globalBypassOn(await getLocal(BYPASS_ALLOW_KEY, null));
}

// Turning a switch on needs the typed phrase (checked again by the worker):
// one press, by a person or by anything that drives the page, is not enough.
function bypassSwitch(id, familiarMsg, said) {
  $(id).addEventListener("change", async () => {
    const on = $(id).checked;
    const phrase = $("bypassPhrase").value;
    // The worker makes the change, after checking this page is not in a tab an agent drives.
    const r = await askWorker({ familiar: familiarMsg, on, phrase });
    if (r && r.ok) setStatus($("bypassStatus"), said(r.on), r.on ? "err" : "ok");
    else setStatus($("bypassStatus"), `Not changed: ${(r && r.error) || "no answer"}`, "err");
    $("bypassPhrase").value = "";
    await loadBypass();
  });
}
bypassSwitch("bypass", "permissions:bypass", (on) => (on ? "Bypass is ON for every session." : "Bypass is off."));
bypassSwitch("bypassAllow", "permissions:bypass_allow", (on) =>
  on ? "Sessions started with --dangerously-bypass now bypass every gate." : "Sessions started with --dangerously-bypass run with the normal safety settings."
);

onLocalChange(BYPASS_STORAGE_KEY, () => loadBypass());
onLocalChange(BYPASS_ALLOW_KEY, () => loadBypass());
loadBypass();

async function loadConfig() {
  const cfg = await readConfig();
  renderProfile(cfg);
  $("mode").value = valueOf(cfg, "permission_mode");
  $("panelMode").value = valueOf(cfg, "permission_mode_panel");
  $("policy").value = valueOf(cfg, "site_policy");
  $("timeout").value = String(valueOf(cfg, "permission_prompt_timeout_s"));
  $("sensitive").checked = valueOf(cfg, "permission_sensitive_actions");
  $("words").value = valueOf(cfg, "sensitive_words");
  $("dcc").value = valueOf(cfg, "domain_change_check");
  $("markers").checked = valueOf(cfg, "untrusted_content_markers");
  $("reminder").checked = valueOf(cfg, "untrusted_reminder");
  $("flagging").value = valueOf(cfg, "injection_flagging");
  $("llmCheck").checked = valueOf(cfg, "injection_llm_check");
}

$("saveMode").addEventListener("click", async () => {
  const timeout = Number($("timeout").value);
  if (!Number.isFinite(timeout) || timeout < 5 || timeout > 40) {
    setStatus($("modeStatus"), "The wait must be between 5 and 40 seconds.", "err");
    return;
  }
  try {
    await storeSetting({
      permission_mode: $("mode").value,
      permission_mode_panel: $("panelMode").value,
      site_policy: $("policy").value,
      permission_prompt_timeout_s: timeout
    });
    setStatus($("modeStatus"), "Saved.", "ok");
  } catch (e) {
    setStatus($("modeStatus"), String(e.message || e), "err");
  }
});

$("saveSafety").addEventListener("click", async () => {
  try {
    await storeSetting({
      permission_sensitive_actions: $("sensitive").checked,
      sensitive_words: $("words").value.trim(),
      domain_change_check: $("dcc").value,
      untrusted_content_markers: $("markers").checked,
      untrusted_reminder: $("reminder").checked,
      injection_flagging: $("flagging").value,
      injection_llm_check: $("llmCheck").checked
    });
    setStatus($("safetyStatus"), "Saved.", "ok");
  } catch (e) {
    setStatus($("safetyStatus"), String(e.message || e), "err");
  }
});

// --- site rules -----------------------------------------------------------

const DECISION_LABEL = { allow: "Allow", ask: "Ask every time", deny: "Block" };

async function readRules() {
  return sanitizeRules(await getLocal(RULES_KEY, null));
}

async function updateRules(mutate) {
  const rules = await readRules();
  mutate(rules);
  await setLocal(RULES_KEY, rules);
}

function when(t) {
  if (!t) return "";
  try {
    return new Date(t).toLocaleString();
  } catch {
    return "";
  }
}

function renderSites(rules) {
  const body = $("sites");
  body.replaceChildren();
  const hosts = Object.keys(rules.sites).sort();
  if (!hosts.length) {
    const tr = el("tr");
    const td = el("td", "No rules. Every site follows the mode above.", "empty");
    td.colSpan = 4;
    tr.appendChild(td);
    body.appendChild(tr);
    return;
  }
  for (const host of hosts) {
    const rule = rules.sites[host];
    const tr = el("tr");
    tr.appendChild(el("td", host, "mono"));
    const tdSel = el("td");
    const sel = el("select");
    for (const [v, label] of Object.entries(DECISION_LABEL)) {
      const o = el("option", label);
      o.value = v;
      if (v === rule.decision) o.selected = true;
      sel.appendChild(o);
    }
    sel.addEventListener("change", () =>
      updateRules((r) => {
        r.sites[host] = { decision: sel.value, addedAt: Date.now(), source: "settings" };
      })
    );
    tdSel.appendChild(sel);
    tr.appendChild(tdSel);
    tr.appendChild(el("td", `${when(rule.addedAt)} (${rule.source})`));
    const tdBtn = el("td");
    const rm = el("button", "Remove", "sec");
    rm.type = "button";
    rm.addEventListener("click", () =>
      updateRules((r) => {
        delete r.sites[host];
      })
    );
    tdBtn.appendChild(rm);
    tr.appendChild(tdBtn);
    body.appendChild(tr);
  }
}

$("addSite").addEventListener("click", async () => {
  const host = parseSiteInput($("newHost").value);
  if (!host) {
    setStatus($("siteStatus"), "Type a host name such as example.com.", "err");
    return;
  }
  const decision = $("newDecision").value;
  await updateRules((r) => {
    r.sites[host] = { decision, addedAt: Date.now(), source: "settings" };
  });
  $("newHost").value = "";
  const broad = !host.includes(".") ? " This rule covers every site under it." : "";
  setStatus($("siteStatus"), `${DECISION_LABEL[decision]}: ${host}.${broad}`, broad ? "warn" : "ok");
});

function renderHistory(rules) {
  const body = $("history");
  body.replaceChildren();
  if (!rules.history.length) {
    const tr = el("tr");
    const td = el("td", "No decisions yet.", "empty");
    td.colSpan = 5;
    tr.appendChild(td);
    body.appendChild(tr);
    return;
  }
  for (const h of rules.history) {
    const tr = el("tr");
    tr.appendChild(el("td", when(h.t)));
    tr.appendChild(el("td", String(h.host || ""), "mono"));
    const action = el("td", `${h.tool || ""} ${h.action ? "(" + h.action + ")" : ""}`);
    if (h.summary) {
      action.appendChild(el("br"));
      action.appendChild(el("span", `The agent described it as: "${h.summary}"`, "hint"));
    }
    tr.appendChild(action);
    tr.appendChild(el("td", String(h.decision || "")));
    tr.appendChild(el("td", String(h.session || "")));
    body.appendChild(tr);
  }
}

$("clearHistory").addEventListener("click", () =>
  updateRules((r) => {
    r.history = [];
  })
);

async function loadRules() {
  const rules = await readRules();
  renderSites(rules);
  renderHistory(rules);
}

// --- pending prompts --------------------------------------------------------

async function loadPending() {
  const box = $("pending");
  box.replaceChildren();
  let list = [];
  try {
    const got = await chrome.storage.session.get(PENDING_KEY);
    list = (got[PENDING_KEY] && got[PENDING_KEY].prompts) || [];
  } catch {}
  if (!list.length) {
    box.appendChild(el("p", "Nothing is waiting.", "empty"));
    return;
  }
  for (const p of list) {
    const view = describePrompt(p);
    const item = el("div");
    item.appendChild(el("strong", view.title));
    const ul = el("ul");
    for (const [label, text] of view.rows) if (text) ul.appendChild(el("li", `${label}: ${text}`));
    if (view.agentSays) ul.appendChild(el("li", `The agent describes this as: ${view.agentSays}`));
    item.appendChild(ul);
    const row = el("div", undefined, "row");
    for (const b of view.buttons) {
      const btn = el("button", b.label, b.primary ? "" : "sec");
      btn.type = "button";
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        await askWorker({ familiar: "permissions:decide", promptId: p.id, decision: b.decision });
        loadPending();
      });
      row.appendChild(btn);
    }
    item.appendChild(row);
    box.appendChild(item);
  }
}

onLocalChange(RULES_KEY, () => loadRules());
onLocalChange(CONFIG_KEY, () => loadConfig());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes[PENDING_KEY]) loadPending();
});

loadConfig();
loadRules();
loadPending();
