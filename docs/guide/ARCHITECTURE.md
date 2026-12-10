# Familiar: architecture

How feature modules plug into the extension and the host without editing each
other. Read this before adding or changing a feature module.

## The problem this solves

`extension/background.js` is a 3300-line service worker. Every feature module
needs something from it: a tool handler, a check before a tool runs, a change
to what a tool returns. If each feature edited that file, every pair of
features would conflict.

So features do not live there. Each one is a module in its own folder, and the
worker exposes one seam, `extension/familiar/registry.js`, that modules register
with. The host (`host/`) has the same idea with file discovery.

## Extension side

### The registry (`extension/familiar/registry.js`)

Pure JavaScript, no `chrome.*`. The worker imports the singleton `familiar`.

| Call | Use |
|---|---|
| `familiar.install(name, installFn)` | Install a feature module from its slot. A module that throws is recorded and skipped. `familiar.modules()` lists the outcome. |
| `familiar.defineTool(name, handler, owner)` | Add a tool, or replace a built-in one. `handler(args, meta)` returns `{ content: [...] }`. |
| `familiar.original(name)` | The built-in handler a module's tool replaced, to delegate to it. |
| `familiar.wrapTools({ id, order, wrap, filter })` | Run code around tools. `wrap(name, next)` returns `async (args, meta) => ...`. |
| `familiar.call(tool, args, meta)` | Run any tool from inside the extension, through all wrappers. Never rejects. |
| `familiar.core` | The worker's helpers and state (see below). |
| `familiar.registerConfig(key, { description, default, validate })` | Declare a setting for `get_config` / `set_config`. |
| `familiar.config(tabId)` | Effective settings for a tab, with registered defaults applied. |
| `familiar.text(str)`, `familiar.error(code, message, hint)` | Build results. |
| `familiar.isErrorResult(result)`, `familiar.firstText(result)` | Inspect results. |
| `familiar.markComposite(name)`, `familiar.isComposite(name)` | Tools that only run other tools. |
| `familiar.on(event, fn)`, `familiar.emit(event, payload)` | Events: `native:connect`, `native:disconnect`, plus module events. |
| `familiar.onNativeMessage(type, fn)` | Claim a message type the native host sends. |
| `familiar.setOverride(name, fn)`, `familiar.getOverride(name)` | Named behaviour overrides (table below). |

