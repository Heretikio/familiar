// Schemas for the shortcuts package (extension/familiar/shortcuts/).
//
// shortcuts_list and shortcuts_execute keep their core names and
// parameters; shortcuts_execute gains `inputs` and a description that
// says what really happens. shortcuts_save is new.

export function extendTools(api) {
  const { z } = api;

  api.setDescription(
    "shortcuts_list",
    "List saved shortcuts and workflows. The first line is JSON: {\"shortcuts\":[{id, command, description, isWorkflow, hasSteps, inputs}]}, then one line per shortcut. Run one with shortcuts_execute."
  );

  api.addParams("shortcuts_execute", {
    inputs: z
      .record(z.string())
      .optional()
      .describe('Values for the shortcut\'s inputs, e.g. {"term": "shoes"}. shortcuts_list shows the input names. Inputs with a default may be left out.')
  });
  api.setDescription(
    "shortcuts_execute",
    "Run a saved shortcut by command (no leading slash) or shortcutId. A steps shortcut runs its fixed tool calls now, without a model, and reports each step; it stops at the first failing step. A prompt shortcut returns its prompt for you to carry out on the tab, or (when the owner set shortcut_runner to panel) starts it in the browser and returns at once."
  );

  api.addTool({
    name: "shortcuts_delete",
    description:
      "Delete a saved shortcut that an agent saved (with shortcuts_save). Shortcuts the owner made, and any with a schedule, cannot be deleted this way.",
    paramShape: {
      command: z.string().optional().describe("The shortcut's command, no leading slash."),
      shortcutId: z.string().optional().describe("Or its id from shortcuts_list.")
    }
  });

  api.addTool({
    name: "shortcuts_save",
    // Not in the schema, but passed on when a caller sends it: the extension
    // then refuses the save with a reason. Dropped silently, a schedule would
    // read as saved when it was not.
    forwardUnlisted: ["schedule"],
    description:
      "Save a shortcut so it can be run later with shortcuts_execute. Give either a prompt (text for a model) or steps (a fixed list of tool calls that replays without a model; use {{tabId}} and {{name}} placeholders for inputs). Cannot replace a shortcut the owner made, and cannot set a schedule.",
    paramShape: {
      command: z.string().describe("Short name, lower-case letters, digits, - and _ (e.g. 'search-shop'). No leading slash."),
      description: z.string().describe("One line saying what it does."),
      prompt: z.string().optional().describe("Instructions for a model (at most 8000 characters)."),
      steps: z
        .array(
          z.object({
            name: z.string().describe("Tool name, e.g. navigate, computer, find, form_input."),
            input: z.record(z.any()).optional().describe("The tool's arguments. tabId is filled in when left out.")
          })
        )
        .optional()
        .describe("Tool calls to replay in order, at most 50."),
      inputs: z
        .array(
          z.object({
            name: z.string().describe("Placeholder name, used as {{name}}."),
            description: z.string().optional(),
            default: z.string().optional().describe("Used when the caller gives no value.")
          })
        )
        .optional()
        .describe("Values the caller can pass to shortcuts_execute."),
      url: z.string().optional().describe("Optional http(s) URL to open before running.")
    }
  });
}

// A steps shortcut may run for its whole step budget (100 s by default, 170 s
// at most), longer than the default 60 s the MCP server waits for a tool.
export const timeouts = { shortcuts_execute: 180000 };
