# Agent efficiency (package `agent`)

Make every round trip count for a small local model: several actions in one
call, less text for the same information, fast and clear failures, and a note
of what an action changed.

Code: `extension/familiar/agent/` (installed from the `agent` slot line in
`extension/background.js`), new `familiar*` messages in `extension/content.js`,
schemas in `host/tools/agent.js`, settings page `extension/settings/agent.html`.
Tests: `test/agent/`, `host/test/agent/`.

## Recommended local-model profile

For a small local model (for example one served to pi), set:

| Setting | Value |
|---|---|
| `read_page_default_filter` | `"interactive"` |
| `read_page_max_chars` | `12000` |
| `page_text_max_chars` | `12000` |
| `batch_max_images` | `1` |

The settings page has a "Use the local model profile" button that applies
these four values. An agent can also set them with `set_config`.

## Settings

All of them are read with `get_config` and changed with `set_config` (or the
settings page, which writes `chrome.storage.local["familiar_config_v1"]`). A value
of the wrong type or out of range is refused by `set_config` with
`Error [invalid_args]` and the old value stays (see "set_config feedback").

| Key | Default | Values | Meaning |
|---|---|---|---|
| `read_page_default_filter` | `"all"` | `"all"`, `"interactive"` | Filter `read_page` uses when the call passes none. |
| `read_page_max_chars` | `50000` | whole number 1000 to 500000 | `read_page` budget when the call passes no `max_chars`. |
| `page_text_max_chars` | `50000` | whole number 1000 to 500000 | `get_page_text` budget when the call passes no `max_chars`. |
| `page_text_include_hidden` | `false` | boolean | `true`: `get_page_text` also returns text a person cannot see. |
| `js_result_max_chars` | `20000` | whole number 500 to 500000 | Cap on a `javascript_tool` result. |
| `log_max_chars` | `20000` | whole number 500 to 500000 | Cap on console and network output. |
| `batch_max_actions` | `25` | whole number 1 to 100 | Largest `browser_batch` accepted. |
| `batch_max_images` | `3` | whole number 0 to 20 | Images a batch result keeps (the last ones). |
| `batch_time_budget_s` | `100` | whole number 5 to 170 | A batch does not start another action after this many seconds. |
| `batch_final_state` | `"summary"` | `"none"`, `"summary"` | `"summary"`: a batch ends with `Now on: "title" ("url")`. |
| `action_feedback` | `"changes"` | `"off"`, `"changes"`, `"always"` | What an action adds to its result (see "Change summary"). |
| `js_dialogs` | `"manual"` | `"manual"`, `"accept"`, `"dismiss"` | What happens when a page opens alert, confirm, prompt or a leave-page dialog. |

Per-tab values (`set_config` with `tabId`) work for every key; the batch
settings are read without a tab id, so set them globally.

## Tools

### `browser_batch` (new)

`{ actions: [{ name, input }], continueOnError? }`, at least one item, at most
`batch_max_actions`. Runs the items one at a time, in order, through the same
path an MCP call takes (`familiar.call`), so every other package's checks
(sessions, permissions, media) apply to each item. The MCP server waits up to
180 s for it.

- Validated before anything runs: too many items is `Error [batch_too_long]`;
  an item that is itself a composite tool (`browser_batch`, or any tool marked
  composite) is `Error [batch_nested]`; an unknown tool name is
  `Error [unknown_tool]` naming the item number. `list_connected_browsers`,
  `select_browser` and `switch_browser` are answered by the MCP server, not the
  browser, so they are refused with the hint to call them on their own.
- Forgiving with a weak model's arguments: `input`, `arguments` or `args`;
  input as a JSON string; parameters written flat next to `name`; a whole item
  as a JSON string; the whole `actions` list as a JSON string; `tool` instead
  of `name`; no `name` at all but an `action` key (taken as a `computer`
  action: `{"action": "left_click", "coordinate": [x, y], "tabId": 1}`, its own
  `input` kept if it has one, `name` is optional in the schema); `tabId` as a numeric string; `coordinate`, `start_coordinate` and
  `region` as `"[x, y]"` or `"x, y"`. The MCP server checks arguments against
  the schema before the extension sees them, so the schema in
  `host/tools/agent.js` repairs the string forms first (`z.preprocess`); the
  JSON schema an MCP client is shown stays the plain standard shape. The same
  repair covers `"true"` / `"false"` and numeric strings for `handle_dialog`
  `accept`, `wait_for` `timeout_s`, `read_page` `viewport_only` / `diff` and
  `get_page_text` `max_chars`.
- An item that is still unclear (neither `name` nor `action`, or an input that
  is not an object) does not refuse the batch: it fails where it stands with
  its own `[i/n] Error [invalid_args]: ...` line, the items before it have run,
  and the batch stops there like at any failing action (or goes on, with
  `continueOnError`).
