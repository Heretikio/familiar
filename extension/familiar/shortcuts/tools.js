// The MCP tools: shortcuts_list, shortcuts_execute (the standard names and
// parameters, replacing the built-in stubs) and shortcuts_save.

import { cleanCommand, isHttpUrl, validateShortcut } from "./store.js";
import { oneLine, newRunId } from "./history.js";
import { resolveInputs, substitute } from "./runner.js";

export const SAVE_LIMITS = { steps: 50, prompt: 8000 };

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** Pure. The shortcuts_list text. */
export function formatList(shortcuts) {
  if (!shortcuts.length) {
    return "No shortcuts saved yet. Create one in the extension settings (Shortcuts) or with shortcuts_save.";
  }
  const json = {
    shortcuts: shortcuts.map((s) => ({
      id: s.id,
      command: s.command,
      // An agent can save a description, and every later session reads this
      // list: keep it to one bounded line here too.
      description: oneLine(s.description, 300),
      isWorkflow: !!s.isWorkflow,
      hasSteps: Array.isArray(s.steps) && s.steps.length > 0,
      inputs: (s.inputs || []).map((i) => i.name)
    }))
  };
  // Stored entries may come from another writer: keep each on its own line.
  const lines = shortcuts.map((s) => `/${oneLine(s.command, 60)}: ${oneLine(s.description || "(no description)", 160)}`);
  return [JSON.stringify(json), ...lines].join("\n");
}

function availableCommands(list) {
  return list.length ? list.map((s) => `/${oneLine(s.command, 60)}`).join(", ") : "(none saved)";
}