`defineTool` and `wrapTools` must be called while the worker starts (from the
module's `install`). `familiar.finalize(toolHandlers)` runs once at the end of
`background.js`; after it they throw.

### Slots in `background.js`

`background.js` has one slot per package, between `familiar.setCore({...})` and
`familiar.finalize(toolHandlers)`:

```js
// ---- slot: agent (pkg/agent-efficiency) -----------------------------------
// (empty slot: agent)
```

A package replaces the single placeholder line of its own slot with:

```js
import { install as installAgent } from "./familiar/agent/index.js";
familiar.install("agent", installAgent);
```

and touches nothing else in the file. `familiar.install` runs the module's
`install(familiar)` and contains a throw, so one broken feature cannot stop the
worker from starting (`familiar.modules()` lists what installed and what failed).
`install(familiar)` must be synchronous and
must register every `chrome.*` event listener it needs before it returns:
Manifest V3 only wakes a service worker for listeners registered during the
first turn of the event loop.

### Module layout

```
extension/familiar/<slot>/index.js     export function install(familiar) { ... }
extension/familiar/<slot>/*.js         the feature, split into testable files
```

Rules for module code:

- Read worker helpers lazily (`familiar.core.cdp(...)` inside a handler), never at
  import time.
- Keep logic in pure functions that take what they need as arguments, so node
  tests can call them directly.
- A wrapper must forward both arguments: `next(args, meta)`.
- A wrapper that does not mean to handle composite tools must skip them:
  `if (familiar.isComposite(name)) return next;`

### `meta`

Every handler and wrapper receives `meta` as its second argument:

```js
{
  source: "mcp" | "panel" | "batch" | "shortcut" | "schedule",
  session: "stable id of the calling session" | null,
  sessionName: "label" | null,
  clientId: "native host client id" | null,   // mcp only
  requestId: "h3_17",                          // mcp only
  parent: "browser_batch"                      // set by composite tools
}
```

A tool that runs other tools passes its own `meta` on, adding `parent`:
`familiar.call(name, input, { ...meta, parent: "browser_batch" })`.

### Wrapper order

Lower order sits closer to the tool. Higher order sees the call first and the
result last.

| Order | Owner | What it does |
|---|---|---|
| 900 | sessions | Tab belongs to the calling session; activity indicator. |
| 800 | permissions | Permission gate before the tool runs. |
| 700 | permissions | Untrusted-content markers and injection flags on the result. |
| 650 | media | Image result policy (inline, path, omit). |
| 200 | agent | JavaScript dialog fast-fail before; change summary after. |
| 100 | media | Screenshot scale and zoom crop; GIF frame capture. |

### `familiar.core`

Set by `background.js`. State: `nativePort`, `tabGroupId`, `tabGroupTabs`,
`settingsStore`, `configHydrated`, `recorder`, `toolHandlers`, `SETTING_DEFS`,
`attachedTabs`, `consoleMessages`, `networkRequests`, `screenshotStore`,
`pointerPosByTab`. Functions: `askHost(msg)`, `postToHost(msg)`,
`isInGroup(tabId)`, `ensureTabGroup(createIfEmpty)`, `formatTabContext(tabs)`,
`resolvedSettings(tabId)`, `storeSetting(key, value, tabId)`, `detectBrowser()`,
`braveBrowser()`, `cdp(tabId, method, params)`, `ensureAttached(tabId)`,
`ensureDomain(tabId, domain)`, `raceDeadline(promise, ms, label)`, `sleep(ms)`,
`sendContentMessage(tabId, message)`, `resolveRefToCoordinates(tabId, ref)`,
`takeScreenshot(tabId)`, `saveShotFile(base64)`, `mouseClick`,
`dispatchMouse`, `fireMouse`, `hitTestAt`, `formatHit`, `parseKeyCombo`,
`parseModifierString`, `debugLog(kind, detail, extra)`, `summarizeArgs(args)`,
`ensureOffscreen()`, `readTranscribeKey()`.

`core.askHost(msg)` asks the native host something and resolves with the
`result` of its reply (20 second limit). The host side answers with
`ctx.reply(msg, { ok: true, result })` or `{ ok: false, error }`.

### Overrides

| Name | Signature | Set by | Used by |
|---|---|---|---|
| `isInGroup` | `async (tabId) => boolean` | sessions | the worker's built-in handlers |
| `adoptTab` | `async (tabId, meta) => ({ groupId })` | sessions | panel (has its own fallback) |
| `dialogState` | `(tabId) => ({ type, message, defaultPrompt, url } or null)` | agent | sessions (navigate), anyone |
| `permissionSummary` | `() => ({ mode, panelMode, panelEffective, sitePolicy, pending })` | permissions | sessions (`browser_status`) |

Always treat an override as optional: `familiar.getOverride(name)` returns null
when the package that provides it is not installed.

### Events between packages

`familiar.emit(event, payload)` / `familiar.on(event, fn)`:

| Event | Payload | Emitted by | Heard by |
|---|---|---|---|
| `native:connect`, `native:disconnect` | none | worker | sessions |
| `session:joined` | `{ session, sessionName, source }` | panel (its own window sessions), shortcuts (schedule runs) | sessions |
| `session:gone` | `{ session }` | panel, shortcuts | sessions, permissions |
| `session:ended` | `{ session, source }` | sessions, once a session (MCP clients included) ends after its grace period | permissions (drops prompts, grants, plan) |
| `tool:cancel` | `{ requestId }` | agent, from the host's `tool_cancel` | agent (`browser_batch`), shortcuts (steps runs) |

A headless shortcut run borrows the session it was given and emits neither
`session:joined` nor `session:gone`, so it cannot end the MCP client's session
or wipe its approvals.

### Result texts other code reads

Two built-in results are parsed by other packages, so a package that replaces
these tools keeps the format:

- `tabs_context_mcp`: the first text block starts with one JSON line,
  `{"availableTabs":[{"tabId":1,"title":"...","url":"..."}],"tabGroupId":5}`.
- `tabs_create_mcp`: the text contains `Tab ID: <n>` for the new tab.

### Results and errors

Tools return `{ content: [{ type: "text", text }, { type: "image", data, mimeType }] }`.

New failures use `familiar.error(code, message, hint)`, which renders as

```
Error [code]: message
Next step: hint
```

and sets `isError: true`. A weak model can match on the bracketed code, and
`familiar.isErrorResult` recognises both this shape and the plain-text failures of
the built-in handlers. Codes in use:

`unknown_tool`, `tool_threw`, `invalid_args`, `not_supported`,
`permission_required`, `permission_denied`, `site_blocked`, `domain_changed`,
`tab_not_in_session`, `no_tab`, `stale_ref`, `dialog_open`, `batch_nested`,
`batch_too_long`, `timeout` (`wait_for`), `upload_path_denied`,
`upload_too_large`, `image_expired`, `no_browser`, `browser_not_found`,
`llm_unreachable`, `llm_bad_response` (panel only), `shortcut_not_found`.

A tool must never hang waiting for a person. If it needs the user, it waits a
bounded time and then returns an error that says what the user has to do.

### Settings

Settings are plain keys in the worker's config (`set_config`, stored in
`chrome.storage.local["familiar_config_v1"]`). A module declares each key with
`familiar.registerConfig` and reads it with `familiar.config(tabId)`. Each default keeps
the core's built-in behaviour unless this document says otherwise.

