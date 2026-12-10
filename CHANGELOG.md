# Changelog

Changes to Familiar, by Heretik. License: PolyForm Noncommercial 1.0.0 (Copyright 2026 Heretik), see `LICENSE`.

## Unreleased (2026-12-08)

### Safety review before publishing

- **Standard is the default profile.** A fresh install refuses credential
  files, hard links and uploads over 10 MB, and `file:` and `javascript:`
  URLs. `open` is still there, as a choice on the Permissions page. An
  install that never chose a profile moves from open to standard.
- **Bypass needs the person.** `--dangerously-bypass` (or
  `FAMILIAR_DANGEROUSLY_BYPASS`) only counts once the person allows such
  sessions on the Permissions page; until then the session runs with the
  normal settings and is told so. Both bypass switches need a typed phrase,
  checked by the worker, and a settings import never sets either.
- **Session ids belong to one client.** The native host refuses a client
  that names the session of a connected client (one Familiar for Mac
  connection may still join the agent it serves) or one of the browser's
  own (`panel:`, `schedule:`, `shortcuts:`, `client-N`).
- **browser_ui stays in the session's window.** It works only while the
  window shows one of the session's tabs and no Familiar page is open in
  that window, and presses or sets only controls of a native dialog, sheet
  or popup it read, never the toolbar, address bar or tab strip.
- **Code mode sidecar.** It runs the Worker through wrangler's `startWorker`
  with the DevTools inspector off, answers only requests with its own random
  token (no browser `Origin`), calls tools only on its own callback port, and
  keeps its state in a `mkdtemp` folder.
- **debug, get_config and downloads_list are per session.** A session sees
  only its own calls, its own tabs' events, the per-tab settings of its own
  tabs and the downloads its own actions started. The debug filter is plain
  text (`|` for alternatives), so no pattern can stall the worker.
- **More secret stores are refused for upload.** Chromium's `Cookies`,
  `Local State` and `Web Data`, extension storage, browser profile folders,
  `.claude`, `.claude.json`, `.config/gh`, `.azure`, `.terraform.d`,
  `.password-store` and shell history; and anything inside Familiar's own
  folder, whatever the settings.
- **Settings import shows more.** Every new or changed shortcut (prompt-only
  ones too, saying when one replaces yours), the chat panel's extra
  instructions and an unlimited step count are listed before anything is
  written, and only Familiar's own settings keys are imported.
- **Launcher paths are single-quoted.** Setup and `install.sh` write the node
  and script paths so that no folder name can run as a command.
- **Familiar for Mac is offered only when its repository answers.** Setup
  checks the guessed `familiar-mac` repository with `git ls-remote` (no
  password or passphrase prompt, 20 s limit) before it asks or clones; when
  it does not answer (not published there, or no access) setup says so in one
  line and goes on. The README now names `standard` as the default profile.

### Ready to publish

- **Neutral examples.** Examples, tests and tool descriptions use
  documentation addresses and names (`10.0.0.50`, `my-server.lan`,
  `speech.example.com`). The Get started page probes only the common
  default ports of local model and speech servers.
- **Public links.** The README, the npm package files and the extension
  manifest point at https://github.com/Heretikio/familiar and
  https://heretik.io; the README says where to report issues.

### A simpler setup

- **Two options.** `familiar setup` and `familiar update` take `--yes`
  (answer yes to every question, the Familiar for Mac ones included) and
  `--dry-run`. `--with-mac`, `--no-wait` and `--check` still work but are no
  longer listed; `--profiles` and `--no-open` are listed as rarely needed.
- **Shorter output.** Setup prints what changed, what needs you and one
  summary line; `ok` and `skip` lines are counted (`familiar doctor` shows
  every check). At the real home folder the change list is shown once, as a
  plain list, before the one question.
- **No second run.** At a terminal, setup waits until each profile it opened
  has Familiar loaded (Enter goes on without it), then checks the whole chain,
  so it ends green. A script or an agent still gets the step at once. A rerun
  with nothing to write now also opens the extensions pages it should.
- **Familiar for Mac is cloned when missing.** When its checkout is not on
  this Mac, setup asks once whether to clone it (from the same host as this
  checkout, `familiar` becoming `familiar-mac`) into `~/git/familiar-mac` and
  set it up; `--yes` does so without asking; without a terminal it prints the
  one command. Its setup runs with `--yes` (the person already said yes).
  The two products mark the setup or update they start (`FAMILIAR_CHAINED`),
  so neither offers the other back.
- **update runs setup.** When the pulled code changes the setup, update runs
  `familiar setup` itself instead of listing the problems and asking you to.
- **Export settings and Import settings** on the Get started page move every
  setting (keys included; the page warns) to a file and back: to another
  profile, another Mac, or the fixed extension id. An import keeps this
  browser's own device id and restarts Familiar, which opens the page again.

### Firefox: a new add-on id, and the manifest is written again

- **The add-on id is `familiar@heretik.io`.** It was
  `familiar@heretik.local`; nobody owns `.local`, so anyone could have
  registered an add-on with that id on addons.mozilla.org, and Firefox lets
  any add-on with a listed id start the native host. Setup lists both ids in
  Firefox's `allowed_extensions` for a transition, so a profile on the old id
  keeps working; the old id goes after the next release, or by 2027-03-01.
