// Familiar agent package: tool schemas for the MCP server.
//
// The extension answers every tool here (extension/familiar/agent/). Without a
// schema in this file an MCP client never sees a new tool, and the server
// strips parameters it does not know, so every new parameter is declared too.
// Schemas stay flat: a small local model fills simple ones far more reliably.
//
// computer is extended by two other packages: this file never touches it.

const TAB = "Tab ID. It has to be a tab of this session's group; call tabs_context_mcp if you have none.";

/** A string that holds JSON becomes the value it holds; anything else is unchanged. */
export function parseIfJson(v) {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/** "true" / "false" as a boolean; anything else is unchanged. */
export function boolIfString(v) {
  if (v === "true") return true;
  if (v === "false") return false;
  return v;
}

/** A numeric string as a number; anything else is unchanged. */
export function numberIfString(v) {
  return typeof v === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : v;
}

/** One batch item as a weak model may write it: a JSON string, or "tool" for "name". */
export function fixBatchItem(v) {
  const item = parseIfJson(v);
  if (item && typeof item === "object" && !Array.isArray(item) && typeof item.name !== "string" && typeof item.tool === "string") {
    return { ...item, name: item.tool };
  }
  return item;
}

export function extendTools(api) {
  const { z } = api;

  // The MCP server validates arguments against this schema before the
  // extension sees them, so a batch whose input (or whole item, or whole
  // list) arrived as a JSON string would be refused here, and the extension's
  // own forgiveness would never run. Small local models write nested
  // arguments as strings often. z.preprocess repairs the value first and
  // leaves the published JSON schema unchanged.
  // Same idea for the parameters this package adds: "true" and "12000" sent
  // as strings are repaired, the published type stays boolean / number.
  const flag = () => z.preprocess(boolIfString, z.boolean());
  const optionalFlag = () => z.preprocess(boolIfString, z.boolean().optional());
  const optionalNumber = () => z.preprocess(numberIfString, z.number().optional());

  const batchItem = z.preprocess(
    fixBatchItem,
    z
      .object({
        name: z
          .string()
          .optional()
          .describe('Which tool to call, such as "navigate", "computer" or "find". An item without a name but with an "action" key is taken as a computer action.'),
        input: z
          .preprocess(parseIfJson, z.record(z.any()).optional())
          .describe("The same arguments that tool takes when called by itself, tabId included.")
      })
      .passthrough()
  );

  api.addTool({
    name: "browser_batch",
    description:
      "Run a list of browser steps in a single request. Give each step as {name, input}: the tool to call and the arguments it takes on its own. " +
      "Steps run in order, one at a time. By default the list stops at the first step that fails; with continueOnError true the remaining steps still run after a failure. " +
      "The result always ends with a status per step (ok, error with its message, refused when nothing was sent, or skipped), so you can see exactly what ran. " +
      "With continueOnError, typing and keys that follow a refused click on the same tab are skipped until the next click or navigate there, so they never land in the wrong field. " +
      "It saves round trips when the next few steps are already clear, such as opening a page, filling a field and taking a screenshot. " +
      "Each step passes the same permission checks as a direct call. Screenshots appear among the results in step order, and coordinates in a step mean the last screenshot taken before this request. " +
      "A list may not contain browser_batch itself. The limit is 25 items (setting batch_max_actions).",
    paramShape: {
      actions: z
        .preprocess(parseIfJson, z.array(batchItem).min(1))
        .describe('Calls to make, in order. Example: [{"name": "navigate", "input": {"url": "example.com", "tabId": 1}}, {"name": "computer", "input": {"action": "screenshot", "tabId": 1}}].'),
      continueOnError: optionalFlag().describe(
        "true: keep going after a step fails and run the rest (useful for independent steps, such as visiting a list of pages). Default false: stop at the first failure. A time limit or a cancel still stops the list."
      )
    }
  });

  api.addTool({
    name: "handle_dialog",
    description:
      "Answer a JavaScript dialog (alert, confirm, prompt, or a leave-page warning) that is blocking a tab. Tools called on that tab report Error [dialog_open] until it is answered. " +
      "accept true presses OK (or leaves the page); false presses Cancel (or stays).",
    paramShape: {
      tabId: z.number().describe(TAB),
      accept: flag().describe("true = OK / leave the page, false = Cancel / stay."),
      prompt_text: z.string().optional().describe("For a prompt dialog: the text to answer with (only used when accept is true).")
    }
  });

  api.addTool({
    name: "wait_for",
    description:
      "Wait until the page shows some text, stops showing some text, or its URL contains a string. Checks every 250 ms and answers as soon as the condition holds. " +
      "Use this instead of a fixed wait. Give at least one of text, text_gone, url_contains (all given must hold).",
    paramShape: {
      tabId: z.number().describe(TAB),
      text: z.string().optional().describe("Wait until this text is visible on the page (case-insensitive)."),
      text_gone: z.string().optional().describe("Wait until this text is no longer visible."),
      url_contains: z.string().optional().describe("Wait until the tab's URL contains this string."),
      timeout_s: optionalNumber().describe("Give up after this many seconds. Default 10, at most 30.")
    }
  });

  api.addTool({
    name: "wait_for_selector",
    description:
      "Wait until an element matching a CSS selector is on the page and visible, or with gone: true until none is left. Checks every 250 ms and answers as soon as it holds, " +
      "with the number of matches and the first one's ref and click point, ready for the next action. Looks inside open shadow trees and same-origin frames too. " +
      "Use it instead of a fixed wait when you know the element, for example a dialog or a submit button that appears after a click.",
    paramShape: {
      tabId: z.number().describe(TAB),
      selector: z.string().describe('A CSS selector, as document.querySelector takes it, such as "div[role=dialog]" or "form button[type=submit]".'),
      text: z.string().optional().describe("Only elements whose visible text (or aria-label) contains this, case-insensitive."),
      visible: optionalFlag().describe("Count only elements that are rendered, have a size and are not fully transparent. Default true; false accepts any element in the DOM."),
      gone: optionalFlag().describe("Wait until no element matches instead (a spinner or a dialog going away). Default false."),
      timeout_s: optionalNumber().describe("Give up after this many seconds. Default 10, at most 30.")
    }
  });

  api.addParams("read_page", {
    viewport_only: optionalFlag().describe("Only elements that are at least partly inside the visible viewport. Default false."),
    diff: optionalFlag().describe("Only what changed since the previous read_page of this tab with the same options: '+ ' new or changed lines, '- ' gone lines. Default false.")
  });
  api.setDescription(
    "read_page",
    "Return the page as an accessibility tree, one line per element in the form role \"name\" [ref_N] attributes, followed by the viewport size. " +
      "Output stops at max_chars (setting read_page_max_chars, default 50000), cut at a line break, with a note on how much was dropped. " +
      'filter "interactive" keeps buttons, links, inputs and other things you can act on; viewport_only keeps what is on screen; ref_id reads one subtree; diff shows only what changed. ' +
      "Without a known tab id, call tabs_context_mcp first."
  );

  api.addParams("get_page_text", {
    max_chars: optionalNumber().describe("Maximum characters of page text to return (default: setting page_text_max_chars, 50000). Longer text is cut at a word boundary with a note.")
  });
  api.setDescription(
    "get_page_text",
    "Return the page as plain text with the markup removed, preferring the main article when there is one; suited to articles, posts and other prose pages. " +
      "Output stops at max_chars. Text a person cannot see is skipped, and the result says how much. Without a known tab id, call tabs_context_mcp first."
  );

  api.addParams("javascript_tool", {
    text: z
      .string()
      .optional()
      .describe(
        "The script to run in the page. Its final expression is returned on its own, so end with the value you want: write 'document.title', not 'return document.title'. " +
          "The script may read and change the DOM and call the page's own functions. Leave it out to read a kept result with run_id or saved values with read_store."
      ),
    timeout_s: optionalNumber().describe(
      "How many seconds to wait for the script, its promise included. Default 20, at most 120. When the wait runs out a script that is waiting (an await, a timer, a fetch) is not stopped: it keeps running, and its value is kept under the run id the result gives. " +
        "With run_id: how long to wait for that run to end (default: answer at once)."
    ),
    run_id: z
      .string()
      .optional()
      .describe("Instead of text: the run id a script_timeout result gave. Answers with that script's value (or its error) once it has ended, or says it is still running."),
    read_store: optionalFlag().describe(
      "Instead of text: true to read every value scripts on this tab saved with familiar.store.set. They are kept outside the page, so page loads and redirects do not lose them."
    ),
    store_key: z.string().optional().describe("Instead of text: read the one saved value with this key.")
  });
  api.setDescription(
    "javascript_tool",
    "Run JavaScript inside the page, with access to its DOM, window and global variables. The value of the final expression is sent back; a thrown error comes back with its line and column. " +
      "A first line says what the value is; a string comes back as it is (no JSON quotes), and a string holding JSON comes back once as that JSON, so there is no need to JSON.stringify a result. " +
      "Each call runs in a scope of its own: its top-level const, let and class are gone afterwards, so the next call may use the same names. To keep a value for a later call, put it on window on purpose (window.rows = ...). " +
      "Top-level await works in Chrome. On Firefox it is a SyntaxError: put the await inside an async function and end with its promise, for example (async () => (await fetch(url)).status)(). " +
      "To get several values from one run, end with an object or array, for example ({ title: document.title, rows }). Long results are cut (setting js_result_max_chars, default 20000): a long array or object at whole items, with a note saying which are shown and how to get the rest. " +
      "Familiar waits 20 s for a script (timeout_s for up to 120). If that runs out the call fails with script_timeout and a run id: the script keeps running in the page, Familiar keeps its value when it ends, and run_id reads it later. " +
      "(script_stopped instead means the page was still busy and Chrome stopped the script part way.) Check the page before running anything again. " +
      "A page load or redirect ends a running script; to keep data across one, the script saves it as it goes with await familiar.store.set(key, value) (JSON, up to 256 KB a value), " +
      "which Familiar keeps for the tab outside the page until the tab closes (2 hours at most). Read it back with read_store: true or store_key; scripts cannot read it, so one site's data never reaches another site's page. " +
      "Pages whose security policy forbids eval work too (on Firefox once the user has allowed user scripts; until then the call fails with csp_blocks_eval), but code that itself calls eval or new Function is refused there. " +
      "Without a known tab id, call tabs_context_mcp first."
  );

  api.setDescription(
    "read_console_messages",
    "Fetch what a tab has written to its console (console.log, console.error, console.warn and the like), for tracking down script errors or reading an app's own logging. " +
      "Messages come from the tab's current site only. Each entry is cut to 500 characters and the whole list to log_max_chars. " +
      "Without a known tab id, call tabs_context_mcp first. Pass a pattern whenever you can: unfiltered output is often long and mostly noise."
  );

  api.setDescription(
    "read_network_requests",
    "List the HTTP requests a tab has made (XHR, fetch, documents, images and so on), cross-origin ones included, to check API traffic or see what a page loads. " +
      "The list starts over when the tab moves to another domain. " +
      "Secrets in URLs (token, key, password, signature, user:pass@ and similar) are shown as REDACTED, and urlPattern is matched against the redacted URL. " +
      "Without a known tab id, call tabs_context_mcp first."
  );
}

// browser_batch may run many actions; the extension stops it by 170 s itself.
// javascript_tool may wait up to 120 s for a script (timeout_s), plus a
// permission prompt before it runs.
export const timeouts = { browser_batch: 180000, javascript_tool: 180000 };
