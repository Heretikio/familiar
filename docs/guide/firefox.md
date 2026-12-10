# Firefox and LibreWolf

Familiar is a Chromium extension. This page documents the Firefox port: the same
code, a generated Firefox manifest, and a small compatibility layer, so the tools
and the chat side panel work in Firefox 128+ and LibreWolf. Nothing in the
Chromium build changes.

## Why a shim

The extension talks to the browser through `chrome.debugger` (the Chrome DevTools
Protocol) and through the side-panel API. Firefox has neither:

| Chromium | Firefox replacement |
|---|---|
| `chrome.debugger.attach` / `sendCommand` | `fireshim.js`: a CDP-shaped API over `scripting.executeScript`, `tabs`, `tabs.captureTab` and `runtime` |
| `Input.dispatchMouseEvent` / `dispatchKeyEvent` | `firefox-input.js`: DOM events at the same coordinates (`isTrusted` is false) |
| `Page.javascriptDialogOpening` and `Page.handleJavaScriptDialog` | a page-side wrapper, installed when the debugger attaches: see [Dialogs](#dialogs) |
| `chrome.sidePanel` | `sidebar_action`, with `chrome.sidePanel` mapped onto `browser.sidebarAction` |
| `chrome.offscreen`, `chrome.tabCapture` | not available; the recorder is untested |

`extension/background-entry.js` loads the shim and then the unchanged
`background.js` as a module. The only changes in `background.js` are the Firefox
name in `sniffBrowser()` (Firefox has no `navigator.userAgentData`, so it asks
`runtime.getBrowserInfo()`), a note on input results, and a clear error in the two
log tools.

## The manifest is generated, not copied

A second manifest drifts. `firefox/build.sh` runs `firefox/manifest.mjs`, which
takes `extension/manifest.json` and changes only what Firefox needs:

- `background`: `scripts: ["background-entry.js"]`, `type: "module"` (no service worker)
- `sidebar_action` instead of `side_panel`
- the panel shortcut moves to `Alt+Shift+O` (`Command+Shift+F` is full screen in Firefox)
- no `debugger`, `offscreen`, `sidePanel` or `windows` permission
- `optional_permissions: ["userScripts"]`, for pages that forbid eval (see
  [Scripts on pages that forbid eval](#scripts-on-pages-that-forbid-eval))
- `browser_specific_settings.gecko`: id `familiar@heretik.io`,
  `strict_min_version: 128.0` (see [The add-on id](#the-add-on-id))

Everything else stays exactly as the Chromium manifest has it, and a test
(`test/firefox/manifest.test.mjs`) fails if the generator starts rewriting
anything else.

## Install

```sh
./firefox/build.sh          # -> dist/firefox/ and dist/familiar.xpi
```

**Temporary:** `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…**
→ `dist/firefox/manifest.json`. Lasts until the browser quits.

**Opening it:** the chat panel is a Firefox sidebar, so a click on the toolbar
icon opens it (`setPanelBehavior({openPanelOnActionClick: true})` becomes
`sidebarAction.toggle`), as does **View → Sidebar → Familiar**, or the
`Alt+Shift+O` shortcut. Firefox's own `Command+Shift+F` is full screen, so the
Chromium shortcut is replaced in the generated manifest; it can be rebound in
`about:addons` → gear → **Manage Extension Shortcuts**.

**Permanent:** copy `dist/familiar.xpi` into the profile as
`extensions/familiar@heretik.io.xpi` and add to the profile's `user.js`:

```js
user_pref("xpinstall.signatures.required", false);
user_pref("extensions.autoDisableScopes", 0);
```

An add-on installed from the profile's `extensions/` folder keeps loading at start
without being signed; `extensions.autoDisableScopes = 0` stops Firefox from
disabling it as an "unknown" add-on. Do not edit `prefs.js` directly: Firefox
rewrites it on exit.

**Native messaging host:** `./familiar setup` writes it whenever Firefox is
installed, keeping any other add-on ids already listed. It does not wait for a
profile to list Familiar as installed: a temporary add-on loaded from
`about:debugging` is often missing from that list. To leave Firefox out, run
`./familiar setup --no-firefox` once: it takes Familiar's ids out of the
manifest (or removes the file when no other id is left) and remembers the
choice; `./familiar setup --firefox` brings it back. By hand, write
`~/Library/Application Support/Mozilla/NativeMessagingHosts/io.heretik.familiar.json`
(macOS; `~/.mozilla/native-messaging-hosts/` on Linux):

```json
{
  "name": "io.heretik.familiar",
  "description": "Familiar bridge",
  "path": "/absolute/path/to/familiar/host/native-host-wrapper.sh",
  "type": "stdio",
  "allowed_extensions": ["familiar@heretik.io", "familiar@heretik.local"]
}
```

Firefox checks `allowed_extensions` (ids); Chromium checks `allowed_origins`
(ids prefixed with `chrome-extension://`).

## The add-on id

Firefox lets any add-on that declares an id listed in `allowed_extensions`
start the native host. The id is not tied to a key, as a Chromium id is, so
it should be one that points at its maker: `familiar@heretik.io` is under a
domain Heretik holds. Until 2026-12-08 the build used
`familiar@heretik.local`; nobody owns `.local`, so anyone could have
registered an add-on with that id on addons.mozilla.org, which gives an id to
the first add-on registered with it.

For a transition, setup still lists the old id in `allowed_extensions`, so a
profile that has not loaded the new build keeps working. The old id goes
after the next release, or by 2027-03-01, whichever comes first
(`OLD_GECKO_ID` in `host/install-facts.js`).

Firefox keeps an add-on's settings under its id, so they do not move to the
new one by themselves. `familiar doctor` and `familiar setup` name a profile
still on the old id, with this step:

1. On Familiar's Get started page, click **Export settings** (it saves every
   setting, keys included, to a file).
2. Remove the old add-on: **Remove** on its card in
   `about:debugging#/runtime/this-firefox` (a temporary add-on), or in
   `about:addons` (a permanent one; also delete
   `extensions/familiar@heretik.local.xpi` from the profile folder).
3. Run `./firefox/build.sh` and load `dist/firefox/manifest.json` again
   (**Load Temporary Add-on**), or copy `dist/familiar.xpi` to
   `extensions/familiar@heretik.io.xpi` for the permanent install.
4. The settings start empty: click **Import settings** on the Get started
   page and pick the file from step 1, or enter them again.

## Dialogs

Firefox gives an extension no way to see a page's `alert` / `confirm` / `prompt`,
and an open dialog freezes the tab's content scripts, which would hang every tool
call until a person clicked OK. So:

- When the debugger attaches to a tab (that is, a tab an agent is driving), the
  page's dialog functions are wrapped in that tab's own world. A person's tabs are
  never touched, and detaching puts the originals back, so nothing is left behind
  in a page Familiar only visited.
- Firefox cannot block the page while the extension decides, so the wrapper
  reports the dialog and answers the way a dismissed dialog does: `alert`
  nothing, `confirm` `false`, `prompt` its default text (or `null`). It never
  answers "yes" on its own.
- The report goes to Familiar as the ordinary `Page.javascriptDialogOpening`
  event, so the usual path applies: `Error [dialog_open]` on the next tool call
  with the dialog's text, `handle_dialog` to answer it, or `js_dialogs` to answer
  automatically. Answering closes the dialog state with
  `Page.javascriptDialogClosed`.
- What the page sees is the dismissal above; `handle_dialog` records the answer
  that Familiar's own callers expect, and the tool result says what the dialog
  said.
- `print()` is a no-op in those tabs for the same reason: it would block the tab
  with a dialog nobody can answer.

## Agent windows: why each group gets its own

Firefox throttles a tab that is not the selected tab of its window: its timers
and animation frames run about once a second, so a canvas game or an animated
page an agent drives in a background tab runs at a fraction of its speed (a
long game run took about twice as long). Chromium has no such problem, because
an attached debugger keeps a background tab running (focus emulation), and
Firefox has no debugger API to ask for that. `tabs.warmup` only keeps a tab
running for about 2.7 seconds at a time, so it is not used.

So on Firefox every agent tab group opens in a **browser window of its own**,
whatever `session_window` says (it applies to Chromium only):

- The window opens on a blank page, which is the group's first tab, with
  `Familiar: ` in front of its title. Firefox opens every new window active
  (it accepts `focused: false` but ignores it), so the window you were using
  is focused again straight away. If you were in another program, Firefox is
  not brought forward. Windows Familiar opened are remembered in
  `storage.session`, so a restarted background page still knows them.
- Further tabs of that group (`tabs_create_mcp`) open in the same window, as
  its selected tab.
- Before every action on a tab (the debugger attaching, clicks, keys,
  screenshots, scripts, navigation through the debugger) that tab is made the
  selected tab of its window (`tabs.update` with `active: true`). This happens
  only in a window Familiar opened for a group: a tab in any other window is
  never selected, so nothing you are looking at switches.
- If the window was minimized, it is restored before the action (Firefox
  throttles a minimized window too) and focus goes back to the window you were
  using. Minimizing an agent window therefore does not stick while an agent
  works in it.
- Closing the group's last tab closes its window, and nothing else. Familiar
  never closes or moves a tab it did not open, and if that window was the
  browser's last one it keeps a plain new tab, as on Chromium.

Not covered:

- A group from an older build, or one claimed from before this change, stays
  in the window it is in, and so does a tab you hand over from the side panel.
  Before input or a capture such a tab is selected only when the window's
  selected tab belongs to the same group (see
  [Input on a background tab](sessions.md#input-on-a-background-tab)); when one
  of your tabs is showing it is left alone, runs slowly, and the result says
  so.
- Two tabs of one group in the same window: only the one being driven is
  selected, so a page left running in the other tab is throttled meanwhile.
- A window covered entirely by other windows, or on another desktop (macOS
  Space), may be reported as hidden by the system, and Firefox may throttle it
  like a minimized one. Keep part of the agent window visible, or put it on a
  second display, if a page must run at full speed. This has not been measured
  yet.
- `navigate` loads a URL with `tabs.update`, not the debugger. It selects the
  tab only when it is the first thing to attach the debugger to it; otherwise
  the page loads unselected until the next action. (A new tab is already the
  selected one, so this matters only when going back to an earlier tab.)

## Scripts on pages that forbid eval

`Runtime.evaluate` (behind `javascript_tool` and a few page checks) has no
Firefox equivalent, and `scripting.executeScript` in Manifest V3 takes a
function, not code as text. So the shim has two ways to run code in the page:

| Route | When | Pages whose CSP forbids eval |
|---|---|---|
| eval | the default | refused. A probe (`eval("0")`) finds that out before any of the code runs, and `javascript_tool` answers `Error [csp_blocks_eval]` ("Nothing ran"), with the way to allow user scripts. |
| user script | the optional `userScripts` permission is granted | works. `userScripts.execute` runs the code in the page's world as a script of its own, which Firefox compiles itself (from a `data:` URL), so the page's policy does not apply to it. |

A content script's isolated world is no way out: in Manifest V3 Firefox holds
content scripts to the extension's own CSP, which forbids eval too
(`ExtensionContent.sys.mjs`: "In MV3, the base CSP is enforced for content
scripts"), and `wrappedJSObject.eval` is the page's eval, under the page's
policy.

**Allowing it.** Firefox grants `userScripts` only as an optional permission,
and only from a click. Familiar settings > Page reading > **Scripts on strict
pages** has the button (the card shows on Firefox only), or use about:addons >
Familiar > Permissions. The background page picks the permission up at once,
no reload. Taking it back returns to the eval route.

The route needs `userScripts.execute`, which Firefox added in 153 (the rest of
the Manifest V3 `userScripts` API came in 136). On Firefox 136 to 152, ESR 140
among them, the permission can be granted and changes nothing: the card then
says "Allowed, but this Firefox has no userScripts.execute", and
`csp_blocks_eval` says the permission is already there and only a newer
Firefox helps, so the model does not send the user back to grant it again.
The minimum version stays 128, since everything else works there.

On the user script route:

- The code is placed in a `try` block on the script's first line: the last
  expression is still the value, line numbers stay true, and `let` / `const`
  names do not collide between calls.
- A thrown error comes back with its name and, when it was thrown in the code
  itself, its line and column. (Firefox keeps only the message of an error
  thrown straight out of a script, so the block catches it and returns it
  under a key the page cannot guess.)
- A promise as the value is awaited by Firefox.
- `eval` or `new Function` inside the code is still the page's own and is
  refused on such a page.
- A value Firefox cannot copy out of the page (a DOM element, a function, a
  window) gives an error that says the script did run and should not be run
  again just for its value, on both routes. Firefox copies the value only
  after the code has run, so without this the error would read as "could not
  run the script". The eval route checks the value with the page's
  `structuredClone` first, which also names its kind (`[object Function]`).
- Top-level `await` does not work on either route (the code is a classic
  script); wrap it in an async function and end with that function's promise.
- Familiar's own fixed page checks (viewport size, page geometry, the
  click check, scrolling to a point) also go through `Runtime.evaluate`, so on
  a page that forbids eval they get no answer on the eval route either; on the
  user script route they work.

## What works, what doesn't

Works: tabs, tab groups, sessions, `navigate` (including back and forward, one
step at a time through `tabs.goBack` / `tabs.goForward`), `read_page`, `find`,
`get_page_text`, `wait_for`, `wait_for_selector`, `form_input`, `computer` (screenshot, all clicks,
type, insert_text, key, scroll, scroll_to, drag, zoom, resize_window), `javascript_tool`,
`browser_batch`, dialogs, and choosing files through the page's own picker.

A CDP method with no Firefox equivalent throws
`unsupported on Firefox: <method>` instead of returning `{}`, so a tool never
reports success for something that did not happen:

- `read_console_messages` and `read_network_requests` return an
  `unsupported_on_firefox` error that says so, rather than an empty list that
  reads as "the page had no errors".
- `upload_image` at a coordinate (`DOM.getNodeForLocation` / `DOM.resolveNode`)
  throws; dropping an image on the page still works.
- `Runtime.awaitPromise`, `Runtime.callFunctionOn`, and the debugger's history
  list beyond one step back or forward.
- `file_upload` from a path on disk has no equivalent of `DOM.setFileInputFiles`;
  the page's own picker still works.
- Touch input is approximated with pointer and mouse events, and the
  `chrome.offscreen` recorder is untested.
- Tool results for replayed input (clicks, keys, typing, `form_input`) say so on
  Firefox, because such events are untrusted.
- Replayed events move no focus by themselves, so a replayed press focuses
  what a real one would (inside shadow roots, an editor's root with the caret
  at the point); see [input.md](input.md#firefox-what-a-press-focuses).

## The side-panel model

Firefox's extension CSP is `script-src 'self'; upgrade-insecure-requests;`, so a
`fetch()` from an extension page to a plain-`http` address on the LAN is rewritten
to `https://` and hangs (it surfaces as `llm_timeout`, not a network error).
Loopback is exempt.

So point the panel at one of these:

- a model server that speaks HTTPS under a name, such as
  `https://llm.example.lan/v1` (a reverse proxy with a certificate in front of
  the LAN server is enough);
- a model that runs on this machine, on loopback, such as
  `http://127.0.0.1:8080/v1`.

A plain `http://10.0.0.x:8080/v1` address on the LAN does not work from the
Firefox panel. The profile pref
`extensions.webextensions.default-content-security-policy.v3` can drop
`upgrade-insecure-requests`, but LibreWolf 161 does not honour it for the
background page, so do not rely on it.

## Tests

The shim is plain browser code and the manifest generator is plain Node, so both
are tested without a browser:

```sh
node test/run-all.mjs
```

`test/firefox/csp.test.mjs` runs both evaluation routes against the strict
CSP fixture (`test/fixtures/csp-strict`), in a Node context that refuses code
built from strings the way such a page does.

`node host/build-list.js` must be re-run after touching `extension/`, since the
build id covers the Firefox files too.
