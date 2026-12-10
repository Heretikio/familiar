// The agent package's settings, as plain data. Imported by index.js (to
// register them with the worker) and by settings/agent.js (to build the form),
// so the two cannot drift apart. No chrome.* here.
//
// Each validate accepts only the natural type (review rule R8): set_config
// stores whatever it is given, and the registry falls back to the default when
// validate says no. The set_config feedback wrapper (config-feedback.js) then
// tells the caller, instead of letting a "Set" message hide the fallback.

const intIn = (lo, hi) => (v) => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
const oneOf = (...values) => (v) => typeof v === "string" && values.includes(v);
const bool = (v) => typeof v === "boolean";

export const SETTINGS = [
  {
    key: "read_page_default_filter",
    default: "all",
    kind: "enum",
    values: ["all", "interactive"],
    validate: oneOf("all", "interactive"),
    description:
      'Filter read_page uses when the call does not pass one: "all" (default, every element) or "interactive" (buttons, links, inputs and other things you can act on).'
  },
  {
    key: "read_page_max_chars",
    default: 50000,
    kind: "int",
    min: 1000,
    max: 500000,
    validate: intIn(1000, 500000),
    description:
      "Character budget read_page uses when the call does not pass max_chars. Whole number from 1000 to 500000. Default 50000."
  },
  {
    key: "page_text_max_chars",
    default: 50000,
    kind: "int",
    min: 1000,
    max: 500000,
    validate: intIn(1000, 500000),
    description:
      "Character budget get_page_text uses when the call does not pass max_chars. Whole number from 1000 to 500000. Default 50000."
  },
  {
    key: "page_text_include_hidden",
    default: false,
    kind: "bool",
    validate: bool,
    description:
      "true: get_page_text also returns text a person cannot see (display none, visibility hidden, aria-hidden, zero size, opacity 0). Default false."
  },
  {
    key: "js_result_max_chars",
    default: 20000,
    kind: "int",
    min: 500,
    max: 500000,
    validate: intIn(500, 500000),
    description: "Cap on a javascript_tool result, in characters. Whole number from 500 to 500000. Default 20000."
  },
  {
    key: "log_max_chars",
    default: 20000,
    kind: "int",
    min: 500,
    max: 500000,
    validate: intIn(500, 500000),
    description:
      "Cap on read_console_messages and read_network_requests output, in characters. Whole number from 500 to 500000. Default 20000."
  },
  {
    key: "batch_max_actions",
    default: 25,
    kind: "int",
    min: 1,
    max: 100,
    validate: intIn(1, 100),
    description: "Largest browser_batch accepted, in actions. Whole number from 1 to 100. Default 25."
  },
  {
    key: "batch_max_images",
    default: 3,
    kind: "int",
    min: 0,
    max: 20,
    validate: intIn(0, 20),
    description:
      "Images a browser_batch result keeps (the last ones; earlier ones become a one-line note). Whole number from 0 to 20. Default 3."
  },
  {
    key: "batch_time_budget_s",
    default: 100,
    kind: "int",
    min: 5,
    max: 170,
    validate: intIn(5, 170),
    description:
      "browser_batch does not start another action once this many seconds have passed. Whole number from 5 to 170. Default 100."
  },
  {
    key: "batch_final_state",
    default: "summary",
    kind: "enum",
    values: ["none", "summary"],
    validate: oneOf("none", "summary"),
    description:
      '"summary" (default): browser_batch ends with one line naming the title and URL of the tab it last acted on. "none": no such line.'
  },
  {
    key: "action_feedback",
    default: "changes",
    kind: "enum",
    values: ["off", "changes", "always"],
    validate: oneOf("off", "changes", "always"),
    description:
      'What an action (click, type, key, drag, scroll, form_input, navigate, javascript_tool) adds to its result: "changes" (default) one line when the URL or title changed, a tab opened or a dialog appeared; "always" also the current title and URL when nothing changed; "off" nothing.'
  },
  {
    key: "js_dialogs",
    default: "manual",
    kind: "enum",
    values: ["manual", "accept", "dismiss"],
    validate: oneOf("manual", "accept", "dismiss"),
    description:
      'What happens when a page opens alert, confirm, prompt or a leave-page dialog: "manual" (default) tools report Error [dialog_open] and you answer with handle_dialog; "accept" or "dismiss" answers it at once and says so in the next result.'
  }
];

/** The recommended values for a small local model (docs/guide/agent.md). */
export const LOCAL_MODEL_PROFILE = {
  read_page_default_filter: "interactive",
  read_page_max_chars: 12000,
  page_text_max_chars: 12000,
  batch_max_images: 1
};

export function registerSettings(familiar) {
  for (const s of SETTINGS) {
    familiar.registerConfig(s.key, { description: s.description, default: s.default, validate: s.validate });
  }
}
