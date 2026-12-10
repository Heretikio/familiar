// The browser tools an MCP client sees: name, description and zod parameter
// shape for each. Kept apart from the server so the plain stdio server, the
// code-mode servers and the tests all read one list.
//
// Exports:
//   TOOLS                  [{ name, description, paramShape }], built-ins first,
//                          then whatever host/tools/*.js adds or changes
//   toolInputJsonSchema    one tool's parameters as JSON Schema
//   toolsAsJsonSchemaList  every tool as { name, description, inputSchema }
//   generateTsApi          a TypeScript declaration block for code mode

import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { loadModules } from "./familiar/load.js";

// Every parameter that names a tab says the same thing about where it may come from.
const tabId = (what) => z.number().describe(`${what} It has to be a tab of this session's group; call tabs_context_mcp if you have none.`);

// Shared ending for tools that act on one tab.
const NEED_TAB = "Without a known tab id, call tabs_context_mcp first.";

// One line per bullet; joined with newlines so the client shows a list.
const bullets = (lead, items) => [lead, ...items.map((s) => `* ${s}`)].join("\n");

const COMPUTER_ACTIONS = bullets("Which action to run:", [
  "`left_click`: primary-button click at `coordinate`.",
  "`right_click`: secondary-button click at `coordinate`, usually to open a context menu.",
  "`double_click`: two quick primary clicks at `coordinate`.",
  "`triple_click`: three quick primary clicks at `coordinate`.",
  "`type`: enter the string given in `text` into the element that has focus, key by key. Refused, with nothing sent, when what has focus takes no text (a select, listbox, grid, tree or menu still gets the keys, for type-ahead). The field is checked afterwards: the result names it when the text is there, is an error with applied: false when nothing or only part of it landed, and says not verified when the field could not be read.",
  "`screenshot`: capture what the tab shows.",
  "`wait`: pause for `duration` seconds.",
  "`scroll`: turn the wheel at `coordinate` towards `scroll_direction` (up, down, left or right).",
  "`insert_text`: put all of `text` into the element that has focus in one step, at the caret (replacing any selection), with no key events and without the system clipboard. Suits long text and rich text editors. Refused, like `type`, when what has focus takes no text. The result opens with \"Inserted\" only when the field was read back and holds the text; nothing or part of it landing is an error with applied: false, and a field that could not be read is reported as not verified.",
  "`key`: send the key or key combination given in `text`. A paste shortcut (cmd+v, ctrl+v) inserts whatever the system clipboard holds, which Familiar does not set; use `insert_text` for known text.",
  "`left_click_drag`: press at `start_coordinate`, move to `coordinate`, release.",
  "`zoom`: capture only `region`, for a closer look.",
  "`scroll_to`: bring the element `ref` (from read_page or find) into view.",
  "`hover`: rest the pointer on `coordinate` or `ref` without clicking, which opens tooltips, menus and other hover effects."
]);

