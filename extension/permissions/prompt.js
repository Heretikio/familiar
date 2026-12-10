// Familiar fork, permissions: the prompt window.
//
// Renders the oldest pending prompt from chrome.storage.session and sends the
// answer to the worker. Every string comes from a web page or a model, so it
// is only ever set with textContent. Enter is deliberately not bound to any
// allow button (a key press meant for another window must not approve
// anything); Escape declines. The buttons stay disabled for a moment after a
// prompt appears, so a click aimed at the window underneath cannot land on one.

import { PENDING_KEY, describePrompt } from "../familiar/permissions/prompts.js";

const ARM_DELAY_MS = 700;

const main = document.getElementById("prompt");
const queue = document.getElementById("queue");
let current = null;
let armAt = 0; // when the current prompt's buttons may be used

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function answer(decision) {
  if (!current) return;
  const id = current.id;
  for (const b of main.querySelectorAll("button")) b.disabled = true;
  try {
    await chrome.runtime.sendMessage({ familiar: "permissions:decide", promptId: id, decision });
  } catch {}
  // Re-read even when the worker refused (a stale prompt), so the window
  // never sits with dead buttons.
  load();
}

function render(prompts) {
  main.replaceChildren();
  queue.textContent = "";
  const list = Array.isArray(prompts) ? prompts.slice().sort((a, b) => a.createdAt - b.createdAt) : [];
  const p = list[0] || null;
  const same = !!(current && p && current.id === p.id);
  current = p;
  if (p && !same) armAt = Date.now() + ARM_DELAY_MS;
  if (!p) {
    main.appendChild(el("p", "empty", "No permission is waiting. This window closes by itself."));
    return;
  }
  const view = describePrompt(p);
  const h = el("h1", "", view.title);
  h.tabIndex = -1;
  main.appendChild(h);

  const dl = el("dl");
  for (const [label, text] of view.rows) {
    if (!text) continue;
    dl.appendChild(el("dt", "", label));
    dl.appendChild(el("dd", "", text));
  }
  main.appendChild(dl);

  if (view.plan) {
    const box = el("div", "agent");
    box.appendChild(el("div", "label", "Approach, as the agent describes it:"));
    const ol = el("ol", "approach");
    for (const step of view.plan) ol.appendChild(el("li", "", step));
    box.appendChild(ol);
    main.appendChild(box);
  } else if (view.agentSays) {
    const box = el("div", "agent");
    box.appendChild(el("div", "label", "The agent describes this as:"));
    box.appendChild(el("div", "text", view.agentSays));
    main.appendChild(box);
  }

  if (view.why) main.appendChild(el("p", "why", view.why));

  const row = el("div", "buttons");
  for (const b of view.buttons) {
    const btn = el("button", b.primary ? "" : "sec", b.label);
    btn.type = "button";
    btn.dataset.decision = b.decision;
    btn.disabled = true;
    btn.addEventListener("click", () => answer(b.decision));
    btn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && b.decision !== "decline") e.preventDefault();
    });
    row.appendChild(btn);
  }
  main.appendChild(row);
  setTimeout(() => {
    for (const btn of row.querySelectorAll("button")) btn.disabled = false;
  }, Math.max(0, armAt - Date.now()));
  if (!same) h.focus();

  if (list.length > 1) queue.textContent = `${list.length - 1} more waiting after this one.`;
}

async function load() {
  try {
    const got = await chrome.storage.session.get(PENDING_KEY);
    const v = got[PENDING_KEY];
    render(v && Array.isArray(v.prompts) ? v.prompts : []);
  } catch {
    render([]);
  }
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && current) {
    e.preventDefault();
    answer("decline");
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes[PENDING_KEY]) load();
});

load();
