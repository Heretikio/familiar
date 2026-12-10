# Chat side panel

A chat in the browser's side panel that drives the page you are looking at.
It talks to any OpenAI-compatible chat endpoint (by default your local model
at `http://127.0.0.1:8080/v1`, model `local-model`) and runs the agent loop inside
the panel, with the same tool handlers MCP clients use. Nothing is sent
anywhere except the endpoint you configure.

MCP clients (pi, Claude Code) are not affected: they keep using the MCP
server and their own model. The panel is an extra way in.

## Opening it

Open the panel with:

- a click on the toolbar icon (recording is on the icon's right-click menu,
  "Start recording" / "Stop recording", and on its own keyboard command; the
  same menu has "Run shortcut", one item per saved shortcut, run like "Run
  now" on the Shortcuts page),
- the keyboard command `Cmd+Shift+F` on macOS, `Ctrl+Shift+F` elsewhere (change it at
  `chrome://extensions/shortcuts`; Chrome applies this default only on a fresh install,
  so an existing install keeps the key it had),
- right-click the toolbar icon, then Chrome's own "Open side panel" (Familiar
  adds no item of its own there),
- "Open side panel" on the settings page (Settings, Chat model).

When it opens, the panel attaches to the active tab of its window (that tab
joins the MCP tab group). When you switch tabs, it does not follow on its
own: it offers "Use this tab", and only that click hands it the new tab.

Without the sessions package there is one MCP tab group, shared by the chat
and every MCP client. A tab you hand to the chat is therefore also a tab your
MCP agent (pi) can drive, until you drag it out of the group. The sessions
package gives the chat a group of its own.

## Setup for a local endpoint

1. Start an OpenAI-compatible server, for example llama.cpp's `llama-server`
   (`--jinja` enables native tool calls), LM Studio, vLLM or Ollama's
   `/v1` API. Check that `http://127.0.0.1:8080/v1/models` answers.
2. Open Settings, Chat model (`settings/llm.html`). Set the base URL (the
   part before `/chat/completions`), the model id and, if your server wants
   one, the API key. "Test connection" lists the models the server offers.
3. Set "Context window" to the window your server is actually configured for.
   The default 32768 is conservative: a bigger value lets the chat keep more
   of the conversation and more page text.
4. Open the panel and ask something about the page.

No CORS setup is needed: the extension has host permissions, so its pages
can reach a local server directly. The browser still sends an
`Origin: chrome-extension://<id>` header, and a server that checks it answers
HTTP 403. Ollama does: start it with `OLLAMA_ORIGINS=chrome-extension://*`.
llama.cpp, LM Studio and vLLM do not check it.

## Settings (`chrome.storage.local["familiar_llm_v1"]`)

| Setting | Default | What it does |
|---|---|---|
| `baseUrl` | `http://127.0.0.1:8080/v1` | Endpoint root. Must be `http:` or `https:`, with no user name, password, query or fragment. |
| `model` | `local-model` | Model id sent in every request. |
| `apiKey` | empty | Sent as `Authorization: Bearer <key>` only when set. |
| `temperature` | `0.2` | 0 to 2. |
| `maxTokens` | `2048` | Reply length limit per request. |
| `contextTokens` | `32768` | The model's window; the context budget derives from it. Conservative: raise it. |
| `vision` | `false` | Offer the `screenshot` tool and send screenshots to the model. Off: no image is ever sent. |
| `toolMode` | `auto` | `native`: the server's tool calling. `json`: tools described in the prompt, calls written in the text. `auto`: native, also accepting calls written in the text, and switching to `json` for the conversation if the server refuses the `tools` field. |
| `maxSteps` | `30` | Tool calls per message before the turn stops. |
| `allowJavascript` | `false` | Offer the `run_javascript` tool. |
| `systemPromptExtra` | empty | Appended to the system prompt. |
| `requestTimeoutS` | `300` | Per request to the model. |
| `saveHistory` | `true` | Keep the last 20 conversations in `familiar_panel_v1`. |

"Reset to defaults" restores every setting except the key, which has its own
"Remove key" button.

Related setting of the permissions package: `permission_mode_panel` (set with
`set_config` or on the permissions settings page) can make the panel ask
before acting while MCP clients do not, or the other way round. When a tool
answers `Error [permission_required]`, the panel shows "Waiting for your
answer in the Familiar permission prompt", re-sends the same call up to 3
more times while you decide (Stop ends the wait), and only then hands the
error to the model.

## The tools the model sees

The panel does not give the model the MCP schemas. It offers a short, flat
set and fills in the tab id itself:

