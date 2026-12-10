# Shortcuts and workflows

Package `shortcuts-workflows`, slot `shortcuts`. Code in
`extension/familiar/shortcuts/`, the settings page `extension/settings/shortcuts.html`,
host schemas in `host/tools/shortcuts.js`.

A shortcut is a saved task an agent (or a schedule, or you) can run by name.
There are two kinds:

- **Steps shortcut**: a fixed list of tool calls (`navigate`, `computer`,
  `find`, `form_input`, ...). It runs inside the extension with **no model at
  all**, in order, and reports each step. This exists so that a
  small local model that found a sequence that works can save it and replay
  it in one call, instead of re-deriving it every time.
- **Prompt shortcut**: text for a model. Either handed back to the agent that
  asked (works with any MCP client) or run by the in-browser model in a small
  window.

`shortcuts_list` and `shortcuts_execute` keep the standard tool names and
parameters.

## Tools

### `shortcuts_list`

`{ tabId }` (standard schema; accepted and unused).

The first line is JSON, the rest is one readable line per shortcut:

```
{"shortcuts":[{"id":"sc_ab12cd34","command":"search","description":"Search the shop","isWorkflow":true,"hasSteps":true,"inputs":["term"]}]}
/search: Search the shop
```

With none saved: `No shortcuts saved yet. Create one in the extension settings (Shortcuts) or with shortcuts_save.`

### `shortcuts_execute`

`{ tabId, shortcutId?, command?, inputs? }`

- `command` with or without the leading slash, or `shortcutId`.
- `inputs` (extra parameter): `{ "name": "value" }` for the shortcut's
  `{{name}}` placeholders. An input with a default may be left out.
- Unknown shortcut: `Error [shortcut_not_found]: No shortcut "/x". Available: /a, /b.`
- Missing input with no default: `Error [invalid_args]: /search needs input term (...), which has no default.`
  with a `Next step:` line showing the `inputs` to pass.

**Steps shortcut.** Runs now. Before each step, every string in the step's
input has its placeholders replaced, value by value (never by editing JSON
text): `{{name}}` with the input value, `{{tabId}}` with the call's tab. A
string that is exactly `"{{tabId}}"` becomes the number. A step with no
`tabId` gets the call's `tabId`, except for tools that do not act on a tab
(`tabs_context_mcp`, `tabs_create_mcp`, `get_config`, `set_config`,
`switch_browser`, `list_connected_browsers`, `select_browser`, `debug`,
`update_plan`, `shortcuts_list`, `shortcuts_save`, `debug_timings`). If the
shortcut has a start URL, a `navigate` to it runs first and counts as step 1.

Each step goes through `familiar.call` with `meta.source = "shortcut"` and
`meta.parent = "shortcuts_execute"`, so every wrapper (sessions, permissions,
tab checks) applies to it exactly as to a direct call.

Before anything runs, every step is checked: a step naming a tool that runs
other tools (`shortcuts_execute`, `browser_batch`, anything marked composite)
or a tool the extension does not have is refused, and nothing runs.

The result has one line per step that ran, the images of the last step only,
and a closing line:

```
[1/3] navigate: "Navigated to https://shop.test/?q=red shoes."
[2/3] find: "Error [stale_ref]: ref_9 is gone."
      Next step: call find again
Stopped after 2 of 3 steps: step 2 (find) failed. Step 3 did NOT run.
```

The first line of each step result is page-controlled, so it is shown on one
line, inside double quotes, with double quotes inside it turned into single
ones. Endings:

| Ending | Closing line |
|---|---|
| all ran | `Done: all 3 steps ran.` |
| a step failed | `Stopped after i of n steps: step i (tool) failed. Steps i+1 to n did NOT run.` |
| budget used up | `Stopped: the step time budget of 100 s was used up after i of n steps. Steps i+1 to n did NOT run.` |
| a step hangs | `Stopped: step i of n is still running after 170 s, its result is unknown. Check the page before repeating it. Steps i+1 to n were NOT run.` |
| client cancelled | `Cancelled by the client after i of n steps. Steps i+1 to n did NOT run.` |