- **Moving a profile.** `familiar doctor` and `familiar setup` name a
  Firefox profile still on the old id, with the one step: Export settings on
  the Get started page, remove the old add-on, run `./firefox/build.sh` and
  load `dist/firefox/manifest.json` again, then Import settings (Firefox
  keeps an add-on's settings under its id, so they start empty). See
  [docs/guide/firefox.md](docs/guide/firefox.md#the-add-on-id).
- **Fixed: setup removed a Firefox manifest in use.** Setup wrote Firefox's
  native host manifest only when a profile listed Familiar as installed, and
  took it back otherwise; a temporary add-on loaded from `about:debugging` is
  often missing from that list, so setup removed the manifest it was using.
  Setup now writes it whenever Firefox is installed. `familiar setup
  --no-firefox` (remembered) leaves Firefox out on purpose; `--firefox` brings
  it back. Doctor reports a missing Firefox manifest unless Firefox was left
  out that way.

### The raven icon (Perch)

- **The raven icon (Perch).** The Familiar raven, concept Perch: a raven
  perched on a bar, on a parchment tile, at 16, 32, 48 and 128 px. The 16 and
  32 px icons use a simplified version of the same bird (bigger head and beak,
  thicker legs and perch) so it stays clear in the toolbar. The toolbar button
  now names its icon (`action.default_icon`), so Chrome and Firefox show the
  raven there too.

### Working with Familiar for Mac

- **Real OS input.** With Familiar for Mac installed, `computer` takes
  `input: "os"`: a real macOS click, hover, scroll or keystroke for the tab its
  window shows, for sites that ignore the browser's own input. It passes the
  same session and permission checks as any `computer` call first.
- **`browser_ui`.** Reads and presses the browser's own interface around a
  tab (permission bubbles, extension popups, print and file chooser dialogs)
  through Familiar for Mac.
- **`Error [native_dialog]`.** A browser tool that fails while a native
  dialog covers its tab says so and names the dialog's Mac window. Only
  checked when Familiar for Mac is already running.
- **Bridge pieces for Familiar for Mac.** `window_map` (each window's bounds,
  the tab it shows, Familiar's tabs and whose they are) and `clients_list`
  (who is attached, with each MCP server's parent pid), so the app can match
  a browser window it sees to Familiar's tabs and share one session id.
- `browser_status` and `host/doctor.js` say whether Familiar for Mac is
  installed, running and granted.

### Pages, refs and background tabs

Feedback from a long unattended run.

- **A click on a ref says where it lands, before it is sent.** The content
  script hit-tests the element (inside shadow trees, closed ones too where the
  browser allows) and the result names the element that receives the click.
  A covered centre moves the click to a visible part of the element; a hidden
  checkbox is clicked through its label; an element with no box of its own
  through the visible element inside it. When nothing can take the click,
  it is refused with the reason and the covering element's ref, and nothing
  is sent. Elements inside a shadow tree are no longer reported as covered by
  their own host. See docs/guide/agent.md (Clicks on a ref).
- **Input on a background tab.** Before a click, key, typing, scroll,
  screenshot or zoom, a background agent tab is made the selected tab of its
  own window when that hides none of the person's tabs (an agent window, or a
  window already showing a tab of the same group); the window is never
  raised. When the person's tab is showing, the tab is left alone; on
  Firefox the result says so and names the fix (`set_tab_focus`). After `type` and `key`,
  a page whose window lacks the keyboard focus gets a note. The
  `set_tab_focus` description no longer claims automation never needs it.
  See docs/guide/sessions.md (Input on a background tab).
- **Screenshots name open dialogs.** A dialog that is in the DOM but not in
  the image (still fading in, or in a tab the browser was not drawing) misled
  agents into clicking at nothing. After a screenshot, the result now lists
  each open dialog, popover or `aria-modal` element with its ref, position,
  size, whether it is modal, and when it is drawn transparent or still
  animating; a hidden page gets a note that the image may be an older frame.
  Combined with the background tab change above, the tab is showing before
  it is captured. See docs/guide/agent.md (Screenshots name open dialogs).
- **`wait_for_selector`.** Waits until an element matching a CSS selector is
  on the page and visible (optionally holding some text), or with `gone: true`
  until none is left, and answers with the first match's ref and click point.
  It looks inside open shadow trees and same-origin frames. A read action in
  the permission rules, like `wait_for`. `find` and `tabs_create_mcp` are
  unchanged. See docs/guide/agent.md (`wait_for_selector`).
- **A refused click is an error.** A click on a ref that nothing can take,
  one still off screen, or a stale ref now comes back as `Error [not_clickable]`,
  `Error [off_screen]` or `Error [stale_ref]` with `isError`, so
  `browser_batch` stops there instead of typing into whatever has the focus.
- **Firefox clicks reach the element they name.** The page-side input went
  to `document.elementFromPoint`, which stops at a shadow host or an
  `<iframe>`; events sent there never enter the shadow tree or the frame, and
  the host took no focus. It now goes down through shadow roots (closed ones
  too) and same-origin frames, with the point in the element's own frame,
  focuses the element or the focusable element around it, and sends keys and
  text to the focused element inside them.
- **Slotted text in a closed shadow root** is no longer reported as covering
  the button it is shown in (its `assignedSlot` is null there).
- **No background-tab advice on Chromium.** In the default session window an
  agent tab sits behind the person's tab, and every action got a note telling
  the agent to call `set_tab_focus`, which switches the person's tab. Focus
  emulation keeps input to that tab working, so on Chromium the note is gone;
  a screenshot of a hidden page gets one only when a dialog in it is drawn
  transparent, faint or still animating. Firefox keeps the note.
- **`wait_for_selector` says when the page never answered** instead of
  "No element matches" (or a match count for `gone`) that was never observed.

### What an agent run asked for

From an agent's notes after a long order-research run.

- **Human checks are named.** After `navigate`, `get_page_text` and
  `read_page`, a page that looks like a captcha or bot check (a challenge
  address such as `/checkpoint` or `cdn-cgi/challenge-platform`, a title such
  as "Just a moment", phrases on a short page, visible reCAPTCHA, hCaptcha or
  Turnstile frames) gets a note saying so, with the ref and coordinates of the
  checkbox, frame or button. Kept conservative (one sign alone on a long page
  is not enough); Familiar never clicks it.
- **Downloads are reported.** `computer`, `javascript_tool`, `navigate`,
  `form_input` and `handle_dialog` say which downloads they started: id,
  state, final path; a renamed file (`name (1).csv`), an interrupted one with
  its reason, one the browser holds as dangerous. A download the browser
  reports a moment late lands in the next action's result. `downloads_list`
  now gives ids, reasons and final paths, and keeps downloads the browser has
  erased. Downloads held behind the "download multiple files" permission
  cannot be seen; the notes point at that prompt.
- **`browser_batch` reports every action.** The result always ends with a
  status per action (ok, error with its message, skipped). New
  `continueOnError: true` runs the rest after a failure; the default still
  stops at the first one.
- **A reload of the extension keeps the tab groups.** The session records
  are also kept in `storage.local`; after a reload each session gets its
  group back, or its tabs grouped again when the browser dropped the group,
  and its next result names any tab that could not be put back instead of a
  silent new blank tab.

### javascript_tool: a scope per run, results that outlive the wait and the page

From the order-research feedback (items 1 to 3).

- **Each run has its own scope.** The code runs inside a block, so its
  top-level `const`, `let` and `class` end with the call and the next call
  may declare the same names (no more `Identifier 'x' has already been
  declared`). The final expression's value and top-level `await` are kept.
  The description says how to keep something on purpose: `window.x`.
- **A result that outlives the wait is kept.** When `timeout_s` runs out and
  the script is still running, `script_timeout` now gives a run id; Familiar
  keeps following the script (up to 30 minutes) and keeps its value, or its
  error, for the tab. `javascript_tool` `run_id` reads it ("still running,
  check again" until then; `timeout_s` waits for it). A run whose page
  navigated away first is reported as lost, with the reason.
- **`familiar.store` keeps values across page loads.** A script saves partial
  results with `await familiar.store.set(key, value)`; they live in the
  extension's session storage for the tab, not in the page, so a redirect or
  a reload does not wipe them, and `read_store` / `store_key` read them back.
  Scripts cannot read them, so one site's data never reaches another site's
  page. Bounded (256 KB a value, 200 keys and 2 MB a tab, 6 MB in all, 2 hours)
  and cleared when the tab closes. Reading counts as a read in the permission
  rules. See docs/guide/agent.md.

### javascript_tool: several values from one run, cut at whole items

From the order-research feedback (item 11). One run could already return an
object; a long one was cut at a character count, often inside an item. Now a
long array or object is cut at whole items or keys (and a long list inside it,
such as `{ total, rows: [...] }`, at its own items), the part shown is valid
JSON, and the note says which items are shown and how to get the rest
(`value.slice(57)`). The description and agent.md say how to return several
values. No fetch_many tool: a script can fetch several pages of a site itself.

### javascript_tool: a value shown once, readably

From the order-research feedback (item 12): long data came back as JSON in
JSON (a string from `JSON.stringify` quoted and escaped again) inside the
untrusted-content wrapper. A value now comes back once: a string as it is, a
string holding JSON as that JSON, an array or object laid out one item per
line when long. A first line in Familiar's own words says what it is
(`Script result: an array of 83 items, as JSON:`) and stays outside the
wrapper; the value stays inside it, since a script's value can come from the
page. The wrapper leaves alone only blocks a tool made with
`familiar.ownText()`, tracked by object, so page text that copies such a line
is still wrapped.

### Where these changes meet

- **Background tabs and checked text.** `type` and `insert_text` refuse when
  nothing that takes text has focus, and say when the text did not land.
  Those errors now keep the background-tab note and the keyboard-focus note
  (a hidden tab or a window without the focus is a likely cause, and the
  note names the fix), where before any error dropped them. A text the field
  verifiably holds no longer gets "if this action had no effect, call
  set_tab_focus". `insert_text` brings the tab forward like `type`.
- **Refused clicks and `continueOnError`.** A refused ref click stops a
  batch; with `continueOnError` the batch goes on, and the `type`,
  `insert_text` and `key` that followed on that tab would have gone to
  whatever had the focus. They are now skipped with the reason, until the
  next click or `navigate` on that tab, and the status list marks the
  refusal itself `refused, nothing sent`.
- **Firefox presses.** The replayed press reaches the element inside shadow
  roots and same-origin frames, and focus then moves as in a real browser:
  only after a mousedown the page did not prevent, to the nearest focusable
  element (the root of an editor, with the caret at the point), and away from
  the field that had it when nothing there can take focus.
- **Real OS input and the checks of browser input.** `computer` with
  `input: "os"` goes around the page, so the Focus line after a click and the
  focus check and read back of `type` do not run for it. Its result now says
  so (`no Focus line`, `did not check what had focus before typing, nor read
  the field back`) instead of leaving the agent to read the missing lines as
  good news, and a paste or copy shortcut gets the clipboard note, since a
  real paste really inserts the shared clipboard. The permission check is the
  one the `computer` call it stands for gets (a click prompt names the point,
  a type prompt how much it types).
- **Real OS input on a background tab.** A tab behind the group's own tabs is
  made the selected tab first, by the same rule as the browser's own input
  (never over a tab of the person's, the window never raised), and the result
  says so; behind the person's tab it is still refused with `set_tab_focus`
  as the next step.
- **Notes Familiar for Mac would have swallowed.** The note after a reload
  about tabs that could not be put back is no longer taken by `window_map`,
  whose JSON only programs read (Familiar for Mac, the native dialog check), and the notes after the facts that
  `os_input_target` answers reach the agent with the result of `computer`
  `input: "os"` and `browser_ui`.

### form_input reads the field back

`form_input` used to report success from the value it wrote, so a rich text
editor that kept nothing (a large site's post body, for one) looked filled when it
was empty. Now:

- After setting, the field is read back at once and again about 120 ms later.
  The result says `applied: true` only when the field holds the value, its
  line breaks included (blank lines between paragraphs may differ); when
  it does not, the result is an error with `applied: false`, what the field
  holds (cut to 300 characters, lengths only for password fields) and what to
  try next.
- Rich text editors (contenteditable, as Lexical, ProseMirror, Draft.js,
  Quill and Slate render) are filled the way typing does it: the editor root
  is focused and its content selected, the text goes in with one
  `Input.insertText` (replayed in the page on Firefox), and when that changes
  nothing the page tries `execCommand("insertText")` and then a `beforeinput`
  event. A ref on a paragraph inside an editor, or on a wrapper around one,
  reaches the editor root; hidden inputs inside a wrapper are skipped.
- An element that is neither a form control nor editable is refused instead
  of getting an unused `value` property and a success.

See [docs/guide/input.md](docs/guide/input.md).

### Clicks say what got focus; type checks where its text goes

- `left_click`, `double_click` and `triple_click` end their result with the
  element that has focus afterwards (through shadow roots and readable
  frames) and whether it takes text.
- `type` refuses, sending nothing, when nothing has focus or the focused
  element takes no text, and says to click the field first (or to use `key`
  for pages that listen for keystrokes). A select, listbox, grid, tree or
  menu still gets the keys, for type-ahead. Afterwards the field is checked
  (length, selection, and whether it holds the text, as counts): the result
  names the field when the text is there, is an error with `applied: false`
  when nothing or only part of it landed, and says `not verified` when focus
  could not be read.
- Focus is followed into closed shadow roots where the browser lets an
  extension read them (`chrome.dom.openOrClosedShadowRoot`,
  `openOrClosedShadowRoot` on Firefox); a custom element that cannot be
  looked into counts as unknown, so type is not refused there.
- Firefox: a replayed press now focuses what a real one would, after
  `mousedown` and only when the page did not prevent it: the element inside
  an open shadow root, an editor's root (with the caret at the point) for a
  click inside a contenteditable area, and nothing (the field loses focus)
  for a click on something that cannot take focus. Keys and text go to the
  focused element inside a shadow root instead of its host.

### insert_text, and a clipboard warning on paste shortcuts

- New `computer` action `insert_text`: puts the whole `text` into the focused
  element at the caret in one step (`Input.insertText` in Chromium, replayed
  in the page on Firefox), with no key events and without the system
  clipboard. It has the same focus checks and read back as `type`; the result
  opens with "Inserted" only when the field holds the text. Permissions
  treat it as typing, and GIF captions and the secret-field rule cover it.
- `key` results for a paste shortcut (cmd+v, ctrl+v, shift+Insert) say that
  the text comes from the system clipboard, which Familiar does not set and
  other apps share, and point at `insert_text`; copy and cut shortcuts say
  they overwrite it. On Firefox the note adds that the replayed shortcut does
  not paste or copy at all.
### javascript_tool on pages that forbid eval

Found in a long unattended run: on a site whose Content Security Policy
forbids eval, every `javascript_tool` call on Firefox failed with
`EvalError: call to eval() blocked by CSP`, so fetch and JSON work had to go
through a tab on another site.

- **Firefox** runs the code as a user script (`userScripts.execute` in the
  page's world) when the optional `userScripts` permission is granted. Firefox
  compiles such code itself, so the page's policy does not apply. The Firefox
  manifest now lists `userScripts` under `optional_permissions`; Familiar
  settings > Page reading > Scripts on strict pages has the button that asks
  for it (Firefox allows the request only from a click), or use about:addons.
- Without the permission, a probe finds out before any of the code runs and
  the tool answers `Error [csp_blocks_eval]` ("Nothing ran") with the way to
  allow it, instead of a page error a model would retry.
- **Chromium** was not affected in the first place: the code goes through the
  debugger's `Runtime.evaluate`, which page CSP does not cover.
  `allowUnsafeEvalBlockedByCSP: true` is now passed explicitly. Still needs a
  check by hand on a real strict site, since the run reported the error in
  both browsers.
- When a page's policy refuses `eval` or `new Function` inside the script
  itself, the error comes back with a note that says so.
- A test fixture, `test/fixtures/csp-strict`, is a page with a strict policy;
  `test/firefox/csp.test.mjs` runs both Firefox routes against it.

### Firefox: a granted permission without userScripts.execute, and await

- `userScripts.execute` came in Firefox 153; on 136 to 152 the user scripts
  permission can be granted and changes nothing. The settings card no longer
  says "Allowed: scripts run on pages that forbid eval" there: it says this
  Firefox is too old (from the API object, or the version before the
  permission is granted). `csp_blocks_eval` tells the two cases apart, and
  when the permission is already granted it says not to ask the user again.
- The `javascript_tool` description no longer promises top-level `await`
  everywhere: it works in Chrome, and on Firefox (both routes run a classic
  script) the description says to wrap it in an async function.
- `timeout_s` and the description now say which scripts are stopped when the
  wait runs out (a busy page, on Chrome) and which keep running.

### Firefox: a value that cannot be sent back no longer reads as "could not run"

On the eval route (the default, without the user scripts permission) a script
that ended with a DOM element, a function or a window came back as
`script_not_run: Familiar could not run the script ... then try again`, after
the code had already run. A script that deleted or posted something would be
run a second time.

- The eval route checks the value with `structuredClone` in the page before
  Firefox copies it back, and answers that the script ran, what kind of value
  it ended with, and not to run it again just for its value. Firefox's own
  refusal is caught as well, as on the user script route.

### javascript_tool: timeout_s, and a timeout that says the script is still running

The same run had a loop of deletions hit the 20 s limit: the tool answered
`script_timeout`, but the loop went on in the page and deleted 51 comments.

- `timeout_s` (1 to 120, default 20) sets how long one call waits. The MCP
  server's limit for the tool is now 180 s, to fit 120 s plus a permission
  prompt. Out of range is refused with `invalid_args` and nothing runs.
- `Error [script_timeout]` now says plainly that the script was **not**
  stopped and may still be changing the page, that its result will not be
  reported, and to check the page before running anything again. The next
  step suggests `timeout_s`, smaller batches, a progress variable for partial
  results and a stop flag a loop can check.
- Chromium: when the time runs out and the page is still busy running code
  (`while (true) {}`), Familiar has the browser stop it
  (`Runtime.terminateExecution`) and reports `Error [script_stopped]`,
  instead of leaving the tab frozen after it gave up. Whether the page is busy
  comes from a trivial evaluation that it does not answer within 0.7 s.
- A script is never stopped once a JavaScript dialog opened during the call.
  `Runtime.evaluate`'s own `timeout` is not used: the browser keeps that stop
  armed while a confirm() waits, so a `handle_dialog` answer given after the
  deadline would have cut off the page's own code after the dialog (the
  delete it asked about) with nothing reporting it.
- The worker's `cdp()` takes an optional per-call limit (`opts.limitMs`, at
  most 130 s); every other command keeps the 20 s bound.

## Unreleased (2026-12-05)

### A fixed extension id

`extension/manifest.json` now carries a `key`, so Chromium gives Familiar the
same id, `kelihhhoojpjjjjkbijimbpieakdkble`, in every browser, profile and
folder. Moving the folder no longer changes the id or loses the settings.
The Firefox build leaves the key out (it has its own gecko id).

- Setup and doctor take the id from the manifest key. Setup allows both the
  fixed id and the folder id from before in the native host manifest, so an
  install that has not moved yet keeps working; doctor reports a manifest
  that does not list the fixed id.
- A profile that still has Familiar under the folder id is named by setup
  and doctor, with the step: remove the old card and load the folder again,
  once. Its settings stay with the old id; the README (Moving to the fixed
  extension id) shows how to copy them over with two lines in the extension's
  console, or enter them again on the Get started page.

### familiar update: a full update

`./familiar update` used to only reload the extension. It now updates the
checkout and everything that depends on it, like Familiar for Mac's
`familiar-mac update`:

- It refuses, and changes nothing, when tracked files have local changes, and
  says how to set them aside.
- It runs `git pull --ff-only` from the branch's upstream and stops when that
  is not a fast-forward (a branch without upstream is refused too).
- It runs `npm ci --ignore-scripts` in each folder whose `package-lock.json`
  changed in what was pulled: `host/`, and the code mode worker when its
  packages are installed.
- It runs `node host/build-list.js` when `extension/` changed.
- It reruns the setup checks of the code just pulled, in a new process, and
  prints only problems. They are also available on their own as
  `./familiar setup --check`, a quiet dry run.
- It reloads Familiar in every connected browser profile, as before.
- On a Mac with Familiar for Mac installed, it offers to run its update too:
  it asks at a terminal; `--with-mac` or `--yes` runs it without asking.
- `--dry-run` prints the steps and does none of them; an unknown option prints
  the usage and does nothing.

### Setup and doctor: the problems of a second Mac

Found installing Familiar on a second Mac:

- **No more 3-minute wait.** For a browser profile without Familiar, setup
  opens its extensions page, puts the folder path on the clipboard, prints the
  step and goes on. Chrome records the extension within seconds, so
  `familiar doctor` (it now lists which profiles have this folder's extension)
  or a second `familiar setup` sees it at once. `--no-open` opens no page;
  `--no-wait` still works and means the same.
- **Node survives upgrades.** Setup recorded the node that ran it, which for
  Homebrew is a versioned `Cellar/node/<version>` folder that the next
  `brew upgrade` deletes. It now records the Homebrew link (`/opt/homebrew/bin/node`,
  or `opt/<formula>` for a versioned formula), else the first node on PATH
  outside a versioned folder (nvm, volta, fnm, asdf, mise and n count as
  versioned), and the `node` line says which. The launcher also looks for
  node again when the recorded one is gone, and a Claude Code entry with
  another node is registered again.
- **Speech to text with a key.** The Get started row probed the saved server
  without the saved speech key, so a gateway that wants one always showed it
  as not answering. The check now sends the key the recorder sends (only to
  the saved or typed address, with redirects refused); a typed address is
  tried without and then with it, and saved with `requireKey` when it needed it.
- **A red Agent connection, explained.** That row counts agents connected
  right now. `familiar doctor` now lists every MCP client entry named
  `familiar` (Claude Code user scope and projects, pi), says when its command
  or server file is gone, when it runs another copy of Familiar or a node in a
  versioned folder, and starts the MCP server (against a scratch socket) to
  check that it lists its tools. The row's text says all this too.
- **Firefox in setup.** When Firefox is installed, setup writes its native
  host manifest (`allowed_extensions`, keeping ids already listed) and says
  whether a profile has the add-on; doctor checks both.
- **Familiar for Mac.** On a Mac, setup finds the companion app's checkout
  (`FAMILIAR_MAC_DIR`, the checkout its setup recorded, or `~/git/familiar-mac`)
  and offers to run its setup, which shows its own plan first; `--with-mac`
  runs it without asking. Not found, it says where to clone it from.
- The README says that moving the folder changes the extension id, and with
  it the place the browser keeps Familiar's settings.

### Several browsers: a session no longer moves when another one picks a browser

A client that never called `select_browser` followed the default browser, and
every `select_browser` from any client moves that default. So when one session
picked Firefox or Chrome, every other session that had not chosen moved with
it, mid-task, and its next call landed in a browser where its tab ids mean
nothing ("Tab 26 is not in the MCP group."). A long game run in Firefox ended
up finishing in Chrome this way. Now a client stays in the browser its first
call went to; a new client still starts in the default.

### Firefox: each agent group gets a window of its own, so it runs at full speed

Firefox throttles a tab that is not the selected tab of its window (timers
and animation frames about once a second), which roughly halved the speed of
a long game run. Now, on Firefox only:

- Every new agent tab group opens in a browser window of its own, whatever
  `session_window` says. Firefox opens a new window active, so the window you
  were using gets focus back at once.
- Further tabs of the group open in that window, as its selected tab, and the
  tab being driven is made the selected tab of its window before every action.
  A tab in any other window (yours, a handed-over tab, an older group) is
  never selected.
- A minimized agent window is restored before the next action, since Firefox
  throttles minimized windows too, and focus goes back to your window.
- Closing the group's last tab closes its window and nothing else.

Chromium is unchanged. What is and is not covered (a window hidden behind
others, older groups) is in `docs/guide/firefox.md`.

### Firefox: clicks, Enter and triple clicks behave like a real mouse and keyboard

- A click is sent once. The check that a click arrived counts trusted events
  only, and every Firefox event is untrusted, so each click was sent a second
  time with a false note about a browser dialog.
- Enter submits the form (or adds a new line in a text area). It arrives with
  the text "\r", which was taken as text to type, so nothing happened.
- A triple click selects the field or block, so typing afterwards replaces the
  text instead of adding to it.
- `firefox/build.sh` gives the Firefox build its own build id. It copied the
  Chromium id while changing `manifest.json`, so the Version row and the agent
  notes always said the files had changed. `node host/build-list.js <dir>` writes
  the id for another copy of the extension.

### Chat side panel: the step limit is a slider

Settings > Chat model > Tool calls per message is a range slider from 0 to 1000
instead of a number box, and it saves when the drag ends. 0 means no limit: the
turn runs until the model answers or the person stops it. `maxSteps` is now
clamped to 0..1000; an unset value still means 30.

Renamed to Familiar ("Familiar by Heretik"). The native messaging host is now
`io.heretik.familiar` (run `install.sh` again; it offers to remove the old
manifests), the MCP server reports the name `familiar`, the config folder is
`~/.config/familiar` (the old one is copied over once), the socket folder is
`familiar-<uid>` in the temp folder, environment variables are `FAMILIAR_*`
(the `OCIC_*` names still work and are deprecated), tab groups are titled
`Familiar` (groups titled `MCP` by earlier builds are still recognised), and
settings stored by earlier builds are copied to their new keys once after the
update. Tool names do not change. The license is not chosen yet.

Every file is now our own work. The extension core (`background.js`,
`content.js`, `manifest.json`), the host (`native-host.js`, `mcp-server.js`,
`tool-runtime.js`, `tool-definitions.js` and the code mode servers),
`install.sh`, the README and the tool descriptions were written fresh, and a
provenance scan against the MIT release of noemica-io/open-claude-in-chrome
that this work first started from finds only interface names (tool and field
names, Chrome and DevTools method names, file paths, the native host name).
The icons are new and the old integration test prompt is gone. Heretik is
the only copyright holder.

Safety profiles: `safety_profile` is `open` by default (nothing blocked,
nothing asks), `standard` (the earlier defaults: credential files, hard links
and more than 10 MB refused, `file:` and `javascript:` URLs refused, injection
flags) or `strict` (standard plus asking before acting). A gate you set wins
over the profile. Tightening never needs approval; outside `open`, loosening
does. `javascript:` URLs in `navigate` are a setting now
(`navigate_javascript_urls`). `get_config` and `browser_status` report the
profile.

Fixes found by the acceptance benchmark: real key events (Enter submits,
Backspace and Delete edit, Cmd+A selects on macOS, `space`), `wait 0`, click
results name the element, `javascript_tool` awaits a promise result and
reports the failing line, read_page, find and page text reach open shadow
trees and same-origin frames, stale refs are reported instead of clicked at
(0, 0), `form_input` says when a select has no such option, console lines are
listed once with objects rendered and uncaught exceptions included, network
and console capture start with the navigation, `navigate` back and forward use
the tab's real history, `data:` URLs open, `upload_image` keeps the file name
and re-encodes to the format the name promises, failed tool calls carry
`isError`, and several messages say plainly what happened.

Earlier on this branch:

- Core worker, content script and manifest: settings store with per-tab
  overrides, no focus stealing, CSS-pixel screenshots with save to disk,
  Brave-aware input, click hit notes, ref scrolling, merged network capture,
  heartbeat and fast reconnect, `debug`, `debug_timings`, `get_config`,
  `set_config`, `set_tab_focus`, `tabs_close_mcp`, `file_upload`.
- Host: one native host serves a per-user socket or pipe to any number of MCP
  servers (`endpoint.js`, `tool-runtime.js`, thin `mcp-server.js`), tool
  schemas in `tool-definitions.js`, a parent watchdog (`parent-watch.js`),
  peers for several browsers, chunked audit saves.
- Recorder: toolbar recording with capture script, offscreen audio,
  transcription against a configurable endpoint, options page with timeline,
  `recording_complete` to the MCP client, `retranscribe_recording`.
- Session audit with rrweb 2.1.1 (vendored from npm, MIT) and a viewer.
- Humanlike cursor paths, clicks, scrolls and typing (`extension/humanize/`).
- Code mode: `execute_code` in a local workerd sandbox, codemode and hybrid
  servers, `install.sh --with-codemode`, a working `refresh-mcp.sh`.
- Tests for all of the above; a new README.

## Unreleased: `parity` branch (2026-12-04)

The six feature packages and the integration changes listed at the end. Details for each area are in `docs/guide/`.

### Seam (`f491b38`)

- `extension/familiar/registry.js`: tool registry, wrappers, events, overrides,
  settings declarations; one slot per package in `background.js`.
- Host module discovery (`host/tools/`, `host/native/`), session id on every
  request, `client_joined` / `client_gone`, per-tool timeouts.
- Manifest: `sidePanel`, `contextMenus`, `notifications`, `downloads`, the
  side panel path and the `open-side-panel` command.
- Settings hub pages, chrome mock and worker boot helper for tests,
  `test/run-all.mjs`.
- README: license note (since replaced).

### Agent efficiency (`pkg/agent-efficiency`, docs/guide/agent.md)

- `browser_batch` (official name): a list of tool calls answered as one request, with
  limits on actions, images and time, and a final state line.
- `read_page` and `get_page_text`: character budgets, an interactive filter,
  hidden text left out, refs that survive small page changes.
- `find`: local scoring (no model call), partial matches marked as such.
- `handle_dialog`, JavaScript dialogs reported at once as `Error [dialog_open]`
  instead of hanging, optional auto answer (`js_dialogs`).
- `wait_for`; action results say what changed (URL, title, new tab, dialog);
  `set_config` explains a refused value; console and network logs reset when
  the tab's site changes.
- Host schemas repair what a small model sends (a JSON string for the action
  list, `tool` for `name`, string booleans and numbers).
- Settings page "Page reading".

### Permissions and safety (`pkg/permissions-safety`, docs/guide/permissions.md)

- `permission_mode` `skip` (default), `ask`, `plan`, and a separate mode for
  the side panel; per-site allow and deny rules; a browser prompt with
  allow once, always allow on this site, decline; answers survive a worker
  restart.
- `update_plan` approval: approved domains need no further prompt for the
  session.
- Sensitive-action check (configurable word list), site-change check,
  protected settings (upload policy, own-page guard and file URLs always need
  approval; safety settings while a mode asks).
- Untrusted-content markers around page text and an injection flagger (on by
  default, output only), an optional model check (`injection_llm_check`, off).
- Settings page "Permissions and safety", prompt page.

### Media and uploads (`pkg/media-uploads`, docs/guide/media.md)

- `file_upload` path policy checked by the native host: credential files
  refused by default, `upload_roots`, `upload_blocked_dirs`, size limit,
  hard links.
- `upload_image` drop at a `coordinate` (official parity), plus `ref`.
- Real `gif_creator`: recording across worker restarts, overlays, GIF encoder,
  export to download, disk or a drop on the page.
- `computer` screenshot `scale` and zoom, `image_results` (`inline`, `path`,
  `omit`) for models without vision, `downloads_list`.
- Settings page "Uploads and capture".

### Chat side panel (`pkg/sidepanel-chat`, docs/guide/sidepanel.md)

- A side panel chat that drives the browser tools with any OpenAI-compatible
  endpoint; default `http://127.0.0.1:8080/v1`. Native tool calls or a JSON
  mode for models without them, JSON repair, context budget, vision on or off,
  saved conversations, stop within 3 s.
- Headless runs of prompt shortcuts in a small window.
- Worker keep-alive while a page is open; the API key never leaves the
  worker's storage for a page.
- Settings page "Chat model".

### Shortcuts and workflows (`pkg/shortcuts-workflows`, docs/guide/shortcuts.md)

- Real `shortcuts_list` and `shortcuts_execute` (official names), plus
  `shortcuts_save`. Prompt shortcuts and fixed step workflows with inputs.
- Schedules (once, daily, weekly, monthly, yearly) with alarms, notifications
  and a run history; pending runs survive worker restarts.
- Recordings to shortcut drafts (typed passwords are never copied).
- Recorder transcription against a local endpoint without an OpenAI key
  (stretch commits `5ca89e0` and `0005d30`, can be reverted together).
- Settings page "Shortcuts".

### Sessions and browsers (`pkg/sessions-browsers`, docs/guide/sessions.md)

- One tab group per MCP session (`session_isolation`), central tab check,
  grace period then collapse, close or keep (`session_tab_cleanup`).
- Several browsers on one bridge: `list_connected_browsers`,
  `select_browser` (official names), `switch_browser` as a prompt in every
  browser; the bridge survives the owner browser quitting.
- Client cancel and server time limits send `tool_cancel` to the browser.
- `protect_own_pages` (agents cannot drive the extension's own pages),
  `navigate_file_urls`, local addresses over http.
- `browser_status`, `host/doctor.js`, a safer `install.sh` (`--dry-run`,
  `npm ci --ignore-scripts`), `FAMILIAR_TOOLS` / `FAMILIAR_HIDE_TOOLS`.
- Settings page "Sessions and browsers".

### Integration (this branch)

- Merges of all six packages had no textual conflicts (the seam kept every
  shared file to one slot line per package).
- Sessions emits `session:ended` when any session ends after its grace
  period; permissions drops that session's prompts and grants then. Before,
  an MCP client's open prompts stayed until their 10 minute expiry.
- `js_dialogs` is protected while a permission mode asks ("accept" would
  answer confirm dialogs without the `handle_dialog` prompt).
- Host: when several packages set a timeout for one tool, the longest wins;
  tools that may wait for a permission prompt get 100 s.
- Host: every tool's boolean and number parameters accept `"true"`, `"false"`
  and numeric strings (`coerceBySchema`).
- Worker: settings read without a tab are the defaults only.
- Native host: ids and file names in the recorder's save messages become one
  path segment.
- `test/run-all.mjs` runs every test with a temp `HOME` and
  `FAMILIAR_CONFIG_DIR`, so tests never write to the real
  `~/.config/familiar`.
- New integration tests: every module installs in the real worker, every
  official tool name is served by both the extension and the MCP server,
  argument repair, `session:ended`.
- README: feature list, tool table; CHANGELOG.

### Final review (this branch)

- Screenshots: the built-in full-size screenshot clipped at 0,0 while the
  scaled screenshot, zoom and GIF frames clipped at the scroll position. The
  browser reads a capture clip in document coordinates, so the built-in now
  uses the scroll position too. `screenshot_scroll_offset` (default true)
  turns it off for every capture path at once.
- Permissions gate: tab and newline characters in a navigate URL no longer
  hide the site from the deny list, the allowlist and the prompt.
- Permissions gate: `javascript_tool` on a page without a site (about:blank,
  data:) and `navigate` to a `data:` URL prompt in ask and plan mode and are
  refused under the allowlist; they could send the tab anywhere unasked.
- Permissions gate: the sensitive check looks at the coordinate when a
  `computer` call gives both a ref and a coordinate (the tool clicks the
  coordinate), reads a coordinate list of three like the tool does, keeps
  both in the approval fingerprint, and reads `accept: "true"` on
  `handle_dialog` as the tool does.
- Both gates refuse a `tabId` that is not a whole number (`[1]`, `true`):
  reachable from `browser_batch` items, which no schema checks.
- Tool lookup is by own property only: `constructor` and `toString` are not
  tools (worker, registry, native host, MCP runtime), and `debug` no longer
  breaks on such a name in its log.
- Sessions: only Familiar's own title shapes (`MCP`, `MCP 2`, `MCP: name`,
  with or without ` (ended)`) mark a managed tab group. A group the person
  named `MCP notes` could be claimed and driven before.
- Injection flagger: invisible characters (zero-width, soft hyphen, direction
  marks) no longer split a phrase out of its pattern.
- Tests: `test/integration/final-review.test.mjs`,
  `test/permissions/siteless.test.mjs`.