### Storage keys shared between packages

| Key (area) | Owner | Shape |
|---|---|---|
| `familiar_config_v1` (local) | worker | Flat settings object. |
| `familiar_llm_v1` (local) | panel | `{ baseUrl, model, apiKey, temperature, maxTokens, contextTokens, vision, toolMode, systemPromptExtra, requestTimeoutS, maxSteps, allowJavascript, saveHistory }` |
| `familiar_shortcuts_v1` (local) | shortcuts | `{ version: 1, shortcuts: [Shortcut] }` |
| `familiar_shortcut_runs_v1` (local) | shortcuts | `{ runs: [Run] }`, newest first, at most 50. |
| `familiar_permissions_v1` (local) | permissions | Site rules and decision history. |
| `familiar_device_v1` (local) | sessions | `{ deviceId, displayName }` |
| `familiar_panel_v1` (local) | panel | Saved conversations. |
| `familiar_sessions_v1` (session) | sessions | Session records and their tab groups. |
| `familiar_perm_pending_v1`, `familiar_perm_state_v1` (session) | permissions | Open prompts; per-session grants, plans and answers that must survive a worker restart. |
| `familiar_transcribe_v1` (local) | shortcuts | Recorder transcription endpoint (`baseUrl`, `model`, `requireKey`). |
| `familiar_shortcut_pending_v1` (session) | shortcuts | Headless runs waiting for `shortcuts:run_finished`. |

`Shortcut`:

```js
{
  id: "sc_ab12cd34",            // "sc_" + 8 base36 chars
  command: "summarize",         // unique, /^[a-z0-9][a-z0-9_-]{0,39}$/, no leading slash
  description: "One line",
  prompt: "Text for a model",   // "" when the shortcut is steps only
  steps: null,                  // or [{ name: "navigate", input: { url: "..." } }, ...]
  isWorkflow: false,            // true when it came from a recording or has steps
  inputs: [],                   // [{ name, description, default }], used as {{name}}
  url: null,                    // optional start URL
  schedule: null,               // or { kind, time, weekday, day, month, date, enabled }
  source: "manual",             // "manual" | "recording" | "agent"
  createdAt: 0, updatedAt: 0    // epoch ms
}
```

Other packages may read `familiar_shortcuts_v1`. Only the shortcuts package and the
panel's "save as shortcut" action write it, and both keep this shape.

### Messages between extension pages and the worker

`chrome.runtime.sendMessage({ familiar: "<slot>:<verb>", ... })`. A module's
`onMessage` listener ignores every message whose `familiar` field does not start
with its own slot name, and returns `true` only when it will answer
asynchronously. The recorder's existing messages (`__familiar`, `__familiar_offscreen`,
`type: "audit_events"`) are left alone.