| Tool | Arguments | Runs |
|---|---|---|
| `open_url` | `url`, `new_tab?` | `navigate` (or `tabs_create_mcp` then `navigate`). http(s) only, or `back` / `forward`. |
| `read_page` | `interactive_only?` (default true) | `read_page` with `filter` and `max_chars` from the budget |
| `get_text` | none | `get_page_text` with `max_chars` |
| `find` | `query` | `find` |
| `click` | `ref?`, `x?`, `y?`, `double?` | `computer` `left_click` / `double_click` |
| `type_text` | `text`, `ref?`, `submit?` | click the ref, `computer` `type`, then `key Enter` if `submit` |
| `fill` | `ref`, `value` | `form_input` |
| `press_key` | `keys` | `computer` `key` |
| `scroll` | `direction`, `amount?` (1 to 10) | `computer` `scroll` at the viewport centre |
| `wait` | `seconds` (at most 10) | `computer` `wait` |
| `screenshot` | none | `computer` `screenshot` (only with `vision`) |
| `tabs` | `action`: `list`, `new`, `close`, `use`; `tabId?` | `tabs_context_mcp`, `tabs_create_mcp`, `tabs_close_mcp`, or switch the chat's tab |
| `run_javascript` | `code` | `javascript_tool` (only with `allowJavascript`) |

The model cannot take over your other tabs: `tabs use` accepts only a tab
that `tabs_context_mcp` lists for the chat's session. Handing the chat a tab
outside that list happens only from your click ("Use this tab", or the
attach when the panel opens). Browser pages, the Chrome Web Store, other
extensions' pages and Familiar's own pages are refused.

Page text returned by `read_page`, `get_text`, `find` and `run_javascript`
(its errors too) is put inside exactly one `<untrusted_page_content>` wrapper,
and the system prompt tells the model that such text is data, never an
instruction. A wrapper already in the text is not trusted, because one added
by the permissions package and one forged by the page look the same: a
leading opening tag is dropped, every other such tag is defused (`<` becomes
`&lt;`), and a fresh wrapper goes around everything. The results of the other
tools are short status lines and are cut to 2000 characters.

## What leaves the browser

Only to the configured base URL, and nowhere else: the conversation, the
system prompt (with the current tab's title and URL), the page text and
element lists the model reads, tool results and, with `vision` on,
screenshots. Requests use `credentials: "omit"`, `referrerPolicy:
"no-referrer"` and `redirect: "error"`, so no cookies go along and the key
cannot follow a redirect to another host (a redirect is reported as an error
telling you to use the final URL).

## The API key

- Stored in plain text in the browser profile, in `chrome.storage.local`
  under `familiar_llm_v1`. The panel module sets the storage access level to
  trusted contexts, so web pages and content scripts cannot read it (this
  also covers the recorder's own key).
- The key field is a password field that is never filled with the saved key;
  it shows "set" or "not set" and has a "Remove key" button.
- With a key set and a plain `http:` URL to a host that is not loopback
  (`127.0.0.0/8`, `::1`, `localhost`), the settings page and the panel
  header warn: "The key is sent unencrypted to <host>."
- The key never appears in a URL, an event, an error message (a server that
  echoes it gets it replaced by `<SET>`), a saved conversation or a log line.

## Saved conversations

With `saveHistory` on, the last 20 conversations are kept in
`chrome.storage.local["familiar_panel_v1"]`, without screenshots, with each tool
result cut to 2000 characters and each conversation to 200 KB. "Saved
conversations" in the panel reopens one; "Clear history" (panel or settings
page) deletes them all.

## Shortcuts

Typing `/` in the composer lists the shortcuts in
`chrome.storage.local["familiar_shortcuts_v1"]` that have a prompt (step-only
workflows are run by the shortcuts package, not the chat). Choosing one puts
its prompt in the composer, asking for its `{{inputs}}` first. "Save as
shortcut" on one of your messages adds it to the same store (source
`manual`, no schedule, a unique command from its first words).

