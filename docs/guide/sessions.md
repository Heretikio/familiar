# Sessions and browsers

What the `sessions` package adds: one tab group per session, a central check
that keeps every tool off your own tabs and off the extension's own pages, a
`navigate` that opens local and intranet addresses, several browsers on one
bridge (`list_connected_browsers`, `select_browser`, `switch_browser`), and
diagnostics (`browser_status`, `host/doctor.js`).

Code: `extension/familiar/sessions/`, `host/native-host.js`, `host/native/sessions.js`,
`host/tools/sessions.js`, `host/doctor.js`, `install.sh`,
`extension/settings/sessions.html`.

## Sessions and tab groups

A session is one MCP server process (one agent conversation), the side panel
of one window, or one scheduled shortcut run. Each MCP server sends a session
id when it joins the bridge: `FAMILIAR_SESSION` if set, otherwise a random id per
process, plus an optional label `FAMILIAR_SESSION_NAME` (see [setup.md](setup.md)).

**Default: one group per session** (`session_isolation: "per_session"`). With
a single shared `MCP` group, two agents running at once would drive the same
tabs. So:

- Each session gets its own group. Titles: `MCP` for the first unnamed session,
  `MCP: <name>` for a named one, `MCP 2`, `MCP 3` for further unnamed ones.
  Blue while idle, yellow while the agent is working (back to blue 3 s after its
  last call; `session_activity_indicator`).
- A session cannot act on a tab in another live session's group:
  `Error [tab_not_in_session]: Tab N belongs to another session ("name"). Use tabs_context_mcp to list your own tabs.`
- `tabs_context_mcp` lists only the calling session's tabs; `tabs_close_mcp`
  closes only those.
- A call without a session id (an old client) uses one shared session.
- `session_isolation: "shared"` puts every session into one shared group
  instead. The group check and the own-page guard below still apply.
- Switching the setting while agents run does not lock anyone out: in `shared`
  mode the shared session takes over the groups that were made per session,
  and back in `per_session` mode the shared session's group can be claimed
  once that session has made no call for the grace period plus 15 s.

A single agent sees no difference except the cleanup at the end.

### Finding your tabs again after a restart

Only those title shapes count. A tab group you named yourself, such as
`MCP notes` or `MCP servers`, is yours: no session claims it and no tool acts
on its tabs.

pi (and most clients) start a new MCP server process, so a new session id, on
every run. A group titled exactly `MCP`, `MCP <number>` or `MCP: <name>`
(each with or without ` (ended)`) that no LIVE session
owns is "unowned" (left by an older version, by an ended session, or after the
browser dropped the session records). A session is live from the moment its
client joins until its last client disconnects: the grace period below only
delays the tidying, not the hand-over, so a client that is restarted finds its
tabs at once and not 2 minutes later. (If the old session comes back before anyone
claimed its group, it carries on with it.) A session that has no group of its own
claims the most recently used unowned group before it creates a new one
(`tabs_context_mcp`, `tabs_create_mcp`, `navigate` without `tabId`), and a call
that names a tab in an unowned group claims that group. Claiming restores the
title and colour and expands the group. Isolation therefore holds between
sessions that run at the same time, and a restarted client finds its tabs.
Setting a fixed `FAMILIAR_SESSION` (for example `pi`) makes a restart resume the
very same session instead.

### After a reload of the extension

A reload (the files changed on disk, `familiar update`, the reload arrow in
the extensions page) empties `chrome.storage.session`, where the session
records live. So the extension also keeps a copy in `chrome.storage.local`
(`familiar_sessions_snapshot_v1`): for every live MCP session (and the shared
one), its groups and their tabs (id, address, window). It is written whenever
the records are saved and after each call.

A worker that starts with no session records at all, while that copy has some
(and is less than a day old), puts them back:

- A group the browser kept (same id, still one of our titles) goes back to its
  session, so the right session gets it again instead of whichever claims it
  first. Its tabs that left the group meanwhile are named in the note below.