- Output: per item one text block `[i/n] name[ action]: <its text>`, followed
  by that item's images; then a status list, one line per action, always:

  ```
  Status per action:
  1. navigate: ok
  2. computer left_click: refused, nothing sent: Error [stale_ref]: ...
  3. navigate: skipped (not run)
  ```

  `refused, nothing sent` marks an action Familiar turned down before sending
  anything to the page (a ref click that nothing can take, `not_clickable`,
  `off_screen`, `stale_ref`; `type` or `insert_text` with no field that takes
  text); `error` is any other failure, after which the page may have changed.
  `unknown (still running when the batch stopped)` marks an item the hard stop
  gave up on. Then `Batch finished: n of n actions ran.`
- `continueOnError: true` (default false; `"true"` is accepted too): a failing
  action does not stop the batch, the next one runs. The closing line is then
  `Batch finished: n of n actions ran, k ok and m failed (continueOnError).`,
  and the result is `isError: true` only when no action succeeded. The time
  budget, the hard stop and a client cancel still stop it.
- One exception under `continueOnError`: after a refused click (or a refused
  `type` / `insert_text`) on a tab, the `type`, `insert_text` and `key`
  actions that follow on that tab are skipped, because they were meant for
  the field that click would have focused, and sent anyway they would go to
  whatever has the focus now. Their status reads
  `skipped (not run: action i was refused, so this type would go to whatever has the focus on tab N)`,
  the closing line counts them
  (`..., k ok and m failed; s skipped after a refused action (continueOnError).`),
  and the next click or `navigate` on that tab lets input through again.
  Other tabs and other tools are not held back.
- Without `continueOnError` it stops, with `isError: true`, and always says
  which actions were NOT run:
  - first error: `Batch stopped at action i of n (error above). Actions i+1 to n were NOT run.`
  - time budget: `Batch stopped after i-1 of n actions: time budget (Ns) used up. The rest were NOT run.`
  - hard stop (an item still running 170 s after the start):
    `Batch stopped: action i of n is still running after 170 s, its result is unknown. Check the page before repeating it. Actions i+1 to n were NOT run.`
  - client cancel (host message `tool_cancel` with the request id):
    `Batch cancelled by the client after i of n actions. The rest were NOT run.`
- Only the last `batch_max_images` images are kept; each earlier one becomes
  `[screenshot from action i omitted to save context]`.
- With `batch_final_state = "summary"` the result ends with
  `Now on: "title" ("url")` for the last tab an item named (only for a tab in
  the MCP group).

### `read_page` (replaced)

Parameters: `tabId`, `filter` (`"all"` or `"interactive"`), `depth` (default
15), `ref_id`, `max_chars`, and two extra parameters: `viewport_only` (only
elements at least partly on screen) and `diff` (only what changed since the
last `read_page` of this tab with the same options).

- Line format `role "name" [ref_N] attributes`, closed by a
  `Viewport: WxH` line. With default settings and a page under the budget the
  text is the full tree, with no budget note.
- Over budget: cut at a line boundary, never inside a line, followed by
  `... (truncated: showing X of Y characters. Pass a larger max_chars, a smaller depth, filter "interactive", viewport_only, or ref_id to read one part.)`
- Unknown or removed `ref_id`: `Error [stale_ref]`, so a caller can tell
  it apart from other errors.
- `filter: "interactive"` also includes interactive ARIA roles, a
  contenteditable host (the editor itself, not every paragraph inside it),
  `tabindex` (not -1), and the element a `cursor: pointer` starts on (a
  clickable div or card); such an element without role or name prints as
  `generic "<its text>"`. `cursor` is inherited, so every node inside a link
  or button computes to `pointer` too: only the outermost element with the
  pointer cursor counts, and never `<body>` or `<html>`. (The spec said "a
  `cursor: pointer` leaf"; on a real page that lists the `<span>` inside every
  styled button a second time, and on a page with `body { cursor: pointer }`
  it lists every leaf.) `aria-hidden="true"` subtrees are skipped under this
  filter (not under `"all"`, which lists every node).
- `diff`: lines starting `- ` (gone) and `+ ` (new or changed), then
  `N lines unchanged.` A changed element shows as one `-` and one `+` line
  (refs are stable). The first diff of an option set returns the full tree and
  says so. Snapshots live in worker memory (30 at most), so a restarted worker
  starts over.
- An empty result says `No elements found` rather than reporting an
  error, since an empty match is not a failure.
- Refs survive a re-render: each ref keeps a fingerprint (tag, role, name,
  nearest id). When its element is gone, the ref is rebound to the one element
  with the same fingerprint; with none or several it is stale. An element
  that already has a live ref of its own is never taken over: after the first
  of two `Delete` buttons is removed, its ref is stale, it does not start
  meaning the other button. This also applies to `form_input`, `computer`
  with `ref` and the upload tools.