Every ending except the first sets `isError: true`. The budget
(`shortcut_step_budget_s`) is checked before each step; the hard stop races
each step against the time left until 170 s from the start, whatever the
budget. Cancel: the runner listens to the `tool:cancel` event (emitted by the
agent package when the host sends `tool_cancel`) and stops before the next
step when the id matches its `meta.requestId`.

**Prompt shortcut, caller mode** (the default for a tool call):

```
Shortcut /summarize: carry out the following now, using the browser tools on tab 12.

Summarize the prices on this page
```

When the shortcut has a start URL, a line `Start by navigating to <url>.`
comes before the prompt.

**Prompt shortcut, panel mode** (`shortcut_runner` = `panel`): the tab must be
in the MCP group (`Tab N is not in the MCP group.` otherwise). A start URL is
opened in the tab first; if that fails, the navigation error is returned, the
attempt is recorded and no run starts. Then a headless run starts and the
tool returns at once, without waiting for the run:

```
Started /summarize in the browser (run run_lzo0z050). It runs on its own; check the run history in the extension settings.
```

When both a prompt and steps are saved, the steps run and the prompt is not used.

Every execution is recorded in the run history. The host waits up to 180 s
for `shortcuts_execute` (`timeouts` in `host/tools/shortcuts.js`).

### `shortcuts_save`

`{ command, description, prompt?, steps?, inputs?, url? }`

- `steps`: `[{ name, input? }]`, at most 50.
- `inputs`: `[{ name, description?, default? }]`, used as `{{name}}`.
- `prompt`: at most 8000 characters. A prompt or at least one step is needed.
- `url`: `http:` or `https:` only.

It creates a shortcut with `source: "agent"`, or replaces one whose source is
`agent`. It cannot be used to plant something that runs on its own:

- it refuses (`Error [invalid_args] ... Choose another command.`) to replace
  a shortcut you made (source `manual` or `recording`) or any shortcut with a
  schedule;
- a shortcut it saves always has `schedule: null`, and a `schedule` argument
  is refused. Schedules are set only on the settings page.

### `shortcuts_delete`

`{ command? | shortcutId? }` deletes a shortcut an agent saved (source
`agent`, no schedule). Your own shortcuts and any with a schedule are refused
(`Error [not_supported]`); delete those on the settings page.

Saving a shortcut on the settings page makes it yours (source `manual`, or
`recording` for a reviewed recording), so an agent cannot overwrite your edit.

## Settings

Changed with `set_config` (or `get_config` to see them).

| Key | Default | Values | Meaning |
|---|---|---|---|
| `shortcut_runner` | `"auto"` | `"auto"`, `"caller"`, `"panel"` | Who carries out a PROMPT shortcut. caller: hand the prompt back to the agent that called. panel: the in-browser model. auto: caller for a tool call, panel for a schedule or Run now. |
| `shortcut_step_budget_s` | `100` | number, 5 to 170 | Seconds a steps shortcut may run before the remaining steps are skipped. |
| `shortcut_keep_tabs` | `false` | boolean | Keep the tabs a scheduled run, Run now or a toolbar-menu run opened. By default they, and their group, are closed when the run finishes; the result is in the run history. |
| `shortcut_notify` | `true` | boolean | Desktop notification when a scheduled, Run now or headless run finishes or fails. A bonus only: the Shortcuts page shows a run started there live next to the shortcut ("Running...", then "Done: <answer>" or "Failed: <error>"), and every run's full answer in Run history. When Chrome's notifications are off (macOS System Settings) or one could not be shown, the page says results show there only. |

Each setting accepts only its natural type (a real number, a real boolean,
one of the strings); anything else falls back to the default. They are read
globally (no per-tab value).

## Data

