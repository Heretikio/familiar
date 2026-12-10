// "Save as shortcut" on each recording in the Recorder page: turns the
// recording's trace into a shortcut draft and opens it on the Shortcuts
// settings page for review. Nothing is saved until the owner presses Save
// there.
//
// Builds its button with createElement and textContent only.

import { traceToShortcut, draftLink } from "../familiar/shortcuts/from-recording.js";

/** Add the button to one rendered session (a .sess element). */
export function addSaveAsShortcut(sessionEl, session) {
  const row = sessionEl && sessionEl.querySelector(".pathrow");
  if (!row || !session || !session.trace) return null;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "save-sc";
  btn.textContent = "Save as shortcut";
  btn.title = "Turn this recording into a replayable shortcut. It opens for review first.";
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    window.open(draftLink(traceToShortcut(session.trace)), "_blank");
  });
  row.appendChild(btn);
  return btn;
}