- The viewport size now comes from the content script, so `read_page` itself
  no longer needs the debugger (the dialog wrapper below still attaches it).

### `get_page_text` (replaced)

Parameters: `tabId`, `max_chars` (new; default `page_text_max_chars`).
The result starts with a `Title:` / `URL:` / `Source:` header; the source is
the page's main content element when it has one, otherwise the body.

- Over budget: cut at a word boundary, then
  `... (truncated: showing X of Y characters. Pass a larger max_chars.)`
- Text a person cannot see is left out unless `page_text_include_hidden` is
  true: `display: none`, `visibility: hidden`, `opacity: 0`,
  `aria-hidden="true"`, and text whose box is 0 by 0. Text hidden only by
  `clip` / `clip-path` in a 1 pixel box (the screen-reader "visually hidden"
  pattern) is kept. When anything was left out, the result ends with
  `(N characters of hidden text left out. Set page_text_include_hidden=true to include it.)`
  This also removes the most common hiding place for injected instructions.
  Some sites keep real content at opacity 0 until it scrolls into view: the
  note says so, and the setting brings it back.
- With `page_text_include_hidden = true` hidden text is extracted along with
  the rest.
- There is no silent length cut: the only limit is `max_chars`, and it is
  always reported.

### `find` (replaced)

Parameters unchanged: `tabId`, `query`. No model call.

- The query is split into words. Filler words (the, a, of, with, containing...)
  are dropped. Role words map to roles: button, link, input / field / box /
  textbox, search, checkbox, radio, dropdown / select / menu, tab, image /
  icon, heading.
- Each visible element is scored on its OWN role, name, placeholder,
  aria-label, title, type and text (its text only when that is 200 characters
  or less, else its direct text). Every non-role word must match; role words
  add score. Interactive elements, exact names and the deepest match win (an
  ancestor is dropped when a descendant matches too, unless the ancestor is
  interactive and the descendant is not: the `<span>` inside a `<button>`).
- Filler words do not take part in matching, so the query as typed breaks
  ties: `sign in` ranks `Sign in` above `Sign up`.
- When no element matches every word of a query of two or more words, the
  elements missing one word are offered instead, and the result says so:
  `No element matches every word of the query: these match all but one word. Check the name before acting.`
- Output is the built-in format (`[ref_N] role "name" at (x, y)`,
  `[OFF-VIEWPORT]` and its note), best 20, plus
  `More than 20 matches: showing the best 20. Use a more specific query.`
  Names are flattened to one line of at most 80 characters.

### `javascript_tool` (replaced)

Parameters: `action` (`"javascript_exec"`, still required), `text`, `tabId`,
and `timeout_s` (optional, below). Instead of `text`, `run_id`, `read_store`
or `store_key` read what is kept for the tab (below).

- Each call has a scope of its own: the code runs inside a block
  (`{` + code + newline + `}`), so its top-level `const`, `let` and `class`
  are gone when it ends and the next call may declare the same names again
  (before, a name declared in one call could clash with the next:
  `Identifier 'x' has already been declared`). The block keeps the value of
  the final expression and top-level `await`. To keep something for a later
  call, put it on `window` on purpose (`window.myData = rows`); `var` and
  `function` declarations land there too, as in any page script. On line 1
  the reported column does not count the `{`.
- `replMode: true`: top-level `await` works. Chromium only: on Firefox the
  code runs as a classic script, so a bare `await` is a SyntaxError there; the
  tool description says to wrap it in an async function and end with its
  promise.
- How a value comes back: once, readably, under a first line in Familiar's
  own words that says what it is, outside the untrusted-content markers (the
  value itself stays inside them: a script runs in the page, so its value
  may come from the page):

  | The script ends with | First line | Then |
  |---|---|---|
  | a string | `Script result: a string of N characters, shown as is (no quotes added):` | the string itself, not JSON-quoted |
  | a string holding a JSON array or object (what `JSON.stringify` returns), over 100 characters | `Script result: a string of N characters holding JSON (an array of 83 items), shown once as that JSON:` | that JSON, laid out as below, so it is not JSON inside JSON |
  | an array or object | `Script result: an array of 83 items, as JSON:` | JSON; over 100 characters, one item (or key) per line, and one level further in for a long item |
  | a number, boolean, `null`, `undefined` | none | the value, bare |
  | a DOM node, a function, something with a cycle | `Script result: not plain data (it could not be copied as JSON); the browser describes it as:` | the browser's description |

  A kept run's value (`run_id`) and saved values (`read_store`,
  `store_key`) come back the same way, with `Result of script run js-...` or
  `Saved values for tab N (familiar.store)` in the first line.
