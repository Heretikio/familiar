// Shared helpers for the Familiar settings pages.
//
// Every work package ships its own page in this folder (see PAGES) and imports
// this file for the navigation bar and storage access, so the pages look and
// behave alike without any of them editing a shared page.

export const PAGES = [
  { file: "get-started.html", label: "Get started" },
  { file: "index.html", label: "Overview" },
  { file: "llm.html", label: "Chat model" },
  { file: "permissions.html", label: "Permissions and safety" },
  { file: "media.html", label: "Uploads and capture" },
  { file: "shortcuts.html", label: "Shortcuts" },
  { file: "sessions.html", label: "Sessions and browsers" },
  { file: "agent.html", label: "Page reading" }
];

async function pageExists(file) {
  try {
    const res = await fetch(chrome.runtime.getURL(`settings/${file}`), { method: "HEAD" });
    return res.ok;
  } catch {
    return false;
  }
}

/** Insert the navigation bar at the top of .wrap (or body). */
export async function mountNav(currentFile) {
  const nav = document.createElement("nav");
  nav.className = "familiar-nav";
  nav.setAttribute("aria-label", "Familiar settings");
  for (const page of PAGES) {
    const a = document.createElement("a");
    a.href = page.file;
    a.textContent = page.label;
    if (page.file === currentFile) a.setAttribute("aria-current", "page");
    nav.appendChild(a);
    if (page.file !== currentFile) {
      pageExists(page.file).then((ok) => {
        if (!ok) {
          a.classList.add("missing");
          a.title = "Not part of this build";
        }
      });
    }
  }
  const recorder = document.createElement("a");
  recorder.href = "../recorder/options.html";
  recorder.textContent = "Recorder and audits";
  nav.appendChild(recorder);
  const host = document.querySelector(".wrap") || document.body;
  host.insertBefore(nav, host.firstChild);
  return nav;
}

export async function getLocal(key, fallback = null) {
  const got = await chrome.storage.local.get(key);
  return got[key] === undefined ? fallback : got[key];
}

export async function setLocal(key, value) {
  await chrome.storage.local.set({ [key]: value });
}

/** Run fn(newValue) whenever a chrome.storage.local key changes. */
export function onLocalChange(key, fn) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[key]) fn(changes[key].newValue);
  });
}

/** Show a short status message next to a control. kind: "ok" | "err" | "warn" | "". */
export function setStatus(el, message, kind = "") {
  if (!el) return;
  el.textContent = message;
  el.className = `status ${kind}`.trim();
}

/** Ask the service worker something. Resolves to its reply, or null. */
export async function askWorker(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch {
    return null;
  }
}
