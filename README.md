# Familiar

![Familiar icon](extension/icons/icon48.png)

Familiar lets AI agents use your own web browser. It is browser automation for
MCP clients (Claude Code or any other) in Chrome, the other Chromium browsers and
Firefox, and it runs entirely on your machine. A Manifest V3
extension drives the browser through the Chrome DevTools Protocol, a small
native host links it to your machine, and a stdio MCP server hands the tools to
Claude Code or any other MCP client. There is no domain blocklist: what an
agent may do is up to your settings.

Thanks to [noemica-io/open-claude-in-chrome](https://github.com/noemica-io/open-claude-in-chrome)
for the original idea of an open, local take on browser control for MCP clients.

## What it does

- **Browser tools for any MCP client.** Tools (listed below) for tabs,
  navigation, mouse and keyboard, screenshots, page reading, forms, uploads,
  console and network logs, GIF capture, settings and diagnostics.
- **Any Chromium browser.** Chrome, Edge, Brave, Vivaldi, Opera, Arc, Chromium
  (and the Flatpak builds on Linux). Several browsers can be connected at once;
  each session picks one.
- **Never steals focus.** New tabs open in the background inside a tab group,
  in an unfocused window. Unselected tabs are told they have focus so pages
  still behave.
- **One bridge, many sessions.** The native host serves a per-user socket (a
  named pipe on Windows). Every MCP server process joins it, so any number of
  client sessions run side by side, each with its own tab group.
- **Settings with per-tab overrides.** `get_config` and `set_config` (or the
  settings pages) change defaults or one tab's behaviour.
- **No site blocklist, sensible checks by default.** The default safety
  profile, `standard`, asks nothing before acting on a site but refuses
  credential-like files, uploads over 10 MB, and `file:` and `javascript:`
  URLs, and flags instruction-like page text. Set `safety_profile` to `open`
  (nothing blocked, nothing asked) or `strict` (standard plus asking before
  acting on each new site) on the Permissions settings page or with
  `set_config`. An agent may always make things safer; outside `open`,
  loosening needs your approval. See
  [docs/guide/permissions.md](docs/guide/permissions.md#safety-profiles).
- **Permissions and safety.** Permission modes, per-site approvals, plan
  approval, untrusted-content markers around page text, injection flagging,
  an upload path policy. See [docs/guide/permissions.md](docs/guide/permissions.md).
- **Humanlike input (optional).** Curved cursor paths, natural click timing and
  typing rhythm, seeded so a run can be repeated (`humanize`, `humanize_speed`,
  `humanize_seed`).
- **Recorder.** Right-click the toolbar icon, "Start recording" (or a keyboard
  shortcut you set for "Start or stop a Familiar recording" at
  `chrome://extensions/shortcuts`; it has no default, because Ctrl/Cmd+Shift+R
  reloads the page in Chrome), to record yourself doing a task: page
  events, cursor, frames and spoken narration on one clock, transcribed against
  an endpoint you choose. The finished bundle is saved to disk and announced to
  the MCP client so an agent can learn the task from it.
- **Session audit (optional).** With `audit_mode` set to `audit`, every tool
  call and the page's DOM (via [rrweb](https://github.com/rrweb-io/rrweb)) are
  recorded so you can replay what an agent did on the recorder page (Options, then "Recorder and audits").
- **Code mode (optional).** `execute_code` runs one JavaScript program in a
  local workerd sandbox where every browser tool is an async function, so a
  long flow costs one round trip. See [host/codemode/README.md](host/codemode/README.md).
- **Chat side panel, shortcuts and workflows.** An in-browser chat against any
  OpenAI-compatible endpoint, saved prompts and step workflows with schedules.
  Open the panel with `Cmd+Shift+F` on macOS or `Ctrl+Shift+F` elsewhere.
  Chrome applies this suggested key only on a fresh install: an existing
  install keeps its current binding; change it at
  `chrome://extensions/shortcuts`.

## Install

You need Node.js 18 or newer and a Chromium browser (Chrome, Brave, Edge,
Arc, ...) or Firefox. Then:

```sh
git clone https://github.com/Heretikio/familiar.git ~/git/familiar
cd ~/git/familiar
./familiar setup
```

1. Setup lists what it will change in your home folder (browser manifests,
   `~/.claude.json`, `~/.pi`) and asks once; Enter applies.
2. For each browser profile without Familiar it opens the extensions page and
   puts the `extension/` folder's path on the clipboard: turn on Developer
   mode, click **Load unpacked**, press Cmd+Shift+G, paste, Open. Setup waits
   until the browser has it (Enter goes on without it), checks the whole
   chain, and the Get started page opens by itself with the rest (chat model,
   microphone, ...), one row each.
3. On a Mac it then offers Familiar for Mac, an optional companion app for
   any Mac app. When its checkout is not on this Mac and a `familiar-mac`
   repository answers next to this checkout's remote, the same question
   clones it into `~/git/familiar-mac` and runs its setup; otherwise setup
   says so in one line and goes on without it. Everything else works without
   it.

Setup prints only what changed and what is left for you, then one summary
line; run it again any time: it changes only what differs.

- `./familiar update` pulls this copy and brings everything up to date (see
  Updating below).
- `./familiar doctor` checks everything and changes nothing.
- `--yes` answers yes to every question (for scripts and agents; run without
  a terminal and without `--yes`, setup only lists the changes). `--dry-run`
  shows what would change. Rarely needed: `--profiles "Default,Profile 2"`
  limits setup to those profiles (and is remembered); `--no-open` opens no
  extensions page.

Node is recorded by a path that survives upgrades (for Homebrew,
`/opt/homebrew/bin/node` rather than the versioned `Cellar` folder); the native
host launcher also looks for node again if the recorded one disappears. When
Firefox is installed, setup writes its native host manifest too; the add-on
itself is loaded as described under Firefox below.

The extension id does not need to be copied anywhere: `extension/manifest.json`
carries a `key`, which fixes the id at `kelihhhoojpjjjjkbijimbpieakdkble`
in every Chromium browser and profile, whatever folder the extension is loaded
from. Moving or renaming the folder keeps the id and with it the settings.
To take your settings to another profile or Mac, use **Export settings** and
**Import settings** on the Get started page. Builds from before the key took
their id from the folder's path; see
[Moving to the fixed extension id](#moving-to-the-fixed-extension-id).

<details>
<summary>If setup fails: the manual steps</summary>

1. `cd host && npm ci --ignore-scripts && cd ..`
2. Load the extension: open `chrome://extensions` (or `brave://extensions`,
   `edge://extensions`, ...), turn on Developer mode, click **Load unpacked**
   and pick the `extension/` folder.
3. Register the native host for the id shown on its card (always
   `kelihhhoojpjjjjkbijimbpieakdkble`):
   `./install.sh kelihhhoojpjjjjkbijimbpieakdkble` (`--dry-run` lists every file it would
   write; `--with-codemode` also installs the code-mode sandbox;
   `FAMILIAR_HOME=<dir>` writes the manifests under `<dir>`; on Windows run
   it from Git Bash).
4. Quit the browser completely and start it again.
5. Add the MCP server to your client. Claude Code:
   `claude mcp add --scope user familiar -- node "$PWD/host/mcp-server.js"`.
   Any other stdio client: command `node`, arguments
   `["/absolute/path/to/familiar/host/mcp-server.js"]`, with a per-call
   timeout of at least 190 seconds if it has one. Environment variables
   (`FAMILIAR_SESSION`, `FAMILIAR_SESSION_NAME`, `FAMILIAR_TOOLS`,
   `FAMILIAR_HIDE_TOOLS`) are described in
   [docs/guide/setup.md](docs/guide/setup.md); the names used by builds from
   before the rename are still read (deprecated).
6. `node host/doctor.js` checks everything is connected.

</details>

### Firefox and LibreWolf

The same extension runs in Firefox 128+ and LibreWolf. `firefox/build.sh` writes
`dist/firefox/` and `dist/familiar.xpi`, deriving the Firefox manifest from
`extension/manifest.json` (`firefox/manifest.mjs`), so there is no second copy to
drift. Load `dist/firefox/manifest.json` from
`about:debugging#/runtime/this-firefox`, or install permanently by copying the XPI
to `<profile>/extensions/familiar@heretik.io.xpi` with
`xpinstall.signatures.required = false` and `extensions.autoDisableScopes = 0` in
the profile's `user.js`. The native host manifest goes to
`~/.mozilla/native-messaging-hosts/` (Linux) or
`~/Library/Application Support/Mozilla/NativeMessagingHosts/` (macOS) and lists the
id in `allowed_extensions` instead of `allowed_origins`. The add-on id is
`familiar@heretik.io` (it was `familiar@heretik.local` until 2026-12-08: a
profile still on that id keeps working for now, and `familiar doctor` gives the
step to move it, in [docs/guide/firefox.md](docs/guide/firefox.md#the-add-on-id)).

Dialogs are wrapped only in tabs an agent is driving; a CDP method with no Firefox
equivalent says `unsupported on Firefox` instead of returning an empty result, so
`read_console_messages` and `read_network_requests` report an error there rather
than "nothing". Firefox's extension CSP upgrades plain-`http` fetches, so a model
server on the LAN should be reached over HTTPS under a name, or through a loopback
forwarder. See [docs/guide/firefox.md](docs/guide/firefox.md).

### Code mode servers (optional)

```sh
./install.sh --with-codemode <extension-id>
claude mcp add familiar-codemode -- node "$PWD/host/codemode/server-codemode.js"
claude mcp add familiar-hybrid  -- node "$PWD/host/codemode/server-hybrid.js"
```

The codemode server lists `execute_code`, `screenshot` and `zoom`; the hybrid
server lists every browser tool plus `execute_code` and `recording_ack`. To
receive finished recordings as channel messages in Claude Code, start it with
`--dangerously-load-development-channels server:familiar-hybrid`.

After editing files under `host/`, `./refresh-mcp.sh` stops the servers and
sandboxes started from this checkout so your client restarts them from disk
(`--check` only reports).

## Tools

| Tool | What it does |
|---|---|
| `tabs_context_mcp` | List this session's tabs (its own tab group). |
| `tabs_create_mcp` | Open a new background tab in the group. |
| `tabs_close_mcp` | Close tabs of the group. |
| `navigate` | Go to a URL, or back and forward in history. Says when the page is a captcha or bot check. |
| `computer` | Mouse, keyboard, scrolling, screenshots, zoom, waits. |
| `find` | Find elements by a plain description. |
| `read_page` | The page as an outline of roles and names, each with a ref to act on. |
| `get_page_text` | The page's readable text. |
| `form_input` | Set a form field or rich text editor by ref, then read it back (applied: false when it did not stick). |
| `javascript_tool` | Run JavaScript in the page. |
| `read_console_messages` | The tab's console output. |
| `read_network_requests` | The tab's network requests. |
| `resize_window` | Resize the browser window. |
| `gif_creator` | Record and export a GIF of the session. |
| `upload_image` | Put a captured image into a file input or drop target. |
| `file_upload` | Upload local files to a file input (with a path policy). |
| `handle_dialog` | Answer an alert, confirm, prompt or leave-page dialog. |
| `wait_for` | Wait for text to appear or disappear, or for a URL. |
| `wait_for_selector` | Wait for an element matching a CSS selector to show up (or go away); answers with its ref. |
| `downloads_list` | Recent downloads with id, state and final path, to confirm a file was saved. |
| `browser_batch` | Sends a list of tool calls and answers them as one request, with a status per call (`continueOnError` runs the rest after a failure). |
| `update_plan` | Show the user a plan (domains and approach) to approve. |
| `shortcuts_list`, `shortcuts_execute`, `shortcuts_save`, `shortcuts_delete` | Saved prompts and step workflows (an agent may delete only what an agent saved). |
| `list_connected_browsers`, `select_browser`, `switch_browser` | Choose which connected browser this session uses. |
| `browser_status` | Short diagnostic report for this session. |
| `get_config`, `set_config` | Read and change settings, globally or per tab. |
| `set_tab_focus` | Show one tab to the user (select it, optionally raise its window). |
| `debug`, `debug_timings` | The extension's activity log and recent call timings. |
| `retranscribe_recording` | Run speech transcription again for a saved recording. |

With Familiar for Mac installed (macOS), `computer` also takes `input: "os"`
(a real click, scroll or keystroke for sites that ignore the browser's input,
checked like any other `computer` call; the result says the Focus line and
type's read back did not run, see `docs/guide/input.md`), and `browser_ui` reads the
browser window around a tab and presses controls of the native dialogs over it,
such as print and the file chooser. It works only while the window shows one
of the session's own tabs and no Familiar page is open in that window, and it
never presses the window's own toolbar, address bar or tab strip. A browser tool that fails
while a native dialog covers its tab returns `Error [native_dialog]` naming the
dialog's Mac window, and `browser_status` and `host/doctor.js` say whether
Familiar for Mac is installed, running and granted. Familiar for Mac reaches
the browser through the same bridge (`window_map`, `clients_list`).

The code-mode servers add `execute_code` (and the hybrid server
`recording_ack`).

## How it fits together

```
MCP client --stdio--> host/mcp-server.js --per-user socket--> host/native-host.js --native messaging--> extension
```

- `extension/`: the service worker (`background.js`), content script, the
  feature modules under `extension/familiar/`, recorder, audit, humanize, side panel
  and settings pages.
- `host/`: the MCP server, the native host, the shared tool runtime and tool
  schemas, host modules (`host/tools/`, `host/native/`), `doctor.js` and code
  mode.

More detail: [docs/guide/ARCHITECTURE.md](docs/guide/ARCHITECTURE.md).

## Documentation

| Document | Covers |
|---|---|
| [docs/guide/README.md](docs/guide/README.md) | Overview of the feature modules. |
| [docs/guide/setup.md](docs/guide/setup.md) | Registering the server in MCP clients, session names, `doctor.js`. |
| [docs/guide/ARCHITECTURE.md](docs/guide/ARCHITECTURE.md) | Registry, slots, host modules, contracts. |
| [docs/guide/agent.md](docs/guide/agent.md) | Batching, budgeted page reading, `find`, dialogs. |
| [docs/guide/permissions.md](docs/guide/permissions.md) | Permission modes and safety features. |
| [docs/guide/media.md](docs/guide/media.md) | Uploads, screenshots, GIFs. |
| [docs/guide/sessions.md](docs/guide/sessions.md) | Sessions, tab groups, several browsers. |
| [docs/guide/shortcuts.md](docs/guide/shortcuts.md) | Shortcuts, workflows, schedules. |
| [docs/guide/sidepanel.md](docs/guide/sidepanel.md) | The chat side panel. |
| [docs/guide/pi-system-prompt.md](docs/guide/pi-system-prompt.md) | A system prompt snippet for small local models. |
| [docs/guide/firefox.md](docs/guide/firefox.md) | Firefox and LibreWolf: the shim, the manifest, install, limits. |
| [extension/recorder/SCHEMA_v0.md](extension/recorder/SCHEMA_v0.md) | The recording bundle format. |
| [host/codemode/README.md](host/codemode/README.md) | Code mode. |
| [test/README.md](test/README.md) | Running the tests. |

## Updating

Run `./familiar update` in the Familiar folder. In order, it:

1. refuses, and changes nothing, when tracked files have local changes
   (commit them, or `git stash` them, then run it again; untracked files do
   not count);
2. runs `git pull --ff-only` from the branch's upstream, and stops when that
   is not a fast-forward (the checkout has commits of its own: rebase them
   with `git pull --rebase`, or move them to a branch);
3. runs `npm ci --ignore-scripts` in each folder whose `package-lock.json`
   changed in what was pulled (`host/`, and `host/codemode/worker/` when its
   packages are installed);
4. runs `node host/build-list.js` when `extension/` changed;
5. checks the setup against the new code; when it would change something,
   it runs `familiar setup` itself (which lists the changes and asks once;
   `--yes` applies them);
6. reloads Familiar in every connected browser profile, one line each;
7. on a Mac with Familiar for Mac installed, offers to run its update too
   (asked at a terminal; `--yes` runs it without asking).

`--dry-run` prints the steps and does none of them (the local changes check
still runs). The exit code is 0 when nothing is left to do.

The reload matters after any change to the files, also one made by hand: click
the reload arrow on the Familiar card in `chrome://extensions`, or run
`node host/doctor.js --reload`. Restarting the browser is not enough: Chrome
keeps running the extension code it loaded before, even across a restart,
until the extension is reloaded. `node host/doctor.js` says so when the browser
runs older code than the files, and so do the settings overview page and the
first tool result an agent gets.

## Coming from an earlier build

Builds from before the rename to Familiar used other names for the native
host, the config folder and the environment variables. To move over:

1. Run `./familiar setup`: it registers the native host under its new name,
   `io.heretik.familiar`, for every installed browser and writes the
   `familiar` MCP entry for Claude Code and pi. It leaves the manifests of the
   old name in place; nothing uses them any more, and
   `./install.sh <extension-id>` offers to remove them if you want them gone
   (`--dry-run` lists them first).
2. Load the extension again under its fixed id (see
   [Moving to the fixed extension id](#moving-to-the-fixed-extension-id)), so
   the browser runs the new code, which talks to the new host name.
3. Run `./familiar doctor` (or `./familiar setup` again) to check the whole
   chain.

The rest happens by itself: the config folder `~/.config/open-claude-in-chrome`
is copied to `~/.config/familiar` once, settings the extension stored are
copied to their new keys once, tab groups titled `MCP` by the old build are
still recognised, and the environment variable names of earlier builds still
work (deprecated).
Tool names are unchanged, so MCP client configurations keep working; only the
server name the client sees in `initialize` is now `familiar`.

## Moving to the fixed extension id

Builds before the manifest `key` took the extension id from the folder's path.
The id is now fixed (`kelihhhoojpjjjjkbijimbpieakdkble`), so each browser
profile that has the older build loads Familiar once more under the new id.
Chrome keeps an extension's settings under its id, so the old id's settings
move with the two buttons on the Get started page.

1. Run `./familiar update` (or `./familiar setup`). It allows both ids in the
   native host manifest, so the old install keeps working until it is
   replaced, and for each profile that still has the old id it says so and
   opens its extensions page.
2. On the old Familiar card, open the Get started page (Details, Extension
   options, then Get started in the bar at the top) and click
   **Export settings**. The file lands in
   your downloads; it contains your saved API keys, so keep it private.
3. On the extensions page click **Remove** on the old Familiar card, then
   **Load unpacked** and choose the same `extension/` folder (in the file
   dialog, Cmd+Shift+G and paste the path setup put on the clipboard).
4. The Get started page of the new card opens by itself: click
   **Import settings** and pick the file. Familiar restarts with your
   settings and the page opens again. Delete the file.

An import never turns dangerous bypass mode on (turn it on again yourself on
the Permissions page) and brings scheduled shortcuts in switched off. When the
file would change what Familiar may do (safety settings, site rules, the model
or transcription endpoint, the chat panel's extra instructions or step limit,
any new or changed shortcut), the page lists those changes and asks first: only
import a file you made or trust. Only Familiar's own settings are imported;
anything else in the file is left out, and the page says which keys.

The same two buttons move your settings to another browser profile or another
Mac. If the old card has no Export settings button (it still runs code it
loaded before the buttons existed), copy the settings from its service worker
console instead: on its card click **service worker**, run
`copy(JSON.stringify(await chrome.storage.local.get(null)))`, save the
clipboard to a file (`pbpaste > familiar-settings.json`), and import that file
in step 4.

Recordings, GIFs and the audit log (kept in the extension's IndexedDB) stay
with the old id. Firefox is not affected: its build has its own fixed id.

## Dangerous bypass mode

**Warning: this turns every safety feature off. An agent in bypass mode can
read and act on every tab in your browser, including your mail, bank and
other agents' tabs, and nothing asks you first. Use it only for an agent you
trust completely, in a browser profile with nothing in it you would not hand
over.**

Start one MCP server in bypass, the way you would pass a dangerous flag to a
CLI:

```sh
node host/mcp-server.js --dangerously-bypass
# or: FAMILIAR_DANGEROUSLY_BYPASS=1 node host/mcp-server.js
```

The flag on its own does nothing: any program on your computer can start an
MCP server with it, including an agent that has a shell. Allow it once on the
Permissions settings page, "Dangerous: bypass all gates": type the phrase the
page shows, then tick "Let a session started with `--dangerously-bypass`
bypass every gate". Until you do, a session started with the flag runs with
the normal safety settings, and its first tool result says so.

Only that session is affected. Other sessions in the same browser, even at
the same time, keep their normal rules. In bypass the session:

- may act on any tab in the browser, inside or outside its tab group,
  including other sessions' tabs;
- gets no permission prompts and no protected-setting prompts (it may change
  any setting except the bypass toggle);
- gets page text without untrusted-content markers or injection flags;
- runs with every limit at its maximum (batch actions and images, read_page,
  page text, JavaScript and log sizes, upload size), and with the upload and
  URL checks off.

Still refused in bypass: Familiar's own pages (settings, prompts), whatever
`protect_own_pages` says, so a session cannot switch bypass on for others,
and the pages Chrome itself keeps away from extensions (`chrome://`).

You can also turn bypass on for every session at once: Permissions settings
page, "Dangerous: bypass all gates" (red; type the phrase first). No tool can
turn either switch on: `set_config` refuses the key `dangerous_bypass`
outright, the worker checks the typed phrase, and the page refuses the change
when it is open in a tab an agent drives or a debugger is attached to. A
settings import never brings either switch with it.

A session id belongs to one MCP server at a time: the native host refuses a
second client that names the id of a session that is still connected (other
than one Familiar for Mac connection joining the agent it serves), and ids of
the browser's own sessions (`panel:`, `schedule:`, `shortcuts:`), so one
process cannot pick up another session's tabs, site grants or plan.

While bypass is on you can see it: the toolbar icon shows a red "!", a
bypass session's tab group is red and titled "BYPASS MCP: ...",
`browser_status` and `get_config` (`bypass`) say so, and the first tool result
of a bypass session carries a line saying bypass is on.

## Tests

```sh
cd host && npm ci --ignore-scripts && cd ..
node test/run-all.mjs          # every test file
node test/run-all.mjs --fast   # skip the slow bridge and sandbox tests
```

No test opens a real browser or touches the network.

## Development: reloading the extension from the command line

After changing files under `extension/` (or `host/native-host.js`, which the
browser starts), reload without opening `chrome://extensions`:

```sh
node host/doctor.js --reload          # readable
node host/doctor.js --reload --json   # for scripts
```

doctor joins the bridge socket like an MCP server and asks the extension in
every connected browser (each profile) to reload, the browser that owns the
bridge last (its native host restarts with it). It waits up to 45 s for each
to connect again and prints one line per browser: its name, the build before
and after. A browser still on code from before this command cannot be reached
this way: doctor says so, and it is reloaded once by hand on
chrome://extensions. The build id is a short hash over every file in
`extension/` (listed in `extension/build-files.json`). It is written into the
worker's own code (`extension/familiar/build-id.js`), so the id the browser
reports is the code it really runs: Chrome keeps running the worker it loaded
while an unpacked extension's files change on disk. doctor computes the id
from the checkout, so "matches this checkout" means the new code is running.
`get_config` (`build`) and `browser_status` (`build ...`) report it too;
`get_config` also gives `onDisk`, the id of the files on disk now, and
`stale: true` when they differ (the extension needs a reload). Exit code 0
only when the browser came back with the checkout's build.

After any change under `extension/`, run `node host/build-list.js` to update
the list and the stamp (`--check` only compares; a test fails while either is
out of date).

The reload request is an operator command with the same trust as the socket
(your user account). It is not an MCP tool: agents cannot call it through MCP,
`browser_batch`, shortcuts or the side panel. The first time, the extension in
the browser must already have this code, so reload it once by hand.

## Privacy

No telemetry. The side panel and recording transcription talk only to the
endpoints and keys you set up; the code-mode sandbox runs locally with no
network of its own and with wrangler's usage metrics turned off.

## Issues

Report bugs and ask questions in
[GitHub issues](https://github.com/Heretikio/familiar/issues). Please leave
API keys, private addresses and personal data out of logs you attach.

## License

Free for noncommercial use under PolyForm Noncommercial 1.0.0; commercial use
needs a license from Heretik ([heretik.io](https://heretik.io)).

Copyright 2026 Heretik. Familiar is licensed under the
[PolyForm Noncommercial License 1.0.0](LICENSE): free for personal use,
research, hobby projects and noncommercial organizations. Any commercial use
needs a separate license from Heretik. Third-party
components (rrweb and rrweb-player in `extension/vendor/`, and the npm
dependencies) keep their own licenses: see
[THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