`chrome.storage.local["familiar_shortcuts_v1"]` = `{ version: 1, shortcuts: [Shortcut] }`:

```js
{
  id: "sc_ab12cd34",            // "sc_" + 8 base36 chars
  command: "summarize",         // unique, /^[a-z0-9][a-z0-9_-]{0,39}$/, no leading slash
  description: "One line",
  prompt: "Text for a model",   // "" when the shortcut is steps only
  steps: null,                  // or [{ name: "navigate", input: { url: "..." } }, ...]
  isWorkflow: false,            // true when it has steps or came from a recording
  inputs: [],                   // [{ name, description, default }], used as {{name}}
  url: null,                    // optional start URL (http or https)
  schedule: null,               // see Schedules
  source: "manual",             // "manual" | "recording" | "agent"
  createdAt: 0, updatedAt: 0    // epoch ms
}
```

`store.js` reads entries other writers left half filled without failing:
missing fields get defaults, entries that are not objects are skipped, an
entry without an id gets a stable id derived from its command.

`chrome.storage.local["familiar_shortcut_runs_v1"]` = `{ runs: [Run] }`, newest
first, at most 50:

```js
{ runId, shortcutId, command, trigger: "tool" | "schedule" | "settings",
  mode: "steps" | "caller" | "panel", startedAt, finishedAt, ok, summary, error }
```

A run still going has `finishedAt: null` and `ok: null`. Summaries and
errors are stored on one line, at most 300 characters.

`chrome.storage.session["familiar_shortcut_pending_v1"]`: headless runs waiting
for their answer, so a worker restart neither loses them nor leaves them
running forever (on start, overdue ones are recorded as timed out, and an
answer that wakes the worker waits until they are read back).

At worker start, a run that an earlier worker recorded as still going and
that is not a pending headless run is closed as `Interrupted` (a steps run
dies with its worker, and `storage.session` is emptied when the browser
closes), so the history never shows a dead run as running.

## Headless runs (prompt shortcuts in the browser)

The worker opens a small unfocused popup
(`chrome.windows.create({ type: "popup", focused: false, width: 420, height: 640, url })`) at

```
sidepanel/panel.html?run=<shortcutId>&runId=<id>&tabId=<n>&headless=1&inputs=<url-encoded JSON>&session=<encodeURIComponent(id)>&sessionName=<encodeURIComponent(name)>
```

The session is the caller's `meta.session` for `shortcuts_execute`,
`schedule:<id>` for a schedule and `shortcuts:manual` for Run now and for the
toolbar icon's right-click menu ("Run shortcut": one item per saved
shortcut, at most 20 plus "All shortcuts..."; a shortcut with an input that
has no default is listed disabled, "(needs inputs)"; its runs show trigger
`menu` in the history). The side
panel package's page runs the prompt and answers with
`chrome.runtime.sendMessage({ familiar: "shortcuts:run_finished", runId, shortcutId, ok, summary, error })`.
The worker then completes the run record, closes the window and notifies.
The message is accepted only from the extension's own pages
(`sender.id` is the extension and `sender.url` starts with its root URL) and
only for a run id that is still pending; anything else changes nothing.
With no answer in 15 minutes the window is closed and the run is recorded as
timed out. Until the side panel package ships its page, every panel run ends
that way. If the run window is closed before it answers (by you, or because
the page crashed), the run is recorded as failed (`Run window closed`) two
seconds later, unless the answer arrives in that time.

## Schedules

```js
schedule = null or {
  kind: "once" | "daily" | "weekly" | "monthly" | "yearly",
  time: "HH:MM",         // 24-hour, local time
  weekday: 0-6,          // weekly (0 = Sunday)
  day: 1-31,             // monthly and yearly
  month: 1-12,           // yearly
  date: "YYYY-MM-DD",    // once
  enabled: true | false
}
```

- A day past the end of a month runs on that month's last day (the 31st runs
  on April 30; February 29 runs on February 28 in common years).