export function installTools(familiar, { store, history, runner, now = () => Date.now(), random = Math.random }) {
  familiar.defineTool(
    "shortcuts_list",
    async () => familiar.text(formatList(await store.listShortcuts())),
    "shortcuts"
  );

  familiar.markComposite("shortcuts_execute");
  familiar.defineTool(
    "shortcuts_execute",
    async (args = {}, meta = {}) => {
      const list = await store.listShortcuts();
      const wantId = typeof args.shortcutId === "string" ? args.shortcutId.trim() : "";
      const wantCmd = typeof args.command === "string" ? cleanCommand(args.command) : "";
      if (!wantId && !wantCmd) {
        return familiar.error("invalid_args", "Pass shortcutId or command.", `Available: ${availableCommands(list)}. Call shortcuts_list for details.`);
      }
      const sc = (wantId && list.find((s) => s.id === wantId)) || (wantCmd && list.find((s) => s.command === wantCmd)) || null;
      if (!sc) {
        const asked = oneLine(wantCmd ? `/${wantCmd}` : wantId, 60);
        return familiar.error("shortcut_not_found", `No shortcut "${asked}". Available: ${availableCommands(list)}.`, "Call shortcuts_list, then pass one of those commands without the slash.");
      }
      const resolved = resolveInputs(sc, args.inputs);
      if (!resolved.ok) {
        const names = resolved.missing.map((m) => (m.description ? `${m.name} (${oneLine(m.description, 80)})` : m.name));
        const example = JSON.stringify(Object.fromEntries(resolved.missing.map((m) => [m.name, "..."])));
        return familiar.error("invalid_args", `/${sc.command} needs input ${names.join(", ")}, which has no default.`, `Call shortcuts_execute again with inputs: ${example}.`);
      }
      const tabId = Number.isInteger(args.tabId) ? args.tabId : undefined;
      const hasSteps = Array.isArray(sc.steps) && sc.steps.length > 0;

      if (hasSteps) {
        const r = await runner.runStepsShortcut(sc, { tabId, vars: resolved.values, meta, trigger: "tool" });
        const { runId, ...result } = r;
        return result;
      }

      await runner.hydrated();
      const setting = familiar.config().shortcut_runner;
      const mode = setting === "panel" ? "panel" : "caller"; // auto means caller for a tool call
      const prompt = substitute(sc.prompt, resolved.values, tabId);

      if (mode === "caller") {
        const t = now();
        await history.addRun({ runId: newRunId(t, random), shortcutId: sc.id, command: sc.command, trigger: "tool", mode: "caller", startedAt: t, finishedAt: t, ok: true, summary: "Prompt handed to the calling agent" });
        const where = tabId === undefined ? "the current tab" : `tab ${tabId}`;
        const start = sc.url ? `\nStart by navigating to ${sc.url}.` : "";
        return familiar.text(`Shortcut /${sc.command}: carry out the following now, using the browser tools on ${where}.${start}\n\n${prompt}`);
      }

      // Panel mode hands the caller's tab to a headless run, so check it first.
      if (!(await familiar.core.isInGroup(tabId))) return familiar.text(`Tab ${tabId} is not in the MCP group.`);
      if (sc.url) {
        const nav = await familiar.call("navigate", { url: sc.url, tabId }, { ...meta, source: "shortcut", parent: "shortcuts_execute" });
        if (familiar.isErrorResult(nav)) {
          const t = now();
          await history.addRun({ runId: newRunId(t, random), shortcutId: sc.id, command: sc.command, trigger: "tool", mode: "panel", startedAt: t, finishedAt: t, ok: false, summary: "Did not run", error: `could not open the start URL: ${familiar.firstText(nav).split("\n", 1)[0]}` });
          return nav;
        }
      }
      const session = meta.session || (meta.clientId ? `client-${meta.clientId}` : "shortcuts:tool");
      const sessionName = meta.sessionName || `/${sc.command}`;
      const started = await runner.startHeadless(sc, { tabId, vars: resolved.values, session, sessionName, trigger: "tool" });
      if (!started.ok) return familiar.error("not_supported", started.error || "Could not start the run.", "Set shortcut_runner to caller to get the prompt back instead.");
      return familiar.text(`Started /${sc.command} in the browser (run ${started.runId}). It runs on its own; check the run history in the extension settings.`);
    },
    "shortcuts"
  );

  familiar.defineTool(
    "shortcuts_delete",
    async (args = {}) => {
      const key = typeof args.shortcutId === "string" && args.shortcutId ? args.shortcutId : cleanCommand(args.command);
      if (!key) return familiar.error("invalid_args", "Give the command (no leading slash) or the shortcutId to delete.", "shortcuts_list shows both.");
      const list = await store.listShortcuts();
      const sc = list.find((s) => s.id === key) || list.find((s) => s.command === cleanCommand(key));
      if (!sc) return familiar.error("not_found", `No shortcut /${oneLine(key, 60)} is saved.`, "shortcuts_list shows what is saved.");
      // Only what an agent saved can be deleted by one; the owner's own
      // shortcuts and anything with a schedule stay.
      if (sc.source !== "agent" || sc.schedule) {
        return familiar.error(
          "not_supported",
          `/${sc.command} was not saved by an agent${sc.schedule ? " (it has a schedule)" : ""}, so shortcuts_delete cannot remove it.`,
          "The owner can delete it on the Shortcuts settings page."
        );
      }
      await store.deleteShortcut(sc.id);
      return familiar.text(`Deleted /${sc.command}.`);
    },
    "shortcuts"
  );

  familiar.defineTool(
    "shortcuts_save",
    async (args = {}) => {
      const command = cleanCommand(args.command);
      const description = typeof args.description === "string" ? args.description : "";
      const prompt = typeof args.prompt === "string" ? args.prompt : "";
      const steps = Array.isArray(args.steps) ? args.steps : null;
      const problems = [];
      if (!prompt.trim() && !(steps && steps.length)) problems.push("Give a prompt or at least one step.");
      if (prompt.length > SAVE_LIMITS.prompt) problems.push(`The prompt is longer than ${SAVE_LIMITS.prompt} characters.`);
      if (steps && steps.length > SAVE_LIMITS.steps) problems.push(`At most ${SAVE_LIMITS.steps} steps (got ${steps.length}).`);
      if (args.url !== undefined && args.url !== null && args.url !== "" && !isHttpUrl(args.url)) problems.push("url must start with http:// or https://.");
      if (args.schedule !== undefined && args.schedule !== null) problems.push("A schedule can only be set by the owner on the settings page.");
      (steps || []).forEach((s, i) => {
        const name = isObj(s) ? s.name : null;
        if (typeof name !== "string" || !name) return;
        if (familiar.isComposite(name) || name === "shortcuts_execute" || name === "browser_batch") problems.push(`Step ${i + 1}: ${name} runs other tools and cannot be a step.`);
        else if (!familiar.hasTool(name)) problems.push(`Step ${i + 1}: ${name} is not a tool this extension has.`);
      });
      if (problems.length) return familiar.error("invalid_args", problems.join(" "), "Fix these and call shortcuts_save again.");

      const list = await store.listShortcuts();
      const existing = list.find((s) => s.command === command);
      if (existing && (existing.source !== "agent" || existing.schedule)) {
        return familiar.error(
          "invalid_args",
          `/${command} already exists and was not made by an agent${existing.schedule ? " (it has a schedule)" : ""}, so shortcuts_save cannot replace it.`,
          "Choose another command."
        );
      }
      const draft = {
        ...(existing ? { id: existing.id } : {}),
        command,
        description,
        prompt,
        steps: steps && steps.length ? steps.map((s) => ({ name: isObj(s) ? s.name : "", input: isObj(s) && isObj(s.input) ? s.input : {} })) : null,
        inputs: Array.isArray(args.inputs)
          ? args.inputs.map((i) => ({
              name: isObj(i) ? i.name : "",
              description: isObj(i) && typeof i.description === "string" ? i.description : "",
              default: isObj(i) && typeof i.default === "string" ? i.default : null
            }))
          : [],
        url: typeof args.url === "string" && args.url ? args.url : null,
        schedule: null,
        source: "agent"
      };
      const pre = validateShortcut({ ...draft, id: existing ? existing.id : "new", isWorkflow: !!draft.steps }, list.filter((s) => !existing || s.id !== existing.id));
      if (pre.length) return familiar.error("invalid_args", pre.join(" "), "Fix these and call shortcuts_save again.");
      const saved = await store.saveShortcut(draft);
      if (!saved.ok) return familiar.error("invalid_args", saved.problems.join(" "), "Fix these and call shortcuts_save again.");
      const sc = saved.shortcut;
      const kind = sc.steps ? `${sc.steps.length} steps, runs without a model` : "prompt";
      const inputsHint = sc.inputs.length ? `, "inputs": {${sc.inputs.map((i) => `"${i.name}": "..."`).join(", ")}}` : "";
      return familiar.text(
        `${saved.created ? "Saved" : "Replaced"} /${sc.command} (${kind}). Run it with shortcuts_execute {"tabId": <tab>, "command": "${sc.command}"${inputsHint}}.`
      );
    },
    "shortcuts"
  );
}
