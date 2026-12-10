// Settings page of the media package (uploads and capture). Extension pages
// may not use inline scripts, hence this file. Text is only ever set with
// textContent or value: nothing here builds HTML from strings.
//
// Settings live in chrome.storage.local["familiar_config_v1"], the same flat object
// set_config writes; the worker picks changes up through storage.onChanged.

import { mountNav, getLocal, setLocal, setStatus } from "./common.js";
import { SETTINGS, credentialRuleLines, folderListProblems } from "../familiar/media/upload-policy.js";
import { shownValue, mergeFollowingProfile } from "../familiar/profile.js";

const CONFIG_KEY = "familiar_config_v1";
const BOOL_KEYS = ["upload_block_credentials", "upload_allow_hardlinks", "screenshot_scroll_offset"];
const NUM_KEYS = ["upload_max_mb", "screenshot_scale", "screenshot_quality", "screenshot_ttl_s", "gif_max_frames", "gif_max_width"];
const INT_KEYS = ["gif_max_frames", "gif_max_width"];
const FOLDER_KEYS = ["upload_roots", "upload_blocked_dirs"];

/**
 * Raw form values ({ key: string | boolean }) -> { values, errors }. Pure, so a
 * node test can check it. Each value must pass the worker's own validator.
 */
export function parseFormValues(raw) {
  const values = {};
  const errors = [];
  for (const key of Object.keys(SETTINGS)) {
    if (!(key in raw)) continue;
    let v = raw[key];
    if (BOOL_KEYS.includes(key)) v = v === true;
    else if (NUM_KEYS.includes(key)) {
      v = String(v).trim() === "" ? SETTINGS[key].default : Number(v);
      if (INT_KEYS.includes(key) && Number.isFinite(v)) v = Math.round(v);
    } else v = String(v);
    // A folder the host cannot apply would refuse every upload: catch it here.
    const badFolders = FOLDER_KEYS.includes(key) ? folderListProblems(v) : [];
    if (!SETTINGS[key].validate(v) || badFolders.length) errors.push(key);
    else values[key] = v;
  }
  return { values, errors };
}

function el(id) {
  return document.getElementById(id);
}

function fill(cfg) {
  for (const [key, s] of Object.entries(SETTINGS)) {
    const node = el(key);
    if (!node) continue;
    const v = shownValue(cfg, key, s);
    if (node.type === "checkbox") node.checked = v === true;
    else node.value = String(v);
  }
}

function readForm() {
  const raw = {};
  for (const key of Object.keys(SETTINGS)) {
    const node = el(key);
    if (!node) continue;
    raw[key] = node.type === "checkbox" ? node.checked : node.value;
  }
  return raw;
}

function showRules() {
  const list = el("credential-rules");
  for (const line of credentialRuleLines()) {
    const li = document.createElement("li");
    li.textContent = line;
    list.appendChild(li);
  }
}

async function main() {
  mountNav("media.html");
  showRules();
  fill(await getLocal(CONFIG_KEY, {}));
  const status = el("status");

  el("save").addEventListener("click", async () => {
    const { values, errors } = parseFormValues(readForm());
    if (errors.length) {
      const folders = errors.some((k) => FOLDER_KEYS.includes(k)) ? " Folders must be absolute (or start with ~/)." : "";
      setStatus(status, `Not saved: check ${errors.join(", ")}.${folders}`, "err");
      return;
    }
    const current = (await getLocal(CONFIG_KEY, {})) || {};
    await setLocal(CONFIG_KEY, mergeFollowingProfile(current, values));
    setStatus(status, "Saved.", "ok");
  });

  el("reset").addEventListener("click", async () => {
    const current = { ...((await getLocal(CONFIG_KEY, {})) || {}) };
    for (const key of Object.keys(SETTINGS)) delete current[key];
    await setLocal(CONFIG_KEY, current);
    fill(current);
    setStatus(status, "Defaults restored (upload checks follow the safety profile again).", "ok");
  });
}

if (typeof document !== "undefined") main();