export const TOOLS = [
  {
    name: "tabs_context_mcp",
    description:
      "List the tabs of the MCP tab group together with their ids. Call this once before any other browser tool so you know which tabs you may use. " +
      "Begin each new conversation in a fresh tab made with tabs_create_mcp, and only work in a tab that already exists when the user asks for that.",
    paramShape: {
      createIfEmpty: z
        .boolean()
        .optional()
        .describe(
          "When no MCP tab group exists yet, open a new window holding a group with one blank tab for this conversation. Has no effect once the group exists."
        )
    }
  },
  {
    name: "tabs_create_mcp",
    description:
      "Open a blank tab inside the MCP tab group. Call tabs_context_mcp at least once beforehand so you know which tabs already exist.",
    paramShape: {}
  },
  {
    name: "debug_timings",
    description:
      "Latency diagnostics. Returns one line of JSON: the recent per-call timings the extension kept (tool, tab, duration; javascript_tool entries split the time spent attaching from the time spent evaluating), " +
      "plus a snapshot of how the browser is scheduling the MCP group's tabs right now (active, audible, discarded, frozen, and each window's state and focus). " +
      "The timings survive a restart of the extension's background worker, so a gap or a reset boot time shows up here. Use it when calls are slower than expected or vary a lot.",
    paramShape: {
      limit: z.number().optional().describe("How many of the most recent timing entries to return. Default 200, at most 600."),
      clear: z.boolean().optional().describe("Empty the timing record after reading it. Default false.")
    }
  },
  {
    name: "tabs_close_mcp",
    description:
      "Close tabs of the MCP tab group for good: one by tabId or several by tabIds. Tabs outside the group are left alone. " +
      "When the last tab of the group goes, the group and its window go with it; a later tabs_context_mcp call with createIfEmpty: true sets up a fresh group.",
    paramShape: {
      tabId: z.number().optional().describe("One tab to close."),
      tabIds: z.array(z.number()).optional().describe("Several tabs to close in one call.")
    }
  },
  {
    name: "navigate",
    description: `Load a URL in a tab, or step back or forward through its history. ${NEED_TAB}`,
    paramShape: {
      url: z
        .string()
        .describe('Where to go, with or without a scheme (https:// is assumed when there is none). Pass "back" or "forward" to move through history instead.'),
      tabId: tabId("Tab to load the URL in.")
    }
  },
  {
    name: "computer",
    description: bullets(`Drive the page with mouse and keyboard input, and capture screenshots. ${NEED_TAB}`, [
      "Before clicking something such as an icon, look at a screenshot to find out where it is.",
      "If a click on a link or control did nothing, even after waiting, move the click point so it lands squarely on the target.",
      "Aim at the middle of buttons, links and icons rather than at their borders, unless told otherwise.",
      "After a left, double or triple click, the result's last line names the element that has focus and whether it takes text, so you know if a following type will land."
    ]),
    paramShape: {
      action: z
        .enum([
          "left_click",
          "right_click",
          "double_click",
          "triple_click",
          "type",
          "insert_text",
          "screenshot",
          "wait",
          "scroll",
          "key",
          "left_click_drag",
          "zoom",
          "scroll_to",
          "hover"
        ])
        .describe(COMPUTER_ACTIONS),
      tabId: tabId("Tab the action happens in."),
      coordinate: z
        .array(z.number())
        .min(2)
        .max(2)
        .optional()
        .describe(
          "[x, y] in viewport pixels, x counted from the left edge and y from the top. Needed by `scroll` and by the four click actions (left, right, double and triple); for `left_click_drag` it is where the drag ends."
        ),
      duration: z.number().min(0).max(30).optional().describe("Seconds to pause for `wait` (required there), 30 at most."),
      modifiers: z
        .string()
        .optional()
        .describe(
          'Keys held down during a click: "ctrl", "shift", "alt", "cmd" (same as "meta") or "win" (same as "windows"). Join several with "+", as in "ctrl+shift" or "cmd+alt".'
        ),
      ref: z
        .string()
        .optional()
        .describe('An element ref such as "ref_1", as returned by read_page or find. `scroll_to` needs one; click actions accept one in place of `coordinate`.'),
      region: z
        .array(z.number())
        .min(4)
        .max(4)
        .optional()
        .describe(
          "[x0, y0, x1, y1] for `zoom` (required there): the top-left and bottom-right corners of the area to capture, in viewport pixels. Handy for small text, icons and buttons."
        ),
      repeat: z
        .number()
        .min(1)
        .max(100)
        .optional()
        .describe(
          "For `key` only: how many times to send the key sequence, a whole number from 1 to 100 (default 1). Saves calls when stepping through a list with the arrow keys and the like."
        ),
      scroll_direction: z.enum(["up", "down", "left", "right"]).optional().describe("Which way `scroll` moves the page; required for `scroll`."),
      scroll_amount: z.number().min(1).max(10).optional().describe("How many wheel notches `scroll` turns; 3 when left out."),
      start_coordinate: z
        .array(z.number())
        .min(2)
        .max(2)
        .optional()
        .describe("[x, y] where `left_click_drag` presses the button."),
      text: z
        .string()
        .optional()
        .describe(
          'For `type` and `insert_text`, the text to enter. For `key`, one or more keys separated by spaces, such as "Backspace Backspace Delete". Shortcuts use the platform modifier: "cmd" on macOS, "ctrl" on Windows and Linux (so "cmd+a" or "ctrl+a" selects everything).'
        ),
      save_to_disk: z
        .boolean()
        .optional()
        .describe(
          "For `screenshot` and `zoom` only. Also store the captured image as a file on this computer and include its absolute path in the result, for example to attach it somewhere later. Default false."
        )
    }
  },
  {
    name: "find",
    description:
      'Locate page elements from a plain-language description, either of what they are for ("search bar", "login button") or of the text they show ("organic mango product"). ' +
      `Gives back at most 20 hits, each with a ref that other tools accept; when there are more, you are told to narrow the query. ${NEED_TAB}`,
    paramShape: {
      query: z.string().describe('What to look for, in plain words, for example "search bar", "add to cart button" or "product title containing organic".'),
      tabId: tabId("Tab to look in.")
    }
  },
  {
    name: "form_input",
    description:
      "Fill in a form control or a rich text editor (a contenteditable area), picked by the ref that read_page or find gave it. " +
      "Afterwards the field is read back: the result says applied: true only when the field holds the value, line breaks included, and is an error with applied: false and what the field holds when it does not, " +
      `so a value the page threw away is never reported as entered. ${NEED_TAB}`,
    paramShape: {
      ref: z.string().describe('The control\'s ref from read_page or find, such as "ref_1".'),
      value: z
        .union([z.string(), z.boolean(), z.number()])
        .describe("What to put in the control: true or false for a checkbox, an option's value or visible text for a select, a string or number for anything else."),
      tabId: tabId("Tab holding the control.")
    }
  },
  {
    name: "get_page_text",
    description: `Return the page as plain text with the markup removed, preferring the main article when there is one. Suited to articles, posts and other pages that are mostly prose. ${NEED_TAB}`,
    paramShape: {
      tabId: tabId("Tab to read.")
    }
  },
  {
    name: "gif_creator",
    description:
      "Record browser actions (clicks, scrolls, navigation) in the tab's group and turn them into an animated GIF, with optional overlays such as click markers, step captions, a progress bar and a watermark. " +
      "Take a screenshot right after starting, so the first frame shows where you began, and another right before stopping, so the last frame shows the result. " +
      "To export, pass 'coordinate' to drop the GIF onto a page element, or 'download: true' to save it through the browser.",
    paramShape: {
      action: z
        .enum(["start_recording", "stop_recording", "export", "clear"])
        .describe("'start_recording' begins capturing frames, 'stop_recording' ends capturing and keeps them, 'export' builds the GIF and delivers it, 'clear' throws the frames away."),
      tabId: z.number().describe("Any tab of the group the recording belongs to."),
      download: z.boolean().optional().describe("Set to true together with 'export' so the browser saves the GIF as a download. Not used by other actions."),
      filename: z.string().optional().describe("Name for the exported file; 'recording-[timestamp].gif' when left out. Used by 'export' only."),
      options: z
        .object({
          showClickIndicators: z.boolean().optional().describe("Mark each click with an orange ring (default: true)"),
          showDragPaths: z.boolean().optional().describe("Draw a red arrow along each drag (default: true)"),
          showActionLabels: z.boolean().optional().describe("Caption each step in a dark label (default: true)"),
          showProgressBar: z.boolean().optional().describe("Run an orange bar along the bottom edge to show progress (default: true)"),
          showWatermark: z.boolean().optional().describe("Add a small \"Familiar\" mark to the frames (default: false)"),
          quality: z.number().optional().describe("Encoder quality from 1 to 30: lower values look better and take longer to encode. Default: 10")
        })
        .optional()
        .describe(
          "Overlay and encoder settings for 'export': showClickIndicators, showDragPaths, showActionLabels and showProgressBar (booleans, on by default), showWatermark (boolean, off by default) and quality (1 to 30, default 10)."
        )
    }
  },
  {
    name: "javascript_tool",
    description:
      "Run JavaScript inside the page, with access to its DOM, window and global variables. The value of the final expression is sent back, and so is any error the code throws. " +
      NEED_TAB,
    paramShape: {
      action: z.literal("javascript_exec").describe("Always 'javascript_exec'."),
      text: z
        .string()
        .describe(
          "The script to run in the page. Its final expression is returned on its own, so end with the value you want: write 'document.title', not 'return document.title'. " +
            "The script may read and change the DOM and call the page's own functions."
        ),
      tabId: tabId("Tab to run the script in.")
    }
  },
  {
    name: "read_console_messages",
    description:
      "Fetch what a tab has written to its console (console.log, console.error, console.warn and the like), for tracking down script errors or reading an app's own logging. " +
      `Only messages from the domain the tab has open now are kept. ${NEED_TAB} Pass a pattern whenever you can: unfiltered output is often long and mostly noise.`,
    paramShape: {
      tabId: tabId("Tab whose console to read."),
      pattern: z
        .string()
        .optional()
        .describe(
          "Regular expression; only matching messages are returned, for example 'error|warning' for problems or 'MyApp' for one app's lines. Leaving it out tends to return far more than you need."
        ),
      limit: z.number().optional().describe("Most messages to return; 100 by default. Raise it only when you really need more."),
      onlyErrors: z.boolean().optional().describe("When true, return only errors and exceptions. Default false, which includes every level."),
      clear: z.boolean().optional().describe("When true, empty the stored messages once they are returned, so the next call shows only new ones. Default false.")
    }
  },
  {
    name: "read_network_requests",
    description:
      "List the HTTP requests a tab has made (XHR, fetch, documents, images and so on), cross-origin ones included, to check API traffic or see what a page loads. " +
      `The list starts over when the tab moves to another domain. ${NEED_TAB}`,
    paramShape: {
      tabId: tabId("Tab whose requests to list."),
      urlPattern: z
        .string()
        .optional()
        .describe("Substring the request URL has to contain, for example '/api/' for API calls or 'example.com' for one host. Leave it out to get everything."),
      limit: z.number().optional().describe("Most requests to return; 100 by default. Raise it only when you really need more."),
      clear: z.boolean().optional().describe("When true, empty the stored requests once they are returned, so the next call shows only new ones. Default false.")
    }
  },
  {
    name: "read_page",
    description:
      "Return the page as an accessibility tree: one entry per element, with refs that other tools accept. Hidden elements are included unless you filter them out. " +
      "Output stops at 50000 characters by default; for a bigger tree, lower depth or read one subtree through ref_id. Pass filter to keep only interactive elements. " +
      NEED_TAB,
    paramShape: {
      tabId: tabId("Tab to read."),
      filter: z
        .enum(["interactive", "all"])
        .optional()
        .describe('"interactive" keeps only things you can act on (buttons, links, inputs); "all", the default, keeps every element, hidden ones included.'),
      depth: z.number().optional().describe("How many levels of the tree to walk; 15 by default. Lower it when the output is too big."),
      ref_id: z.string().optional().describe("Read only this element and what is inside it, by its ref. Useful to look at one part of a large page."),
      max_chars: z.number().optional().describe("Output cap in characters; 50000 by default. Raise it if your client copes with longer results.")
    }
  },
  {
    name: "resize_window",
    description: `Change the size of the browser window that holds the tab, for example to check a responsive layout at a given screen size. ${NEED_TAB}`,
    paramShape: {
      width: z.number().describe("New window width, in pixels"),
      height: z.number().describe("New window height, in pixels"),
      tabId: tabId("Any tab of the window to resize.")
    }
  },
  {
    name: "shortcuts_list",
    description:
      "Show the saved shortcuts (also called workflows; the two words mean the same thing) with their commands and descriptions, and whether each one is a workflow. Run one with shortcuts_execute.",
    paramShape: {
      tabId: tabId("Tab the shortcuts would run on.")
    }
  },
  {
    name: "shortcuts_execute",
    description:
      "Start a shortcut (workflow) on the current tab in a new side panel window. Look up what exists with shortcuts_list first. The call returns as soon as the run has begun; it does not wait for the end.",
    paramShape: {
      tabId: tabId("Tab to run the shortcut on."),
      shortcutId: z.string().optional().describe("Id of the shortcut to run"),
      command: z.string().optional().describe("Command name of the shortcut, such as 'debug' or 'summarize', without the leading slash.")
    }
  },
  {
    name: "switch_browser",
    description:
      "Hand browser automation over to another browser, or another browser profile, on this computer that has the extension, when the user wants that one driven instead. A small window titled \"Use this browser?\" opens in each connected browser and the user confirms the pick in one of them (the call waits up to 100 s).",
    paramShape: {}
  },
  {
    name: "update_plan",
    description:
      "Show the user what you intend to do (the sites you will visit and how you will go about it) and ask for approval. Once approved, you may act on those sites without being asked again step by step.",
    paramShape: {
      domains: z
        .array(z.string())
        .describe("The domains you plan to visit, such as ['github.com', 'stackoverflow.com']. Accepting the plan approves them for the rest of the session."),
      approach: z
        .array(z.string())
        .describe("A short list of what you will do, 3 to 7 items, in terms of outcomes and main actions rather than technical detail.")
    }
  },
  {
    name: "debug",
    description:
      "Show the extension's own activity log: a timestamped record of what it actually did that ordinary tool results leave out, such as the arguments each call received, which element a click landed on, " +
      "the coordinate space of each screenshot, CDP commands with their durations, and input that was sent but failed. Use it to confirm that an action really had the effect you expected, or to find out where time went. " +
      "Its header says how complete it is: the log is a fixed-size buffer that starts when the service worker starts, and the header gives the buffer size, the number of evicted events and the age of the oldest one. " +
      "It shows this session's own calls, events about its own tabs, and events that belong to no session; other sessions' calls are never shown.",
    paramShape: {
      limit: z.number().optional().describe("Show at most this many of the newest matching events. Default 100, between 1 and 1000."),
      kind: z.enum(["tool", "cdp", "input", "hit", "port"]).optional().describe("Only events of this kind."),
      filter: z
        .string()
        .optional()
        .describe("Case-insensitive text matched against each event's kind, detail and error; separate alternatives with |. Not a regular expression."),
      tabId: z.number().optional().describe("Only events about this tab."),
      since_ms: z.number().optional().describe("Only events from the last this many milliseconds."),
      clear: z.boolean().optional().describe("Remove this session's events (and those about its tabs) after showing them. Default false.")
    }
  },
  {
    name: "get_config",
    description:
      "Show how the extension is configured. The answer has three parts: the values every tab starts from, the values individual tabs have replaced, and a list of every setting the extension knows, each with an explanation. " +
      "Look through that list before calling set_config. Given a tabId, it also shows the combined result for that one tab.",
    paramShape: {
      tabId: z.number().optional().describe("Also show the merged settings in effect for this tab.")
    }
  },
  {
    name: "set_config",
    description:
      "Set a single extension setting by name (get_config lists the names and explains each one). By default the new value applies to every tab. " +
      "Pass tabId to scope it to one tab instead; that tab's value then beats the shared one until the tab is closed, when it is discarded. Setting null clears the value and restores the fallback. Shared values survive a browser restart.",
    paramShape: {
      key: z.string().describe("The setting's name, as listed by get_config."),
      value: z
        .union([z.boolean(), z.number(), z.string(), z.null()])
        .describe("The new value. null removes the setting (for a tab: falls back to the default)."),
      tabId: z.number().optional().describe("Limit the change to this tab.")
    }
  },
  {
    name: "set_tab_focus",
    description:
      "Bring one tab to the user's attention: select it in its window and, if asked, raise that window above other windows on the desktop. " +
      "Automation rarely needs it: before a click, key, typing or screenshot, Familiar selects a background tab itself when that hides none of the user's tabs, and when it cannot and that matters (on Firefox, or a screenshot of a hidden page with a dialog that may not be drawn yet), the result says so and suggests this tool. " +
      "Call it when the user should look at the page (they asked to be kept informed, a decision is needed before something irreversible, finished work is ready), or when a result says input or a capture needs the tab shown. When unsure, do not call it.",
    paramShape: {
      tabId: tabId("Tab to select."),
      focus_window: z.boolean().optional().describe("Also bring the tab's browser window to the front of the desktop. Default false.")
    }
  },
  {
    name: "upload_image",
    description:
      "Put an image you hold (a screenshot you took, or an image the user gave you) into a page, through a file input or by dropping it. " +
      "Point at the target in one of two ways: ref, which suits a specific element and also reaches hidden file inputs, or coordinate, which drops onto a visible spot such as a Google Docs page. Use one of the two, never both.",
    paramShape: {
      imageId: z.string().describe("Id of the image: a screenshot taken with the computer tool, or an image the user uploaded"),
      tabId: z.number().describe("Tab holding the target; the image ends up in this tab."),
      ref: z
        .string()
        .optional()
        .describe('Target element ref from read_page or find, such as "ref_1". Best for file inputs, hidden ones included, or for one particular element. Use ref or coordinate, not both.'),
      coordinate: z
        .array(z.number())
        .optional()
        .describe("Viewport point [x, y] to drop the image on, for visible drop targets such as a Google Docs page. Use ref or coordinate, not both."),
      filename: z.string().optional().describe('Name the uploaded file gets; "image.png" when left out')
    }
  },
  {
    name: "retranscribe_recording",
    description:
      "Second attempt at the spoken narration of a saved recording, for when speech-to-text failed at the end of the session. " +
      "The audio the browser still holds is joined up and sent for transcription again; the new transcript overwrites the one in the bundle's trace.json, and the reply reports the transcript status and how many utterances it found. " +
      "This works only for the latest recording that has segment anchors: a new recording discards the stored audio. A transcript that was already good is overwritten as well.",
    paramShape: {
      recording_id: z
        .string()
        .describe("Which recording, by id: the rec_... folder name in the path the recording-complete message gave (rec_ab12cd34, say).")
    }
  },
  {
    name: "file_upload",
    description:
      "Give a page's <input type=\"file\"> files that are already on this computer, named by absolute path. Pass the input's ref from read_page or find. Clicking the input instead only opens the operating system's file dialog, which you have no way to operate.",
    paramShape: {
      paths: z.array(z.string()).describe("Absolute paths of the files to attach."),
      ref: z.string().describe("The <input type=\"file\"> to fill, as a ref that read_page or find returned."),
      tabId: tabId("Tab that holds the file input.")
    }
  }
];