- Several values from one run: end the script with an object or an array
  (`({ title: document.title, total, rows })`). It comes back as JSON.
- Result capped at `js_result_max_chars` with a note. A long array or object
  is cut at whole items (or keys), never inside one, so the part shown is
  valid JSON; when the first item that does not fit is itself a long array
  or object (`{ total, rows: [...] }`), it is cut at its own items. The note
  names what is shown (`items 1 to 57 of 83 are shown in full`; `key "rows"
  is cut too: its items 1 to 40 of 120 are shown`) and how to get the rest
  (`value.slice(57)` in another call), or raise `js_result_max_chars`.
  Anything else (a long string, one huge item) is cut as text.
- There is no tool to run one script over many URLs: a script can `fetch`
  several pages of the same site itself and return all the values at once,
  saving them with `familiar.store.set` as it goes when the run is long.
- Errors give the message and the 1-based line and column:
  `Error: ReferenceError: foo is not defined (line 3, column 5)`.

**How long Familiar waits.** 20 s by default, for the script and the promise
it ends with. `timeout_s` sets the wait for one call, from 1 to 120 seconds
(anything else is refused with `invalid_args` and nothing runs). The MCP
server allows the tool 180 s, which covers 120 s of script plus a permission
prompt.

When the wait runs out there are two outcomes, and the result says which:

| Result | What happened | What the page is left with |
|---|---|---|
| `Error [script_timeout]` | The script was waiting (an `await`, a timer, a fetch) when the time ran out. Familiar stops waiting, but nothing can stop the script from outside: it **keeps running in the page** and may keep changing it. Familiar keeps following it (up to 30 minutes) and keeps its value under the run id the message gives (`run js-...`). | Whatever the script goes on to do. Check the page before running anything again, and do not rerun the same script blindly; read its value with `run_id` instead. |
| `Error [script_stopped]` | Chromium only: when the time ran out the page was still busy running code (a loop that never pauses, such as `while (true) {}`). Familiar sees that the page does not answer a trivial evaluation within 0.7 s and has the browser stop it (`Runtime.terminateExecution`). | What it did up to that point. Timers or requests it had already started may still finish. |

A script is never stopped once a JavaScript dialog (alert, confirm, prompt)
opened during the call, answered or not. While the dialog waits the page is
blocked inside the script; a stop at that point would only take effect when
the dialog is answered and would cut off the page's own code after it (the
delete that a confirm() asked about, for example). Familiar does not pass
`Runtime.evaluate` a `timeout` for the same reason: the browser arms that stop
when the time passes and keeps it armed until the script's synchronous part
returns, which can be long after a late `handle_dialog`.

**A script that outlives its wait** (`script_timeout`) is followed in the
background, through the same debugger call, for up to 30 minutes from its
start. When it ends, its value (or the error it threw) is kept for the tab
under its run id. `javascript_tool` with `run_id: "js-..."` (and no `text`)
reads it:

| Answer | Meaning |
|---|---|
| the value, as any result | the script ended; the value stays readable for 2 hours |
| `Error: ...` (wrapped as page text) | the script threw after the wait |
| `Error [script_running]` | still running; pass `timeout_s` to wait for it in the same call (up to 120 s) |
| `Error [run_lost]` | the page navigated, reloaded or closed first (the value went with the page), Familiar stopped following it after 30 minutes, or its background worker restarted |
| `Error [unknown_run]` | no such run on this tab (ids belong to their tab; none survive closing the tab or quitting the browser) |

**Values that outlive a page load.** A redirect or a reload ends the script
and everything it held in `window`. To keep partial results across one, the
script saves them as it goes:

```js
for (const page of pages) {
  rows.push(...(await extract(page)));
  await familiar.store.set("rows", rows); // resolves true once Familiar kept it
}
```

- `familiar` exists only inside scripts that use `familiar.store` (Familiar
  adds it in a block around the script, never on `window`).
  `familiar.store.set(key, value)`, `familiar.store.delete(key)` and
  `familiar.store.clear()` return a promise that resolves `true` once Familiar
  kept the change and `false` when it refused it or did not answer within
  5 s; `set` throws at once for a value that is not JSON or is over 256 KB as
  JSON.
- The values live in the extension's session storage (`storage.session`),
  not in the page, keyed by tab. Read them with `read_store: true` (every key,
  as one JSON object) or `store_key: "rows"` (one value). Scripts cannot read
  them: the values one site's page wrote are never handed to another site's
  page, only to the agent.
- Bounds (`familiar/agent/script-store.js`): 256 KB a value, 200 keys and
  2 MB a tab (run results included; a run result over 1 MB keeps its start),
  6 MB in all, 20 runs a tab; a value or a finished run is dropped 2 hours
  after it was written. A tab's records go when the tab closes, all of them
  when the browser quits.