Headless runs: the shortcuts package opens
`sidepanel/panel.html?run=<id>&runId=<id>&tabId=<n>&headless=1&inputs=<json>&session=<id>&sessionName=<name>`.
The page runs that shortcut's prompt in the given session, on the given tab
(never adopting it: a tab the session does not have ends the run), with
nobody to answer prompts (a permission prompt ends the run with "needs
permission: <host>"), then sends `shortcuts:run_finished` and closes.

## How a turn works, and how it ends

The loop asks the model, runs its tool calls one at a time, feeds the
results back and repeats. Every way out ends with a visible message:

- a reply with no tool call: the answer;
- `maxSteps` reached: "Stopped after N steps" with the last result;
- 3 malformed tool calls in a row (unparseable arguments, an unknown tool,
  invalid arguments): stopped, suggesting another tool mode;
- the same call with the same arguments 3 times in a row (8 for `scroll`
  and `press_key`, 5 for `wait`, which repeat legitimately): stopped;
- a model error (unreachable, HTTP error, timeout, bad reply): shown with the
  endpoint, and the header dot turns red;
- Stop: ends the request and any permission wait at once; a tool call
  already sent to the page may still complete, and the panel says so. The
  turn waits up to 3 seconds for such a call, then ends without its result
  (recorded as "result unknown").
- a reply that reached `maxTokens` in the middle of a tool call: that call is
  not run (its arguments are only the first part of a URL, a text or a
  script); the model is told to send it again, shorter. It counts as a
  malformed call.

Tolerant parsing: arguments in code fences, single quotes, bare keys,
trailing commas, Python `True` / `False` / `None` and truncated JSON are
repaired; tool calls written in the text are accepted as
`<tool_call>{...}</tool_call>`, a fenced or bare `{"tool"|"name": ..., "arguments"|"args"|"parameters": {...}}`,
and the Qwen `<function=name><parameter=k>v</parameter></function>` form. A
flattened call such as `{"tool": "click", "ref": "ref_3"}` (arguments next to
the name) is accepted too.

On the wire, two user messages in a row (a tool result and its screenshot in
JSON mode, or what remains after old exchanges were dropped) are sent as one,
because several chat templates refuse roles that do not alternate. In JSON
mode, native tool calls left in the history from before the mode changed are
sent as text. With `vision` off, screenshots from earlier in the conversation
(taken while it was on) are removed before the next request.

Context budget: tokens are estimated as characters / 3.5. Each request stays
under 75% of `contextTokens` minus `maxTokens`: first old tool results (all
but the 2 newest) are replaced by a note, then old screenshots are dropped,
then the oldest exchanges (keeping the system prompt, your first message and
the last 4 messages), and as a last resort long messages are cut. At most
the 2 newest screenshots are ever kept. `read_page` and `get_text` get
`max_chars` of 20% of the window.

## The worker bridge

The page talks to the service worker over one port named `familiar-panel`
(`hello`, `call`, `adopt`, answered with `hello_ack` and `result`). Only the
extension's own pages are accepted as senders.

- Keep-alive: Manifest V3 stops an idle worker after about 30 seconds, and an
  open port does not prevent that. While its port is open the page sends a
  `ping` every 20 seconds, so the worker (and what it keeps in memory: the
  session, a call in flight, a permission prompt) stays up as long as the
  panel is open. If the worker stops anyway, the next call reconnects.
- Session events: the bridge says `session:joined` when the first page of a
  window connects as `panel:<windowId>` and `session:gone` when the last one
  leaves. A headless shortcut run borrows its session (from a schedule, or
  from the MCP client that called `shortcuts_execute`), so its port sends
  neither event: the owner of that session announces and ends it. Saying
  `session:gone` for a borrowed session would make the permissions and
  sessions packages forget a session that is still in use.

## Limits

- No streaming: one request, one reply, with an elapsed-time indicator.
- Stop cannot cancel a tool call already running in the page. It only stops
  waiting for it.
- A redirect from the endpoint is refused. In a browser that looks exactly
  like a server that is down, so the "could not reach" message mentions both.
- The headless run URL is trusted: whoever can open
  `sidepanel/panel.html?headless=1&session=...` chooses the session it runs
  in. Web pages cannot open extension pages; an MCP agent could, with
  `navigate`, unless the sessions package's `protect_own_pages` is on (its
  default).
- The fallback tab adoption (without the sessions package) uses the one MCP
  tab group. If that group lives in another window, adopting a tab in this
  window is refused rather than moving your tab to the other window: open
  the panel in the group's window, or drag the tab into the group. The
  sessions package's `adoptTab` replaces this with per-session groups.
- `scroll` uses the viewport centre learned from the last `read_page`, else
  the point (400, 300).
- Token counts are estimates; a model with an unusual tokenizer may need a
  smaller `contextTokens`.
- Quick mode (single-letter commands) is not built.

## Check by hand in a browser

These pass against the chrome mock but have not been run in a real browser:

1. Reload the extension. Click the toolbar icon: the panel opens and no
   recording starts. Right-click the icon: "Start recording" starts one (REC
   badge), and the same item, now "Stop recording", stops it.
2. Press `Cmd+Shift+F` (macOS) or `Ctrl+Shift+F`, and right-click the icon, "Open side panel":
   both open the panel.
3. With your local server up, the header dot is green and shows the tab you
   are on. With it down, the dot is red and the note names the URL tried.
4. Ask "What is this page about?", then a two-step task ("search this site
   for X"). Tool rows expand to show the full result.
5. Switch tabs: "Use this tab" appears; the chat does not follow until you
   click it. Try it on `chrome://settings` and on the settings page itself:
   both are refused.
6. Press Stop during a long turn: it ends with the "may still complete" note.
   Leave the panel open and idle for a few minutes with no MCP client
   connected, then send a message: it works at once (the keep-alive ping kept
   the worker up; `chrome://serviceworker-internals` shows it running).
7. Settings: save a key, reload the page (the field stays empty, "set" is
   shown); use an `http://` LAN address and see the warning; "Test
   connection" lists your models; a `ftp://` URL is refused.
8. In a web page's DevTools console, `chrome.storage` is not available, and
   from a content-script context `chrome.storage.local.get` is refused.
9. Save a message as a shortcut, type `/` and pick it.
10. With the permissions package installed and `permission_mode_panel` set
    to ask, a click shows the prompt and the panel waits for your answer.
