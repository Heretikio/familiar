// Settings page for the agent package (page budgets, browser_batch, change
// summaries, JavaScript dialogs). Reads and writes the worker's own config
// object, chrome.storage.local["familiar_config_v1"]: the worker reloads it on
// change, so a value saved here is in effect for the next tool call.
//
// Every string reaches the page through textContent or value, never as HTML
// (review rule R3).

import { mountNav, getLocal, setLocal, onLocalChange, setStatus } from "./common.js";
import { SETTINGS, LOCAL_MODEL_PROFILE } from "../familiar/agent/settings.js";
import { mountUserScripts } from "./user-scripts.js";

const CONFIG_KEY = "familiar_config_v1";

mountNav("agent.html");

const fields = document.getElementById("fields");
const status = document.getElementById("status");
const controls = new Map(); // key -> input or select

function build() {
  for (const s of SETTINGS) {
    const id = `f_${s.key}`;
    const wrap = document.createElement("div");
    let control;
    if (s.kind === "bool") {
      const label = document.createElement("label");
      label.className = "inline";
      control = document.createElement("input");
      control.type = "checkbox";
      control.id = id;
      label.appendChild(control);
      const name = document.createElement("code");
      name.textContent = s.key;
      label.appendChild(name);
      wrap.appendChild(label);
    } else {
      const label = document.createElement("label");
      label.htmlFor = id;
      const name = document.createElement("code");
      name.textContent = s.key;
      label.appendChild(name);
      wrap.appendChild(label);
      if (s.kind === "enum") {
        control = document.createElement("select");
        for (const v of s.values) {
          const opt = document.createElement("option");
          opt.value = v;
          opt.textContent = v === s.default ? `${v} (default)` : v;
          control.appendChild(opt);
        }
      } else {
        control = document.createElement("input");
        control.type = "number";
        control.min = String(s.min);
        control.max = String(s.max);
        control.step = "1";
        control.placeholder = String(s.default);
      }
      control.id = id;
      wrap.appendChild(control);
    }
    const hint = document.createElement("p");
    hint.className = "hint";
    hint.textContent = s.description;
    wrap.appendChild(hint);
    fields.appendChild(wrap);
    controls.set(s.key, control);
  }
}

/** Show stored values; a missing or invalid one shows the default. */
function show(config) {
  const cfg = config || {};
  for (const s of SETTINGS) {
    const c = controls.get(s.key);
    const v = s.validate(cfg[s.key]) ? cfg[s.key] : s.default;
    if (s.kind === "bool") c.checked = v === true;
    else c.value = String(v);
  }
}

/** Read the form. Returns { values, errors }. */
function read() {
  const values = {};
  const errors = [];
  for (const s of SETTINGS) {
    const c = controls.get(s.key);
    let v;
    if (s.kind === "bool") v = c.checked;
    else if (s.kind === "enum") v = c.value;
    else v = c.value.trim() === "" ? s.default : Number(c.value);
    if (!s.validate(v)) errors.push(`${s.key} must be a whole number from ${s.min} to ${s.max}`);
    else values[s.key] = v;
  }
  return { values, errors };
}

async function save(values) {
  const current = (await getLocal(CONFIG_KEY, {})) || {};
  const next = { ...current };
  for (const s of SETTINGS) {
    // A value equal to the default is removed, so a later change of default
    // reaches this browser too.
    if (values[s.key] === undefined || values[s.key] === s.default) delete next[s.key];
    else next[s.key] = values[s.key];
  }
  await setLocal(CONFIG_KEY, next);
}

build();
show(await getLocal(CONFIG_KEY, {}));
onLocalChange(CONFIG_KEY, (v) => show(v));

document.getElementById("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const { values, errors } = read();
  if (errors.length) {
    setStatus(status, `Not saved: ${errors.join("; ")}.`, "err");
    return;
  }
  await save(values);
  setStatus(status, "Saved.", "ok");
});

document.getElementById("profile").addEventListener("click", async () => {
  const { values } = read();
  await save({ ...values, ...LOCAL_MODEL_PROFILE });
  setStatus(status, "Local model profile saved.", "ok");
});

document.getElementById("defaults").addEventListener("click", async () => {
  await save({});
  setStatus(status, "Defaults restored.", "ok");
});

// Firefox only: the user scripts permission for pages that forbid eval.
mountUserScripts(document).catch(() => {});