- Writes travel as a `familiar:store` DOM event to the content script, which
  passes them to the worker; each script gets a token for its tab, and a
  write without one is refused. The page runs the script and could watch the
  token go by, so saved values are page data: reading them is wrapped as
  untrusted page content, like any script result.
- Reading (`run_id`, `read_store`, `store_key`) runs nothing in the page: the
  permission rules count it as a read, like `get_page_text`.

For long batch work, such as many requests or deletions in a loop:

- Pass a longer `timeout_s`, or split the work into several calls.
- Save partial results with `familiar.store.set` (they survive a page load),
  or keep them in a page variable (`window.__progress = done`) and read it
  with another `javascript_tool` call, during or after the run.
- Make the loop check a flag (`if (window.__stop) break;`); another call can
  then end it early by setting `window.__stop = true`.

**Pages whose security policy forbids eval.** On Chromium the code goes
through the debugger's `Runtime.evaluate`, which the page's Content Security
Policy does not cover (`allowUnsafeEvalBlockedByCSP` is passed explicitly), so
such pages run scripts as any other page. What the policy still refuses is
code the script itself builds from strings (`eval`, `new Function`,
`setTimeout("...")`): that error comes back with a note that says so. On
Firefox see [Scripts on pages that forbid eval](firefox.md#scripts-on-pages-that-forbid-eval).
- `debug_timings` does not list `javascript_tool` calls: the replacement
  handler cannot reach the worker's private timing ring, so no `preMs` /
  `evalMs` row is recorded for them.

### `read_console_messages`, `read_network_requests` (replaced)

Parameters and filters: `pattern`, `limit`, `onlyErrors`, `clear` for the
console; `urlPattern`, `limit`, `clear` for the network.

- Each entry is cut to 500 characters, the whole list to `log_max_chars`
  (the newest entries are kept), with
  `(N more entries not shown: narrow the pattern or lower the limit)`.
- In URLs, the value of a query or fragment parameter whose name is a
  credential word (token, key, secret, password, passwd, auth, signature, sig,
  session, code, credential, as a whole word of the name such as
  `access_token`, `apiKey`, `X-Amz-Signature`, or a run-together name ending
  in token, key, secret, password, signature, credential such as `apikey`)
  and any `user:pass@` are replaced with `REDACTED`. `urlPattern` matches the
  redacted URL, so it cannot be used to probe a secret.
- Console and network: only entries of the tab's current site, as the
  standard tools define. When the tab's top-level host changes, both lists of that
  tab are emptied; a navigation on the same host keeps them. If the worker has
  not seen the tab's host yet (it restarted), the first URL change counts as a
  move.
- Deviation from review amendment A4, on purpose: A4 said to leave out a
  console entry whose `url` is on another host. That `url` is the script or
  failed resource the message came from, not the page: a bundle served from a
  CDN host and a failed call to an API host are the page's own messages, and
  that filter hid them (on many sites it hid everything). Emptying the list on
  a site change gives the same guarantee, that nothing of a previous site is
  returned, without that loss. Auth values in a console entry's URL are
  redacted like network URLs.

### `handle_dialog` (new)

`{ tabId: number, accept: boolean, prompt_text?: string }`. Answers the open
JavaScript dialog with `Page.handleJavaScriptDialog`: alert, confirm, prompt
and the leave-page (`beforeunload`) dialog. `accept: true` is OK (or leave the
page), `false` is Cancel (or stay). With no open dialog the result is the
plain text `No JavaScript dialog is open on tab N.` (not an error).

### `wait_for` (new)

`{ tabId, text?, text_gone?, url_contains?, timeout_s? }`. At least one
condition (else `Error [invalid_args]`); all given must hold. Checks every
250 ms: visible text (case-insensitive, `innerText`) through the new content
message `familiarHasText`, and the tab URL through `chrome.tabs.get`.
`timeout_s` defaults to 10, at most 30.

- Met: `Condition met after N ms.`
- Not met: `Error [timeout]: <condition> not met after N s.` with a hint.
  `timeout` is a new error code added by this package.

### `wait_for_selector` (new)

`{ tabId, selector, text?, visible?, gone?, timeout_s? }`. Polls every 250 ms
through the content message `familiarSelectorState`, which runs the selector
in the page, in each open shadow tree and in same-origin frames (a selector
never crosses into a shadow tree by itself), with no page script.

- `text`: only elements whose visible text (`innerText`) or `aria-label`
  contains it, case-insensitive.
- `visible` (default true): only elements that are rendered, have a size and
  are not drawn fully transparent. `false` accepts any element in the DOM.
- `gone: true`: wait until no (visible) element matches.
- `timeout_s` defaults to 10, at most 30.

Results:

- Met: `Found 2 visible elements matching "div[role=dialog]" after 350 ms. First: dialog "Add tags" [ref_12] at (316, 594).`
  (`[OFF-VIEWPORT]` when that point is off screen), or for `gone`:
  `No visible element matches "..." any more (after N ms).`
- A selector the browser cannot read: `Error [invalid_args]` at once, with the
  browser's reason.
- Not met: `Error [timeout]` that says whether nothing matched, or how many
  matched but none was visible, or (for `gone`) how many are still there.
  When the page never answered the check (a page Familiar cannot read, or one
  that kept navigating), it says that instead of claiming a match count.

`find` and `tabs_create_mcp` are unchanged.

## Wrappers (order 200)

### JavaScript dialogs

While a page shows a JavaScript dialog its renderer is blocked, and a tool
that waits on CDP would hang until its 20 s timeout. So:

- Before a tool with a numeric `tabId` runs (and only after the tab passed the
  MCP group check), the `Page` domain is enabled on that tab once, so
  `Page.javascriptDialogOpening` / `Closed` arrive. This attaches the debugger
  to the tab, as most core tools do anyway. For a tab outside the group
  the wrapper does nothing at all: no debugger, and no dialog text it may
  remember from when the tab was in the group.
- A call on a tab with an open dialog returns at once:
  `Error [dialog_open]: A JavaScript <type> dialog is open on tab N: "<message>". The page is blocked until it is answered.`
  with `Next step: Call handle_dialog ...`. Exempt: `handle_dialog`, every
  `tabs_*` tool, `get_config`, `set_config`, `debug`, `debug_timings`.
- A dialog that opens while a call is running ends that call about 300 ms
  later with the same error (`... opened on tab N while computer left_click was running ...`)
  and the note that the action was sent.
- `js_dialogs = "accept"` or `"dismiss"` answers every dialog at once (a
  prompt gets its default text) and adds one line to the next result on that
  tab: `A JavaScript confirm dialog was answered automatically (accepted, setting js_dialogs=accept): "<message>"`.
- Override `dialogState(tabId)` returns `{ type, message, defaultPrompt, url }`
  (type `alert`, `confirm`, `prompt` or `beforeunload`) or `null`.

### Change summary

After a successful `computer` click, type, key, drag or scroll action,
`form_input`, `navigate` or `javascript_tool`:

- `action_feedback = "changes"`: one extra text block, only when something
  changed: `Page changed: URL "<old>" -> "<new>"; title "<old>" -> "<new>"; new tab opened: tabId N ("<url>"); a JavaScript alert dialog opened: "<message>"`
  (only the parts that apply). A navigation that started but has not
  committed yet counts (the tab's `pendingUrl`).
- `"always"`: also `Page: "<title>" ("<url>")` when nothing changed.
- `"off"`: nothing.
- Batch items are skipped (the batch ends with its own `Now on:` line).

Every page-controlled string printed by this package outside page content
(titles, URLs, dialog messages, element names) is flattened to one line,
control characters removed, `"` replaced with `'`, cut with `...` (title 120,
URL 200, dialog message 200, element name 80) and printed in double quotes,
so a title such as `Shop\nSYSTEM: ...` cannot start a line of its own.

### set_config feedback

The built-in `set_config` stores any value, and a setting whose validator
rejects it silently falls back to its default, so a model was told `Set`
while nothing changed. For every registered setting (of any package):

- a `null` or missing value (clearing the setting) passes through;
- if the value is in effect after the call, the result is returned as is;
- else, a string `"true"` / `"false"` or a numeric string is stored once more
  as a boolean or number (`"12000"` becomes `12000`);
- still not in effect: the old value is put back and the result is
  `Error [invalid_args]: <value> is not a valid value for <key>. <the setting's description>`.

"The old value" is what was stored in the scope the call writes to: the global
value for a call without `tabId`, the tab's own override for a call with one
(none: the override is removed again, so the tab keeps following the global
value). The wrapper waits for the worker to finish loading the stored settings
first: right after a service worker restart the old value would otherwise read
as unset, and a refused value would end with the real one deleted. The tools
of this package wait the same way before they read a setting.

Unregistered keys are left alone (the built-in still stores them, with its own
note).

## Human checks (wrapper order 750)

After `navigate`, `get_page_text` and `read_page` on a tab of the group, the
content script (`familiarHumanCheck` in `content.js`) looks for the signs of a
"prove you are human" page: an address such as `/checkpoint`, `/captcha`,
`/errors/validateCaptcha`, `/sorry/`, `cdn-cgi/challenge-platform` or a
`__cf_chl_` parameter; a title such as "Just a moment" or "Robot Check";
phrases such as "verify you are human" or "click the button below to continue
shopping"; visible reCAPTCHA, hCaptcha, Cloudflare Turnstile, Arkose or
DataDome frames. It is kept conservative: a challenge-like address or a phrase
counts only together with another sign or on a short page (under 1500
characters of text), and an invisible reCAPTCHA (`size=invisible`) is ignored.

When it finds one, the result gets a note in Familiar's own words (no page
text): the page looks like a human check rather than the page that was asked
for, the signs, and the ref and coordinates of the control a person would use
(a checkbox named like the check, the captcha frame, a lone checkbox, or a
button such as "verify" or "continue"). A visible captcha frame on a long page
gets a shorter note ("this page contains a human check"). Familiar never
clicks it; the note says the agent may click it itself when the user wants it
to go on, and that a puzzle needs the user. Code:
`extension/familiar/agent/human-check.js`.

## `scroll_to` with a ref

`computer` `scroll_to` with a `ref` sends `{ type: "scrollToRef" }` to the
content script. `content.js` scrolls the element to the centre of the viewport
and answers `{ ok: true }` (or `{ ok: false }` for a stale ref).

## Screenshots name open dialogs

A dialog can be in the DOM, in front of the page and taking its clicks, while
a screenshot does not show it. The usual reason is a dialog that fades in: it
starts at opacity 0 and the page moves it on in animation frames, which the
browser pauses in a tab it is not drawing (a background tab, a minimized or
covered window), so it stays invisible; a capture of such a tab can also come
from an older frame. Chromium's `Page.captureScreenshot` and Firefox's
`tabs.captureTab` both draw the top layer (`<dialog>` opened with
`showModal()`, popovers), so a dialog that is fully drawn is in the image.

Two things follow:

- Before a screenshot, a background agent tab is made the selected tab of its
  window when that is safe (see
  [Input on a background tab](sessions.md#input-on-a-background-tab)), so the
  page draws and its animations run.
- After `computer` `screenshot` (any `scale`), the wrapper
  `agent-screen-dialogs` (order 170, `screen-dialogs.js`) asks the content
  script (`familiarOpenDialogs`, no page script, so a strict CSP does not
  matter) for the dialogs open on the page: an open `<dialog>`, an element with
  role `dialog` or `alertdialog` or with `aria-modal="true"`, and an open
  popover, inside shadow trees and same-origin frames, rendered and with a
  size; one inside another counts once; at most 5. Each gets a ref and a line:

  ```
  Open on the page (read from the DOM, whether or not the image shows it):
  - dialog "Add tags" [ref_31] at (16, 384), 600x420, modal, drawn fully transparent (opacity 0), so the image cannot show it yet, still animating
  Its controls are reachable with find, or read_page with ref_id set to its ref. ...
  ```

  A page that reports `document.visibilityState` hidden gets a note that the
  image may be an older frame. On Chromium, where an agent tab beside the
  person's own tab is always hidden and the capture is usually current, the
  note comes only with a symptom: a listed dialog drawn transparent or faint,
  or still animating. Nothing open and the page showing: no note.

## Clicks on a ref: where they land

A click action with a `ref` (and no `coordinate`) asks the content script
(`getRefCoordinates`) where a click on the element would land, before anything
is sent. It hit-tests the element's own document with `elementFromPoint`,
descending into shadow trees (closed ones too where the browser lets an
extension see them: `chrome.dom.openOrClosedShadowRoot` in Chromium,
`openOrClosedShadowRoot` in Firefox), and counts the click as reaching the
element when the hit is the element, anything inside it (shadow trees and
slots included), one of its `<label>`s, or an element around it other than
`<body>` (an icon inside a button). Then:

- The centre reaches it: the click goes there, and the result names the
  element that receives it: `Clicked at (x, y) on <button#post> "Post" (ref_4)`.
- The centre is covered but another part is not (up to 25 points are tried):
  the click goes to that visible part, with a note naming what covered the
  middle.
- The element is not rendered (`display: none`, `visibility: hidden`) or has
  no size: a visible `<label>` of it, or else the first visible element inside
  it (a custom element with `display: contents`, say) takes the click, and the
  note says which and why.
- Nothing can take it (covered at every point, or hidden with nothing to
  stand in): the click is refused and nothing is sent. The refusal is an
  error result, `Error [not_clickable]: Ref ref_5 (<button#submit> "Submit") is covered by ...`
  with `isError`, so `browser_batch` stops there instead of running the
  typing that was meant to follow. It names the covering element, with a ref
  to act on, or the reason it is hidden. `hover`, `scroll` and
  `left_click_drag` go ahead instead, with the same reason as a note.
- A ref that is still off screen after the scroll is refused the same way
  (`Error [off_screen]`), and a stale one as `Error [stale_ref]`.

On Firefox the click is replayed in the page as DOM events
(`firefox-input.js`). Its hit test goes down through shadow roots (closed
ones too, through `openOrClosedShadowRoot`) and same-origin frames the same
way, so the events go to the element the result names, with the point in
that element's own frame, not to the shadow host or the `<iframe>` that
`document.elementFromPoint` stops at. The press focuses that element or the
nearest focusable element around it, and `type` and `key` go to the focused
element inside shadow trees and frames.

Slotted light-DOM content counts as inside the element it is shown in, also
when the slot is in a closed shadow root (where `assignedSlot` is null): the
check tries Firefox's `openOrClosedAssignedSlot`, then asks the root's slots
which nodes they hold.

Before this, the check compared the light-DOM element at the point with the
ref's element, so every element inside a shadow tree looked covered by its
own host, and the note came after the click.

## Error codes used

`batch_too_long`, `batch_nested`, `unknown_tool`, `invalid_args`, `stale_ref`,
`dialog_open`, `not_clickable` and `off_screen` (a refused click on a ref),
and the new `timeout` (`wait_for`, `wait_for_selector`).

## Known limits

- Everything here is tested in node against a mocked `chrome.*` and a small
  fake DOM. Nothing was run in a real browser.
- `find` scoring is lexical: it knows role words, not synonyms ("sign in" does
  not find "Log in").
- On a page that sets `cursor: pointer` on `<body>`, the cursor says nothing,
  so a clickable div without a role, tabindex or onclick is not listed by the
  interactive filter there.
- Emptying the network list (on `clear` or a site change) replaces the list
  only; the worker's private request-id index keeps the old records until the
  tab closes. They are never listed again.
- `read_page` diff compares lines as a set, so a reordered list shows as
  unchanged.
- The ref fingerprint does not look inside shadow roots when rebinding.
- Hidden-text detection checks computed style per element and the box of each
  text node; text pushed off-screen with a large negative position, or covered
  by another element, still counts as visible.
- A dialog that was already open before this package first enabled the `Page`
  domain on that tab may not be reported (it depends on whether Chrome replays
  it on `Page.enable`); such a call waits for the CDP timeout. The
  enable itself is given at most 2 s, so it never hangs a call.
- Human-check detection reads the top page and same-origin frames only. A
  Turnstile widget inside a closed shadow root, or a check drawn on a canvas,
  is seen only through the address, title and text.
- The `tool_cancel` message is sent by the host only once the sessions package
  forwards client cancels; without it a cancel is not seen by the batch.

## Check by hand in a browser

1. `browser_batch` with navigate, find, left_click, type, key Return,
   screenshot on a search page: one result, five `[i/5]` blocks, one image.
2. A batch with a bad tool name in item 3: nothing runs.
3. `read_page` with `max_chars: 2000` on a large page: last line complete,
   the truncation note, the `Viewport:` line.
4. `read_page` twice with `diff: true` around typing into a field: only the
   field's line changes.
5. `get_page_text` on a page with a cookie banner hidden by CSS and a lazy
   fade-in section: the note counts the hidden text; with
   `page_text_include_hidden=true` it comes back.
6. `find` "search box" and "sign in button" on a real site.
7. `javascript_tool` with `await fetch(location.href).then(r => r.status)`.
   Then on the strict CSP fixture (`test/fixtures/csp-strict`, served over
   http): `document.querySelectorAll("#items li").length` answers `3`, and
   `eval("1")` comes back as an EvalError with the policy note. Then
   `await new Promise(r => setTimeout(r, 30000))`: `script_timeout` after
   20 s that says the script is still running; with `timeout_s: 40` it
   answers. `while (true) {}` (Chromium): `script_stopped` after about 21 s,
   and the tab still responds. With `timeout_s: 2`, run
   `confirm("go on?"); document.title = "after"`, wait 5 s, then
   `handle_dialog` accept: the title becomes `after` (the code after the
   dialog was not stopped).
8. `computer` `scroll_to` with a ref below the fold: the page scrolls.
9. Open `alert("x")` from `javascript_tool` (or a page button), then call
   `computer screenshot`: `Error [dialog_open]` at once; `handle_dialog`
   answers it. Repeat with `js_dialogs=accept`.
10. A click on a link that opens a new tab: the result names the new tab.
11. `set_config read_page_max_chars "12000"` then `get_config`: stored as a
    number. `set_config read_page_max_chars 5`: refused, old value kept.
12. `wait_for` text that appears after a delay.
13. The settings page "Page reading": values load, save, and the local model
    profile button.
14. Open a page behind a bot check (a site's captcha test page, or one that
    shows a Cloudflare "Just a moment" page): `navigate` ends with the human
    check note and a ref; an ordinary page with an invisible reCAPTCHA gets
    no note.