- When the browser dropped the group, the session's tabs that still exist, are
  in no group, and show the same page in the same window are grouped again
  under the session's title. A tab that was closed, that is in another group
  now, or that shows another page is left alone.
- MCP sessions then wait for their client to join again, as after a restart
  of the native host; one that does not join ends as usual.

When a tab could not be put back, the next result of that session (whatever
the tool, a refusal such as `Tab N is not in the MCP group.` included) ends
with a note: `Note: Familiar was reloaded, and these 2 tabs of your group could
not be put back:` with one line per tab (id, address, reason), the tabs that
are back, and a pointer to `tabs_context_mcp`. When the group had to be
rebuilt and nothing was lost, the note only says the tabs were grouped again.

A browser start is not a reload: tab ids then belong to the last run, so
`runtime.onStartup` deletes the copy and nothing is restored. An ordinary
restart of the service worker keeps `storage.session` and never uses the copy.

### When a session ends

An MCP session ends when its server disconnects from the bridge and no other
process with the same session id is attached; a side panel or a shortcut run
ends when it says so (`session:gone`). The extension then waits
`session_cleanup_grace_s` seconds (a client that reconnects in time keeps
everything, unless a session without a group claimed the group meanwhile, see
above) and applies `session_tab_cleanup`:

| Value | What happens |
|---|---|
| `collapse` (default) | Its blank tabs (about:blank, a new-tab page) are closed; a group that held only those is gone. Otherwise the group is collapsed, coloured grey, and ` (ended)` is added to its title; its pages stay. |
| `keep` | Nothing. The group stays as it is (and can be claimed by the next session). |
| `close` | The group's tabs are closed. |

An ended group does not stay forever: `ended_group_ttl_min` (default 60, 0
turns it off) minutes after the session ended, its blank tabs and tabs on this
computer (localhost, 127.0.0.1) are closed and every other tab is taken out of
the group and kept open. The "Tidy" button on the Sessions page does the same
at once for groups left by sessions the extension no longer knows.

Whenever Familiar closes tabs that are in a group, it takes them out of the
group first. Chrome keeps a "saved group" (a chip on the bookmarks bar) for a
group whose tabs were closed while still grouped, and no extension can see or
remove those; a group whose tabs left it first is simply gone.

Two exceptions protect what you are doing:

- Tabs you handed over (the side panel's "use this tab", `adoptTab`) are never
  collapsed or closed. They are taken out of the group and stay where they are.
  The mark stays with the tab when another session claims the group.
- A group that holds the active tab of its window is not collapsed, because
  Chrome would switch that window to another tab. It is only greyed and marked
  ended. In the shared agent window (`session_window: "shared"`) the group
  whose tab is showing is greyed, not collapsed; use the "Tidy ended groups"
  button or `session_tab_cleanup: "close"` to clear it.

## Where agent tabs open

`session_window` decides where a new session's tab group opens:

- `"current"` (the default): in the browser window you last used, next to
  your own tabs, as the session's own labelled group. No window is opened.
- `"shared"`: in one agent window that every session shares, each session
  with its own labelled group. The window is reused while it exists (its id is
  kept in `chrome.storage.session`, so a worker restart finds it) and opened,
  unfocused, only when none is left. The blank tab a new window starts with is
  the first session's tab, not a leftover.

On the Sessions settings page: "Open agent tabs in my current window" or
"Open agent tabs in one shared agent window". The older boolean
`session_new_window` is still read when `session_window` was never set:
`false` means `"current"`, `true` means `"shared"`. Familiar never closes a
window or tab of yours to make room.

On Firefox, `session_window` is not used: every group opens in a window of
its own, because Firefox throttles a tab that is not the selected tab of its
window. See [Firefox and LibreWolf](firefox.md#agent-windows-why-each-group-gets-its-own).

## Input on a background tab

A tab that is not the selected tab of its window is hidden: the browser slows
its timers and pauses its animation frames, a capture of it may show an old
frame (a dialog that fades in can be missing), and a rich text editor in it
often ignores keys. So before a `computer` click, hover, scroll, drag, `type`,
`insert_text`, `key`, `scroll_to`, `screenshot` or `zoom`, the agent package
(`extension/familiar/agent/tab-front.js`, using `bringTabForward` in
`agent-window.js`) makes the tab the selected tab of its own window when that
hides none of your tabs:

- in a window Familiar opened for agents (the shared agent window on
  Chromium, a group window on Firefox);
- in a window whose selected tab is a tab of the same agent group (an agent
  switching between its own two tabs);
- in a window with no selected tab.

The window is never raised or focused. The result says
`(Tab N was in the background; Familiar made it the selected tab of its window first, without raising the window.)`.

When one of your own tabs is showing in that window, the agent tab is left in
the background. On Firefox the result says so, with the fix (`set_tab_focus`
for that tab; `focus_window: true` when typing into a rich editor): input
there is replayed in the page, and a hidden tab lags. On Chromium the result
says nothing: Familiar attaches with focus emulation, so clicks and keys
arrive and the page believes it has the focus, and in the default session
window (`current`, agent tabs opened beside yours) a note on every action
would only push the agent to switch the tab you are looking at. A screenshot
there still gets a note when the page is hidden and a dialog in it is drawn
transparent, faint or still animating (see
[Screenshots name open dialogs](agent.md#screenshots-name-open-dialogs)). A
minimized window gets a note on both. After `type`, `insert_text` and `key`, a
page whose window does not have the keyboard focus (`document.hasFocus()`
false, which Chromium's focus emulation never reports) gets a note that rich
text editors often ignore keys then, with the same fix.

`type` and `insert_text` check their own work (see [Input](input.md)): they
refuse when nothing that takes text has focus, and read the field back
afterwards. The two fit together this way:

- A refusal (`Error: nothing was entered: ...`) or a text that did not land
  (`Error: the text did not land ...`, `Error: only part of the text landed ...`)
  keeps the background-tab and keyboard-focus notes, since a hidden tab or a
  window without the focus is a likely cause and the note names the fix. It
  stays an error, so `browser_batch` treats it as one.
- A text the field verifiably holds (`Typed "..." into <x>`,
  `Inserted N characters into <x>`) drops the "if this action had no effect"
  advice and the keyboard-focus note: it had its effect. The note that the tab
  was selected first, and the minimized-window note, stay.
- An unverified result (`Sent the keys for ...; not verified`) keeps every note.

If the native host restarts (the browser recycles its service worker), nothing
is cleaned up. If a session stored from before does not reconnect within the
grace period plus 15 s after the host comes back, it is treated as ended. A
session that comes back (same id) after it ended gets its group back, unless
another session has claimed it meanwhile.

Session records live in `chrome.storage.session["familiar_sessions_v1"]`, so they
survive the service worker being evicted, and are checked against the live
groups when the worker starts.

## The central tab check and the extension's own pages

The sessions wrapper runs outside every other wrapper (order 900) and checks
every tool call that names a `tabId`, whichever package wrote the tool:

1. A tab in no managed group gets `Tab N is not in the MCP group.` and the tool
   never runs. Managed groups: those of live sessions and any `MCP...` group.
   Exempt: `get_config`, `set_config`, `debug`, `debug_timings`,
   `shortcuts_list` (they take a tab id as a filter), and `tabs_close_mcp`
   (it checks for itself).
2. With `protect_own_pages` on (default), a tab showing one of Familiar's own
   pages (`chrome-extension://<this extension>/...`) gets
   `Error [not_supported]: Familiar's own pages cannot be driven by tools (setting protect_own_pages).`
   On the settings or permission-prompt page a click could approve a prompt,
   and `javascript_tool` could read the stored API key and rewrite every
   setting. Turning `protect_own_pages` off from a tool opens a prompt in
   every profile, and even with it off the debugger is never attached to
   these pages, so `javascript_tool` and the other debugger tools are
   refused there in any mode.
3. In `per_session` mode, a tab of another live session gets
   `Error [tab_not_in_session]`.

## navigate

`navigate { url, tabId?, force? }`

- `tabId` may be left out for a URL navigation outside `browser_batch`: the
  session's group is claimed or created and its first tab is used; the result
  says which tab and lists the session's tabs with their ids. It is required
  for `back` / `forward` and inside `browser_batch`.
- URLs: a typed scheme is kept (`http`, `https`, `file`, `about`, `chrome`,
  `brave`, `edge`, `chrome-extension`, `view-source`, `data`, `blob`, `ftp`;
  other `scheme://` forms are passed to the browser unchanged). Without a scheme,
  `localhost`, IPv4 and `[IPv6]` literals, single-label hosts (`intranet`,
  `printer`) and hosts ending `.local`, `.lan`, `.internal`, `.test`,
  `.localhost`, `.home.arpa` get `http://` (with any port and path); everything
  else gets `https://`. A mangled prefix (`hps://`, `http:/`) is repaired to
  `https://`. A `javascript:` URL runs in the page when
  `navigate_javascript_urls` is on (the open profile's default) and is refused
  otherwise (use `javascript_tool`). Nothing is blocked by domain.
- `file:` URLs open while `navigate_file_urls` is on: the open profile's
  default, off in the standard and strict profiles. While on, an agent can
  read any local file the browser can open, around the upload rules.
- The extension's own pages are refused while `protect_own_pages` is on. The
  check compares the scheme and the extension id the way a browser reads them,
  so odd spellings (`chrome-extension:/<id>/`, backslashes, `user@<id>`, a
  percent-encoded id, a tab or newline in the middle, `view-source:`) are
  refused as well.
- Waits for the page to load (10 s cap, then "still loading").
- `force: true` first neutralises "Leave site?" prompts in the page
  (`onbeforeunload` cleared, a capturing `beforeunload` listener that stops
  propagation, and `preventDefault` / `returnValue` disarmed for that event).
  Without `force`, when the navigation is held by such a prompt (seen through
  the agent package's `dialogState`), the answer is `Error [dialog_open]` with
  the hint to check with the user and retry with `force: true`.
- No tool selects a tab or raises a window.

## Several browsers on one bridge

Every browser with the extension starts its own native host. The first one
serves the bridge (the per-user socket the MCP servers connect to) and logs
"[bridge] listening on <pipe> (native host)". A later one
used to retry forever; now it joins the owner as a **peer**:

- The peer connects to the socket and says `browser_peer`; the owner answers
  `peer_ack`. A peer that gets no answer within 2 s (an older host that does not
  take peers owns the socket) falls back to the old retry loop.
- The owner routes each client's tool calls to the browser that client chose
  (`select_browser`, `switch_browser`), else to the default browser (the last
  one chosen, kept in `<config dir>/state.json`), else to its own browser. A
  client that never chose stays in the browser its first call went to: a later
  `select_browser` from another client moves the default for new clients, not
  the sessions already working. A call is never refused because several
  browsers are connected (some clients refuse in that case; Familiar
  deliberately does not).
- A peer handles its own extension's file writes (screenshots, uploads,
  recordings, audits, every `host/native/` handler) itself, and relays only
  tool replies, `browser_hello`, `connect_accept` and recording events to the
  owner. A browser can only answer requests that were sent to it.
- If the owning browser quits, its host exits, the peers see the socket close,
  and one of them claims it. MCP servers reconnect on their own. Calls that
  were running in a browser that went away fail with an error saying the
  link closed after the request was delivered, so its outcome is unknown: the
  agent should check the page (screenshot or read it) and never resend it
  unchecked.
- The owner checks every 5 s that the socket file is still its own. If the
  file is gone (a temp cleaner) or another host has bound the path (two peers
  claiming in the same instant), it exits without touching the file; the
  browser starts a new host 250 ms later, which claims the path or joins as a
  peer. The reason is written to `host-exits.log` (`displaced: ...`). Not
  needed on Windows, where a pipe has no file.

Each browser has a device id (a random UUID made once, in
`chrome.storage.local["familiar_device_v1"]`) and a display name (default: the
browser's name; change it on the settings page). It announces both with
`browser_hello` whenever it connects.

### Tools

| Tool | Parameters | Answer |
|---|---|---|
| `list_connected_browsers` | none | A JSON line `{"browsers":[{"deviceId","name","browser","platform","isLocal":true,"onThisComputer":true,"inUse","extensionVersion","ownsBridge"}]}`, then one readable line per browser. Each `name` is unique: browsers that share one (two Chrome profiles both called "Chrome") are listed as "Chrome", "Chrome (profile 2)", ... by device id, with a pointer to the "Browser name" field on the Sessions settings page. With no bridge at all, `{"browsers":[]}` and how to check. |
| `select_browser` | `deviceId` (string) | Routes this session's calls to that browser and makes it the default for new sessions. Unknown id: `Error [browser_not_found]` with the known ids. |
| `switch_browser` | none | One browser: says so. Several: every browser opens a small popup window titled "Use this browser?", brought to the front and centred on the browser window last used, saying "This is: <name>" (`settings/sessions.html#connect=<requestId>`) and also shows a notification with the same button where notifications exist (the system can mute those, so the window is always opened); the first click in either, within 100 s, selects that browser, and the popups close and the notifications clear in every browser; otherwise the list and a pointer to `select_browser`. The MCP timeout for this tool is 110 s. |
| `browser_status` | none | Under 1500 characters: browser, display name, device id, extension version, native host connected, this session (id, name, group, tabs), other live sessions, session settings, installed and failed feature modules, permission summary (when the permissions package is installed), open JavaScript dialogs on this session's tabs. |

Tab ids belong to one browser: call `tabs_context_mcp` after switching.

## Cancelling a call

When an MCP client cancels a call (the SDK's abort signal), the MCP server
answers it with `Error: cancelled by the client` and sends
`{ type: "tool_cancel", id }` over the bridge; the native host forwards it to
the browser running the call with the namespaced request id (the agent package
stops a running `browser_batch` on it). The same message is sent when a call
runs into the MCP server's time limit (60 s, or the tool's own limit). When an
MCP server disconnects with calls still running, the host sends `tool_cancel`
for each of them first, then `client_gone`; a peer host does the same for its
own browser when the bridge owner goes away.

## Diagnostics

- `browser_status` (above), from the model's side.
- When no browser is connected, every tool answers: "Browser extension is not
  connected. ... Bridge: `<socket path>` (no native host is listening on it:
  the browser is closed, the extension is off, or install.sh was not run for
  this browser). For a full check run: node `<path>/host/doctor.js`".
- `node host/doctor.js` (`--json` for a machine): see [setup.md](setup.md).
  It never writes anything.

## Settings

All are changed with `set_config` or on the settings page
(`settings/sessions.html`). Security settings are read globally: a per-tab
override does not apply to them. Each value must have the natural type
(`true`, not `"true"`); a wrong type falls back to the default.

| Key | Default | Values | Meaning |
|---|---|---|---|
| `session_isolation` | `"per_session"` | `"per_session"`, `"shared"` | One group per session, or one group for everyone. |
| `session_tab_cleanup` | `"collapse"` | `"keep"`, `"collapse"`, `"close"` | What happens to an ended session's group. |
| `session_cleanup_grace_s` | `120` | 0 to 600 | Seconds to wait after a disconnect before cleaning up (2 minutes, so a client that restarts keeps its group). |
| `session_window` | `"current"` | `"current"` or `"shared"` | Where a new session's group opens: the window you last used, or one shared agent window (see "Where agent tabs open"). |
| `session_new_window` | unset | boolean | Older form of `session_window`, read only when that is not set: `false` is `"current"`, `true` is `"shared"`. |
| `ended_group_ttl_min` | `60` | 0 to 10080 | Minutes before an ended session's group is tidied by itself (0: never). |
| `session_activity_indicator` | `true` | boolean | Yellow group while the agent works. |
| `protect_own_pages` | `true` | boolean | Refuse every tool on the extension's own pages. |
| `navigate_file_urls` | profile: `true` in open, `false` in standard and strict | boolean | Allow `navigate` to open `file:` URLs. |
| `navigate_javascript_urls` | profile: `true` in open, `false` in standard and strict | boolean | Allow `navigate` to run a `javascript:` URL in the page. |

Host environment variables: `FAMILIAR_SESSION`, `FAMILIAR_SESSION_NAME`, `FAMILIAR_TOOLS`,
`FAMILIAR_HIDE_TOOLS` (see [setup.md](setup.md)); `FAMILIAR_PIPE` (socket path);
`FAMILIAR_CONFIG_DIR` (where the native host keeps `config.json`, `state.json`,
`host-exits.log`, recordings and temp files; default
`~/.config/familiar`); `FAMILIAR_SWITCH_WAIT_MS` (switch_browser's
wait, default 100000); `FAMILIAR_PIPE_CHECK_MS` (how often the owner checks its
socket file, default 5000).

## Settings page

`settings/sessions.html`: this browser's display name and device id, whether
the native host is connected, the session settings and the two guards, the
list of sessions (name, kind, live / ending / ended, tab count), and "Tidy
ended groups", which closes the tabs of every ended session's group except
tabs you handed over and a group you are looking at in a window you also use.

## Known limits

- Everything here is tested against a mocked `chrome.*` and fake extensions on
  a scratch socket, not in a real browser.
- The `collapse` cleanup only collapses a group that shares its window with
  other tabs; a group whose tab is showing is greyed instead (see above).
- A browser's group titles are its own: two browsers each have their own `MCP`
  groups and sessions.
- `MCP...` titles are how unowned groups are recognised. A group you name
  `MCP something` yourself counts as one.
- Opera and Arc manifest locations in `install.sh` are the commonly documented
  ones and have not been checked on this machine.
- Restoring after a reload matches a tab by id, address and window. A tab
  whose page changed by itself after the last call (a redirect) is not put
  back; it is named in the note instead.
- The peer protocol needs both hosts to speak it. An older native host that
  owns the socket keeps a newer one waiting in a retry loop (both still work
  one at a time).

## Check by hand in a browser

1. Start two MCP clients with different `FAMILIAR_SESSION_NAME`s; in each, call
   `tabs_context_mcp` with `createIfEmpty: true`. Two windows, groups
   `MCP: <name>`, each lists only its own tab.
2. From client B, `computer` `screenshot` on client A's tab id: expect
   `Error [tab_not_in_session]`.
3. Quit client A; after 2 minutes its blank tabs close and the group (if it
   still has pages) turns grey and is titled `... (ended)`.
   Start a new client without a session id: `tabs_context_mcp` finds that group
   again and it turns blue. Repeat, but start the new client right away (inside
   the 2 minutes): it finds the group at once, and the group never turns grey.
4. `navigate` with `url: "localhost:3000"` (any local server) and no `tabId`:
   it opens over `http://`. `file:///etc/hosts`: opens in the open profile;
   with `safety_profile: "standard"` it is refused until `navigate_file_urls`
   is set to `true`.
5. Open the extension's settings page in a tab of the MCP group (drag it in)
   and call `read_page` on it: expect the `protect_own_pages` error.
6. Install the extension in a second browser (run `install.sh` with both ids),
   start both: `list_connected_browsers` shows two. `switch_browser` opens a
   "Use this browser?" window (and a notification) in both; click one and check that `tabs_context_mcp` now lists
   that browser's tabs. Quit the first browser: the tools keep working in the
   second after the MCP server reconnects.
7. Run `node host/doctor.js` with the browser closed (dead pipe), then open.
8. Watch the group turn yellow while an agent works and blue 3 s after.
9. With an agent holding two tabs in its group, reload the extension (reload
   arrow in the extensions page). The next call from that agent works on the
   same tabs; the group keeps its title. Close one of the tabs by hand, then
   reload again: the agent's next result names that tab as closed. No blank
   tab appears. Also check what the browser itself does with the group on a
   reload (kept, or its tabs ungrouped): both are handled, and a rebuilt
   group is mentioned in the next result.