Messages in use: `permissions:decide` (prompt page and permissions settings
page only), `shortcuts:run`, `shortcuts:run_finished`,
`shortcuts:transcribe_config`, and each settings page's own `<slot>:state`,
`<slot>:set_config` style messages. Every listener checks that the sender is
one of the extension's own pages.

Extension pages cannot use inline scripts or inline event handlers (Manifest V3
content security policy). Every page loads a script file.

### Running a shortcut prompt with the in-browser model

The shortcuts package starts a run by opening

```
sidepanel/panel.html?run=<shortcutId>&runId=<id>&tabId=<n>&headless=1&inputs=<url-encoded JSON>&session=<id>&sessionName=<name>
```

in a small unfocused popup window. The panel package's page runs the prompt
with the configured model, then sends
`{ familiar: "shortcuts:run_finished", runId, shortcutId, ok, summary, error }` and
closes itself.

### Settings pages

`extension/settings/` holds one page per package (`llm.html`,
`permissions.html`, `media.html`, `shortcuts.html`, `sessions.html`,
`agent.html`), each with its own script, all linking `settings.css` and calling
`mountNav("<file>")` from `common.js`. A page that is not built yet shows as
struck through in the navigation bar.

## Host side

### Discovery instead of registration

`host/familiar/load.js` imports every `*.js` file in `host/tools/` and
`host/native/` in name order (files starting with `_` are skipped). A package
drops in one file per folder and edits nothing else.

`host/tools/<slot>.js` may export:

```js
export function extendTools(api) {
  // api = { z, tools, addTool(def), patchTool(name, fn), addParams(name, shape), setDescription(name, text) }
  api.addTool({ name: "my_tool", description: "...", paramShape: { tabId: api.z.number() } });
  api.addParams("computer", { scale: api.z.number().min(0.1).max(1).optional().describe("...") });
}
export const localTools = { my_tool: async (args, ctx) => ctx.textResult("answered in the MCP server") };
export const timeouts = { my_slow_tool: 180000 };   // ms, default 60000
```

When several files set a timeout for the same tool, the longest wins.

`host/native/<slot>.js` may export:

```js
export const handlers = { my_message: (msg, ctx) => ctx.reply(msg, { ok: true, result: 1 }) };
export const hostTools = { my_host_tool: async (args, ctx) => ({ content: [{ type: "text", text: "ok" }] }) };
export function init(ctx) {}
```

`ctx` is `{ writeNativeMessage, reply, clients, clientInfo, sendToClient, broadcast, configDir, bridge }`,
plus `clientId` and `client` (`{ session, name, pid, connectedAt }`) for a host tool.
`bridge` is the sessions package's view of the browsers on this bridge.

### Several browsers on one bridge

