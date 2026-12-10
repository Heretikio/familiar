// Familiar agent package: make every round trip count for a small model.
//
//   browser_batch          a list of tool calls answered as one request (batch.js)
//   read_page, get_page_text  budgets, boundary truncation, diff (page.js)
//   find                   scored multi-word matching (find.js, content.js)
//   javascript_tool        top-level await, result cap (javascript.js)
//   console / network      caps, redaction, current site only (logs.js)
//   handle_dialog          JavaScript dialogs fail fast and get answered (dialogs.js)
//   change summary         what an action changed (observe.js)
//   set_config feedback    no "Set" for a value that is not in effect (config-feedback.js)
//   wait_for               wait for a condition, not a fixed sleep (wait.js)
//   wait_for_selector      wait for a CSS selector to match, or to stop matching (wait.js)
//   background tabs        selected before input when safe, else a note (tab-front.js)
//   screenshot dialogs     open dialogs named after a screenshot (screen-dialogs.js)
//   human checks           a captcha or bot-check page is named as one (human-check.js)
//
// install() is synchronous and registers every chrome.* listener before it
// returns, as Manifest V3 requires.

import { registerSettings } from "./settings.js";
import { installBatch } from "./batch.js";
import { installPage } from "./page.js";
import { installFind } from "./find.js";
import { installJavascript } from "./javascript.js";
import { installLogs } from "./logs.js";
import { installDialogs } from "./dialogs.js";
import { installObserve } from "./observe.js";
import { installConfigFeedback } from "./config-feedback.js";
import { installWait } from "./wait.js";
import { installTabFront } from "./tab-front.js";
import { installScreenDialogs } from "./screen-dialogs.js";
import { installHumanCheck } from "./human-check.js";

export function install(familiar) {
  registerSettings(familiar);

  // The host forwards a client's cancel as { type: "tool_cancel", id }. The
  // batch (and the shortcuts runner) listen for the event, not the message.
  familiar.onNativeMessage("tool_cancel", (m) => familiar.emit("tool:cancel", { requestId: m && m.id }));

  // Wrappers at order 200 apply in registration order, the first closest to
  // the tool: the change summary sits inside the dialog check, so a call that
  // fails fast on an open dialog never takes before/after snapshots.
  installConfigFeedback(familiar);
  installObserve(familiar);
  installDialogs(familiar);
  installTabFront(familiar);
  installScreenDialogs(familiar);

  installBatch(familiar);
  installPage(familiar);
  installFind(familiar);
  installJavascript(familiar);
  installLogs(familiar);
  installWait(familiar);
  installHumanCheck(familiar);
}