- A daily time already past today is next scheduled for tomorrow.
- One `chrome.alarms` alarm per enabled schedule, named `familiar-shortcut:<id>`,
  set with `when`. Alarms are reconciled with the store when the worker
  starts and on every change to `familiar_shortcuts_v1`. Other alarms (the
  worker's `keepalive`) are never touched.
- When an alarm fires, the run gets its own session: `meta = { source: "schedule", session: "schedule:<id>", sessionName: "/<command>" }`.
  The worker emits `session:joined` (source `schedule`), finds the session's
  tab with `tabs_context_mcp { createIfEmpty: true }` (the first tab in the
  JSON line), and only when that gives no tab calls `tabs_create_mcp`. So
  repeated runs reuse one tab instead of opening a new one each time. Then it
  runs the shortcut (steps in the worker; a prompt in the headless panel,
  since `auto` means panel here), records the run, emits `session:gone`
  (after the panel answers, for a prompt) and sets the next alarm.
- A `once` schedule switches itself off after it fires.
- With `shortcut_runner` set to `caller`, a scheduled prompt shortcut cannot
  run (there is no caller); the run is recorded as not run, with the reason.
- A prompt shortcut with a start URL opens it in the run's tab first. If that
  navigation fails (for example a permission prompt nobody answers), the run
  is recorded as failed and the model is not started on the wrong page.
- Inputs without a default cannot be given to a schedule; such a run is
  recorded as failed.

**Limits.** Schedules only run while the browser is open (Chrome fires
extension alarms only then). A run that falls in a time the browser was
closed or the computer asleep is **not made up**: when Chrome fires an alarm
more than 5 minutes late, the run is recorded as `Missed` and skipped, and
the next one is scheduled. Without the sessions package, `tabs_context_mcp`
returns the shared MCP tab group, so a schedule may reuse a tab an agent is
also using.

## Run now (settings page)

"Run now" sends `{ familiar: "shortcuts:run", id, inputs }` to the worker, which
runs the shortcut exactly like a schedule firing, with session
`shortcuts:manual` and trigger `settings`. It never uses the active tab: that
tab is the settings page itself. The page gets an answer at once and follows
the run in the history.

## From a recording to a shortcut

On the Recorder page (Recorder and audits), each recording has a **Save as
shortcut** button. It converts the recording's `trace.json` with
`traceToShortcut(trace)` and opens `../settings/shortcuts.html#new=<draft>`.
The draft is shown in the editor; nothing is saved until you press Save. A
draft link never brings a schedule with it: the editor opens with none, and
one can only be set by hand. The draft travels in the page address, so it can
show up in the browser's history like any other address.

What the conversion does (pure, `extension/familiar/shortcuts/from-recording.js`):

- steps are the events' `command` entries in time order; `tab_activated` and
  events without a command are dropped;
- `navigate` keeps its URL; recorded tab ids become `{{tabId}}`;
- a click burst (left_click then double_click at the same spot) keeps only
  its last event, as SCHEMA_v0 says;
- consecutive `type` events in the same field merge into one (a `type` event
  is the committed text of the field, so the last one holds the value);
- each typed text becomes an input `text_1`, `text_2`, ... with the typed
  value as its default, so a recorded search can be replayed with another
  term (`inputs: {"text_1": "blue socks"}`);
- text typed into a password field (`anchor.attrs.type` is `password`) is
  not copied: that input has no default and must be given on each run, so
  such a shortcut cannot run on a schedule. The recording itself still holds
  the text (the recorder stores what was typed);
- tab open and close events and alt-overridden (never fired) actions are left
  out, and the description says so: a shortcut runs in one tab;
- the description is the first thing you said (narration), else
  `Recorded on <first URL>`; when the steps click by position it adds that
  replay needs the same window size and page layout;
- when the steps do not start with a navigate, the recording's first URL is
  the start URL;
- `isWorkflow: true`, `source: "recording"`.

Coordinates are replayed as recorded. A different window size, zoom or page
layout moves things; check the draft and prefer replacing coordinate clicks
with `find` + `form_input` steps where you can.

## Settings page

`extension/settings/shortcuts.html`: the list with each shortcut's kind,
source, inputs, schedule and next run; an editor (command, description,
prompt, steps as JSON, inputs as JSON, start URL, schedule); Run now with
input fields; the run history; Export JSON and Import JSON. Every imported
entry is validated like a save; an imported schedule arrives switched off
with a note to switch it on; entries whose command already exists are
skipped and named. The page builds its DOM with `textContent` only.

## Recorder narration without OpenAI

The recorder used to transcribe narration through OpenAI only. The endpoint
is now configurable on the Recorder page ("Transcription endpoint"), stored as

```js
chrome.storage.local["familiar_transcribe_v1"] = {
  baseUrl: "https://api.openai.com/v1",   // any OpenAI-compatible speech-to-text API
  model: "whisper-1",
  requireKey: true                        // false: no key needed (unset: needed for OpenAI only)
}
```

Requests go to `<baseUrl>/audio/transcriptions` (whisper.cpp server,
faster-whisper and similar local servers speak this API). With no key, no
`Authorization` header is sent. When `requireKey` is not set, a key is needed
for OpenAI only: a custom (local) endpoint may need none. The start-up probe
(a real 0.3 s transcription) still runs. A recording starts whatever the
probe says: see "Recording without transcription" in media.md. The offscreen document cannot read `chrome.storage`, so it asks
the worker (`shortcuts:transcribe_config`, own pages only) right before it
probes or transcribes; with no answer it keeps the OpenAI defaults. The
worker also sends the stored config along with the start-up probe, so a
recording does not depend on that round trip. The page warns when a key would
be sent over plain http to another machine. Requests carry no cookies and no
referrer, and a request that holds the key refuses redirects, so the key
cannot follow one to another host (the failure reads "could not reach ...").
The key stored for OpenAI is sent to whatever base URL you set: remove it
before pointing the recorder at a server that should not see it. Unset, the
recorder uses its OpenAI defaults.

## Errors used

`shortcut_not_found` (unknown shortcut), `invalid_args` (missing input, bad
steps, a refused save), `not_supported` (the run window could not be opened).

## Check by hand in a browser

These pass against the chrome mock only; nobody has run them in Chrome yet.

1. Open the extension settings, Shortcuts. Create `/hello` with steps
   `[{"name": "navigate", "input": {"url": "https://example.com/"}}, {"name": "get_page_text"}]`.
   From pi: `shortcuts_list`, then `shortcuts_execute {"tabId": <tab>, "command": "hello"}`.
   Expect two `[i/2]` lines and `Done: all 2 steps ran.`
2. Add a step `{"name": "find", "input": {"query": "zzz-not-there"}}` in the
   middle and run again: expect it to stop there and say the rest did NOT run.
3. A prompt shortcut from pi: expect the `Shortcut /x: carry out the following now` text.
4. Set a daily schedule two minutes from now on `/hello`. Watch for the
   notification, the run in the history, and that a second run (set the time
   again) reuses the same tab.
5. Click Run now on a shortcut with an input: the input box appears; the run
   happens in its own tab, not the settings tab.
6. Recorder: record a short search, then Save as shortcut. Check the draft
   (steps, `text_1` input), save, and run it with another term.
7. `set_config shortcut_runner panel` and run a prompt shortcut: a small
   window opens. Until the side panel package's page is in this build it
   times out after 15 minutes and the history says so. Run it again and close
   the small window yourself: within a few seconds the history says
   `Run window closed`.
8. Export, delete one, import the file: the deleted one returns; a scheduled
   one comes back switched off.
9. Recorder page, Transcription endpoint: point it at a local whisper server
   with "Requires an API key" off, remove the key, record a few spoken
   seconds. The recording starts, and the narration track is filled.