// --- Package tool schemas ---------------------------------------------------
//
// The array above is the core tool set. Each package adds tools or extends the
// core schemas from its own file in host/tools/ (see host/tools/README.md)
// rather than editing the array, so packages never collide here.
const toolExtensionApi = {
  z,
  tools: TOOLS,
  /** Add a tool, or replace the schema of one with the same name. */
  addTool(def) {
    if (!def || !def.name) throw new Error("addTool: a tool needs a name");
    const tool = { description: "", paramShape: {}, ...def };
    const i = TOOLS.findIndex((t) => t.name === tool.name);
    if (i === -1) TOOLS.push(tool);
    else TOOLS[i] = tool;
    return tool;
  },
  /** Replace a tool with fn(tool). Returns false when the tool does not exist. */
  patchTool(name, fn) {
    const i = TOOLS.findIndex((t) => t.name === name);
    if (i === -1) return false;
    TOOLS[i] = fn(TOOLS[i]) || TOOLS[i];
    return true;
  },
  /** Merge extra zod params into a tool's paramShape. */
  addParams(name, shape) {
    return toolExtensionApi.patchTool(name, (t) => ({ ...t, paramShape: { ...t.paramShape, ...shape } }));
  },
  setDescription(name, description) {
    return toolExtensionApi.patchTool(name, (t) => ({ ...t, description }));
  }
};

for (const { name, module } of await loadModules("tools")) {
  if (typeof module.extendTools !== "function") continue;
  try {
    module.extendTools(toolExtensionApi);
  } catch (e) {
    process.stderr.write(`[familiar] tools/${name} extendTools failed: ${e && e.message}\n`);
  }
}

// --- JSON Schema views (code mode and tests; the SDK converts zod itself) ----

/** A tool's parameters as a self-contained JSON Schema object. */
export function toolInputJsonSchema(tool) {
  const schema = zodToJsonSchema(z.object((tool && tool.paramShape) || {}), { target: "openApi3", $refStrategy: "none" });
  delete schema.$schema;
  return schema;
}

/** Every tool as { name, description, inputSchema }, in list order. */
export function toolsAsJsonSchemaList() {
  return TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: toolInputJsonSchema(t) }));
}

// --- TypeScript API for code mode -------------------------------------------

// One generator for every server: the code-mode one, which has no imports.
export { generateTsApi } from "./codemode/ts-api.js";