The first native host owns the pipe; a second browser's host joins it as a
peer. Native messages: `browser_hello` (an extension says who it is),
`browser_peer` and `peer_ack` (a peer joins the owner), `connect_request`,
`connect_accept` and `connect_closed` (`switch_browser` prompts),
`tool_cancel` (a client cancelled, or hit the server's time limit). The owner
checks its socket file every `FAMILIAR_PIPE_CHECK_MS` (5 s) and steps aside when it
was taken, writing a `displaced:` line to `host-exits.log`.

The bridge is trusted only when this account owns it. The socket goes in
`familiar-<uid>` under `$XDG_RUNTIME_DIR` on Linux (else the temp folder) and
under the per-user temp folder on macOS, even when `TMPDIR` is unset. Hosts,
MCP servers and the doctor refuse a socket folder that is a link, belongs to
another account or is open to others, and a socket file another account owns
(`host/endpoint.js`), so nobody else can pre-create the folder and pose as
the owner. A Windows pipe has no folder to check: there every opener
(`client_hello`, `browser_peer`) carries a `nonce`, the owner answers with
`proof` (an HMAC under `bridge.key`, 0600 in the config folder), and clients
and peers refuse an owner that cannot prove it. `FAMILIAR_BRIDGE_PROOF=require`
turns that on elsewhere too. The host writes everything it saves with umask
077 (files 0600, folders 0700).

### Environment

| Variable | Read by | Use |
|---|---|---|
| `FAMILIAR_SESSION`, `FAMILIAR_SESSION_NAME` | MCP server | Stable session id and the label on its tab group. |
| `FAMILIAR_TOOLS`, `FAMILIAR_HIDE_TOOLS` | MCP server | Only list these tools / leave these out (a small model reads fewer schemas). |
| `FAMILIAR_CONFIG_DIR` | host, server, doctor | Where logs, screenshots, GIFs and recordings go (default `~/.config/familiar`). |
| `FAMILIAR_PIPE` | host, server | The bridge socket (tests use a scratch one). |
| `FAMILIAR_SWITCH_WAIT_MS` | native host | How long `switch_browser` waits for a click. |
| `FAMILIAR_PIPE_CHECK_MS` | native host | How often the owner checks its socket file. |
| `FAMILIAR_BRIDGE_PROOF` | host, server | `require`: refuse a bridge owner without a valid proof (always on for Windows). |

### Argument repair

Before the MCP SDK validates a call, the server repairs what small models
send: `tabId`, `coordinate`, `start_coordinate` and `region` as strings
(`normalizeArgs`), and, for every tool, a boolean or number parameter
sent as `"true"`, `"false"` or a numeric string (`coerceBySchema`, guided by the
tool's zod schema). The agent package's schemas also repair a
`browser_batch` whose actions arrive as a JSON string.

Every tool the extension answers needs a schema in `host/tools/` or the MCP
client never sees it. Keep schemas flat and descriptions short: a small local
model fills simple schemas far more reliably.

### Sessions

Each MCP server process has a stable session id (`FAMILIAR_SESSION`, else a random
UUID) and an optional label (`FAMILIAR_SESSION_NAME`). It is sent in `client_hello`.
The native host attaches `session` and `sessionName` to every forwarded
`tool_request`, and tells the extension `client_joined` and `client_gone`.

### Size limits

A native message from the host to the extension is limited to 1 MB by the
browser; from the extension to the host, 64 MB. Send file paths to the
extension, not file contents.

## Tests

Plain node, no framework. `node test/run-all.mjs` runs every `*.test.mjs` under
`test/` and `host/test/` (`--fast` skips the slow multi-process bridge tests; a
word filters by path). Each file runs with `HOME` and `FAMILIAR_CONFIG_DIR` in a
fresh temp folder, so a test that starts a real native host never writes to
the real `~/.config/familiar`. `test/integration/` and
`host/test/integration/` check the packages together.

| Helper | Use |
|---|---|
| `test/_mock-chrome.mjs` | `mockChrome(options)`: in-memory `chrome.*` with call recording. |
| `test/_harness.mjs` | `makeWorld(options)`: registry + fake worker core + chrome mock, for unit tests of a module. `ok`, `section`, `done`. |
| `test/_worker.mjs` | `bootWorker(options)`: the real `background.js` in node, for end-to-end tests. One worker per process. The worker keeps timers alive, so end the file by calling `process.exit` with `process.exitCode`. |
| `host/test/seam.test.mjs` | Pattern for testing the real native host with a fake extension and client, with fixture modules via `FAMILIAR_TEST_MODULES`. |

Package tests live in `test/<slot>/` and `host/test/<slot>/`. Tests never touch
a real browser, never write outside a temp directory, and never call a real
model endpoint: `fetch` is mocked.

The shared helpers are not edited from a package branch. Extend them in your
own test files.

## File ownership

| Path | Owner |
|---|---|
| `extension/content.js` | agent |
| `extension/familiar/<slot>/`, `test/<slot>/`, `host/test/<slot>/`, `host/tools/<slot>.js`, `host/native/<slot>.js`, `docs/guide/<slot>.md` | that slot's package |
| `extension/sidepanel/`, `extension/settings/llm.*` | panel |
| `extension/recorder/` and the recorder section of `background.js` | shortcuts |
| `host/native-host.js`, `host/tool-runtime.js`, `host/mcp-server.js`, `host/endpoint.js`, `install.sh` | sessions |
| `extension/background.js` outside the owner's slot, `extension/manifest.json`, `extension/familiar/registry.js`, `host/familiar/load.js`, `host/tool-definitions.js`, `test/_*.mjs`, `test/run-all.mjs`, `README.md`, `extension/settings/common.js`, `settings.css`, `index.html`, `hub.js` | nobody: change only in a dedicated integration commit |
