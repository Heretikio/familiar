# Uploads and capture (package media-uploads, slot `media`)

What this package adds to Familiar: uploads and capture that match the
standard tool set, plus two things for small local models: smaller screenshots
and image results as file paths.

| Tool | Behaviour |
|---|---|
| `file_upload` | Paths judged by the native host: credential files refused by default (by name and by content), optional allowed and blocked folders, hard links, combined size cap. The real path that was checked is the one attached. |
| `upload_image` | `ref` or `coordinate` (drop at a point), ids expire after `screenshot_ttl_s` |
| `computer` `screenshot` | Optional `scale` (0.1 to 1); coordinates stay in the full frame |
| `computer` `zoom` | Returns only the region, enlarged up to 3x |
| `gif_creator` | Stub | Real recorder, encoder, overlays, export to disk, download, drop |
| `downloads_list` | (none) | Most recent downloads: id, file name, state with the reason, size, final path |
| downloads an action starts | Silent | `computer`, `javascript_tool`, `navigate`, `form_input`, `handle_dialog` report each one: id, state, final path |
| every tool | Images inline | `image_results`: inline, path or omit |

Code: `extension/familiar/media/`, `host/native/media.js`, `host/tools/media.js`,
`extension/settings/media.html` and `media.js`. Tests: `test/media/`,
`host/test/media/`.

## Settings

Changed with `set_config` or on the settings page (Uploads and capture). The
three upload checks marked "profile" take their default from the safety
profile (`open` / `standard` and `strict`, see
[permissions.md](permissions.md#safety-profiles)); a value you set wins.

| Key | Default | Meaning |
|---|---|---|
| `upload_block_credentials` | profile: `false` / `true` | Refuse credential-like files (list below). |
| `upload_roots` | `""` | Optional allowlist: absolute folders (or `~/folder` for the home folder), one per line or comma-separated. Empty means any folder. |
| `upload_blocked_dirs` | `""` | Extra absolute folders to refuse, same format. |
| `upload_max_mb` | profile: `200` / `10` | Largest combined size of one `file_upload` call, 1 to 200. |
| `upload_allow_hardlinks` | profile: `true` / `false` | Allow files with more than one hard link. |
| `screenshot_ttl_s` | `300` | Seconds a screenshot id stays usable for `upload_image`, 30 to 3600. |
| `screenshot_scale` | `1` | Default `scale` for screenshot and zoom, 0.1 to 1. |
| `screenshot_quality` | `45` | JPEG quality of scaled screenshots and zooms, 10 to 90. |
| `image_results` | `"inline"` | `"inline"`, `"path"` (save each image, return its path) or `"omit"`. |
| `gif_max_frames` | `120` | Frames kept per recording, 2 to 500; the oldest are dropped past this. |
| `gif_max_width` | `800` | Exported GIF width in pixels, 240 to 1600 (never wider than the viewport); height follows. |

Each value must have its natural type: `true`, not `"true"`; `0.5`, not
`"0.5"`. A value of the wrong type or out of range is ignored and the default
applies.

A folder entry in `upload_roots` or `upload_blocked_dirs` that is neither
absolute nor under `~` cannot be applied (it would be read against the native
host's working directory and protect nothing). While such an entry is set,
every `file_upload` is refused with rule `bad_setting`, naming the setting and
the entry, and the settings page will not save one.

The `upload_*` settings are read from the global configuration only (a
per-tab override cannot weaken them), after the worker has loaded its stored
settings. They are taken from the stored defaults directly, not through the
per-tab merge. **An agent cannot change the `upload_*` settings without your
approval**: the permissions package treats every `upload_*` key as protected
and asks you before `set_config` changes one.

## file_upload

Parameters (unchanged): `paths` (absolute paths), `ref` (the `<input type=file>`, as a ref
returned by `read_page` or `find`), `tabId`.

The extension cannot see the file system, so it sends the paths and the
policy to the native host (`familiar_check_upload`). For each path, in this order:

1. It must be absolute and, after symlinks are resolved, an existing regular
   file. From here on the REAL path is judged, so a symlink cannot point
   around the rules.
2. Credential check (`upload_block_credentials`), see below.
3. Refused when inside a folder of `upload_blocked_dirs`.
4. When `upload_roots` is set, it must be inside one of those folders. Folders
   are compared as real paths with a separator boundary: `/a/b` does not admit
   `/a/bc/x`. On macOS and Windows the comparison ignores letter case.
5. Refused when the file has more than one hard link, unless
   `upload_allow_hardlinks` (a hard link is another way to give a secret file
   an innocent name).
6. The sizes are added up; the call is refused past `upload_max_mb`.

On success the built-in upload runs with the real paths the host judged. On a
refusal nothing reaches the page:

```
Error [upload_path_denied]: /Users/me/project/.env: looks like a credential file: file name .env (rule credentials, setting upload_block_credentials).
Next step: Do not upload credentials. If the user really wants this file sent, they can set upload_block_credentials to false (needs their approval).
```

`Error [upload_too_large]` is used for the size rule. If the native host
cannot be reached, is too old to answer, or answers about other paths than the
ones asked, the upload is refused: it fails closed and says so.

### What `upload_block_credentials` refuses

Names are compared without regard to letter case, on the real path.

- File names: `.env`, `.netrc`, `.npmrc`, `.pypirc`, `.pgpass`, `.htpasswd`, `.git-credentials`,
  `.envrc`, `.claude.json`, `.histfile`, and the files browsers keep saved passwords and session cookies in:
  `logins.json`, `key4.db`, `cookies.sqlite` (Firefox), `Login Data`, `Cookies`, `Local State`, `Web Data` (Chromium)
- `.env.*` (for example `.env.local`), except `.env.example`, `.env.sample`, `.env.template`
- Extensions: `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.ppk`, `*.kdbx`
  - Not refused: a `*.key` file that is a zip archive (its first bytes are
    `PK\x03\x04`). That is a Keynote presentation; a private key is text or
    DER, never a zip. Every other `*.key` file is refused.
- Names starting with: `id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*` (public `.pub` files too)
- Names ending with `_history` (shell and REPL history: `.zsh_history`, `.bash_history`, ...)
- Anything inside a folder named `.ssh`, `.gnupg`, `.aws`, `.kube`, `Keychains`, `.azure`,
  `.terraform.d`, `.claude`, `.password-store`, `.mozilla`, `Local Extension Settings` or
  `Sync Extension Settings` (where Chromium keeps extensions' storage, Familiar's saved API keys included)
- Any path containing `.config/gcloud/` or `.config/gh/`, or a browser profile folder:
  `Google/Chrome/`, `.config/google-chrome/`, `Application Support/Chromium/`, `.config/chromium/`,
  `BraveSoftware/`, `Microsoft Edge/`, `Microsoft/Edge/User Data/`, `.config/microsoft-edge/`,
  `Application Support/Firefox/`, `Mozilla/Firefox/`
- `credentials` or `config.json` directly inside a `.aws` or `.docker` folder
- **Content check**: the first 4096 bytes of the file are read, and the file is
  refused when they contain `-----BEGIN ` followed within 40 characters by
  `PRIVATE KEY` (OpenSSH, RSA, EC, PKCS#8, encrypted PKCS#8 keys), or when the
  file starts with `PuTTY-User-Key-File` (a byte order mark or blank lines
  before it do not hide it).

Separately, and whatever `upload_block_credentials` says, a file inside
Familiar's own folder (`~/.config/familiar`, or `FAMILIAR_CONFIG_DIR`) is
never uploaded: it holds recordings, audits, screenshots and settings.
That refusal uses rule `own_folder`.

The content check is what protects keys kept outside `~/.ssh` under names no
pattern predicts (for example a key folder synced elsewhere). Keys stored in a
format the content check does not recognise, and other secrets (API tokens in a
text file, password exports), are only caught by name. For those, add the whole
folder to `upload_blocked_dirs`, for example your synced key folder.

A deny list always has gaps. The stronger setting is a non-empty
`upload_roots`: name the folders uploads may come from (for example
`~/Documents/to-share`), and every other file is refused, whatever its name.

The settings page shows this list read-only.

## upload_image

Parameters: `imageId` (required), `tabId` (required), `ref` (optional),
`coordinate` (optional `[x, y]`), `filename` (optional, default `image.png`).
Give exactly one of `ref` and `coordinate`, else `Error [invalid_args]`.

- Ids look like `screenshot_<epoch ms>`. An id older than `screenshot_ttl_s`,
  or no longer among the 10 screenshots the worker keeps, gives
  `Error [image_expired]` with the hint to take a new screenshot. There are
  no ids for images a user uploads into a chat: only screenshots get ids.
- `ref`: the built-in upload into an `<input type=file>` (hidden ones too).
- `coordinate`: the image is staged as a temp file by the native host
  (`write_temp_file`, under `~/.config/familiar/tmp`, pruned after a
  day; the host prefixes the file name with a timestamp), then dropped at the
  point:
  1. `file_input`: if the element at the point is, contains or is the label
     of an `<input type=file>`, the file is attached with
     `DOM.setFileInputFiles`. "Contains" does not apply to the page root
     (`<html>`, `<body>`): a point on the bare page would otherwise attach the
     file to whichever unrelated form the page has.
  2. `drag`: otherwise `Input.dispatchDragEvent` sends `dragEnter`,
     `dragOver` and `drop` carrying the file.
  3. `synthetic`: if the browser refuses the drag, the page gets a `File` in a
     `DataTransfer` and `dragenter`, `dragover`, `drop` events on the element at
     the point. These are untrusted events; some sites ignore them.

  The result names the way used and ends with "take a screenshot to confirm it
  landed": whether the page accepted the file cannot be seen from here.

## computer: scale and zoom

New parameter `scale` (number, 0.1 to 1, optional), for `screenshot` and
`zoom` only. Without it, `screenshot_scale` applies.

- `screenshot` at scale 1: the built-in runs unchanged.
- `screenshot` below 1: captured with a clip of the whole viewport at that
  scale, JPEG at `screenshot_quality`, stored under a new id. Example:

  ```
  Successfully captured screenshot (1280x800 viewport, image scaled to 640x400, jpeg) - ID: screenshot_1733300000000. Coordinates for clicks are in the full 1280x800 frame: multiply a position in this image by 2.
  ```

  0.5 gives half the width and height, about a quarter of the image tokens.
  Clicks always use the full viewport frame.
- `zoom` with `region: [x0, y0, x1, y1]` (viewport pixels): returns only that
  region. A small region is enlarged up to the viewport size, at most 3x, then
  multiplied by `scale`. The text gives the region, the returned size and how
  to map a point in the image back to the viewport. A region that is not
  `x0 < x1`, `y0 < y1` inside the viewport gives `Error [invalid_args]`.
- `save_to_disk` works for both, as before.

`Page.captureScreenshot` reads its clip in document coordinates, so every
capture (the worker's own full-size screenshot since the final review, and
this package's scaled screenshot, zoom and GIF frame) adds the page's
scroll position (`visualViewport.pageLeft` / `pageTop`) to the clip origin.
Regions and click coordinates stay in viewport pixels for the caller.
The setting `screenshot_scroll_offset` (default true, also a checkbox on the
settings page) turns that off for every capture path at once: if a screenshot
of a scrolled page ever shows the wrong part of the page, set it to false and
every clip starts at 0,0 instead.

## Image results (`image_results`)

For models without vision and clients that cannot show images:

- `"path"`: every image in every tool result is saved under
  `~/.config/familiar/screenshots/` and replaced with
  `Image saved: <absolute path>`. If saving fails, the image stays inline with
  a note saying why.
- `"omit"`: every image is replaced with `[image omitted: image_results is omit]`.

Composite tools (`browser_batch`) are not touched themselves; the tools they
run are.

## gif_creator

Parameters: `action` (`start_recording`, `stop_recording`, `export`, `clear`),
`tabId`, and for export `download`, `filename`, `coordinate` (`[x, y]`, new),
`options` (`showClickIndicators`, `showDragPaths`, `showActionLabels`,
`showProgressBar`, `showWatermark`, `quality` 1 to 30). The default for
`showWatermark` is false; when on, it writes "Familiar" bottom right.

- A recording belongs to the tab's group. `start_recording` begins it (frames
  of a previous recording in that group are discarded) and reminds the model to
  take a screenshot for the first frame. It also warns: "The recording captures
  everything visible in the tab, including account details. Review the GIF
  before sharing it."
- While recording, a frame is taken after every successful `computer` action
  (not `zoom`) and `navigate` in that group. A screenshot's own image is reused;
  other actions get a fresh capture at GIF width. Frame captures do not use the
  worker's screenshot store, so they never expire the model's screenshot ids. A
  failed capture never fails the action. Each frame keeps its time, action,
  coordinates and a label: the call's `action_summary` when given, else
  `Click`, `Type "hello"` (cut to 40 characters), `Press Enter`, `Scroll down`,
  `Go to example.com` and so on.
- Past `gif_max_frames` the oldest frames are dropped; export says how many.
- Frames are kept in memory and in IndexedDB (database `familiar-media`), so a
  worker restart keeps the recording. Two things discard a stored recording,
  because frames are screenshots of your tabs and must not linger or resume
  by surprise: a browser start (tab and group ids start over, so the recording
  could only attach to tabs it never belonged to), and a recording that got no
  frame for 12 hours when the worker next loads it.
- `stop_recording` stops capturing and keeps the frames. `clear` discards them.
- `export` (needs at least one frame) decodes, scales to `gif_max_width`,
  draws the overlays (orange ring at clicks, red arrow for drags, black label
  bottom left, orange progress bar, optional watermark) and encodes ONE frame
  at a time, so a long recording never sits decoded in memory. Frame delays
  come from the capture times, clamped to 0.3 to 2.5 s; the last frame shows
  for 2.5 s. If export has run for 150 seconds it finishes the GIF with the
  frames done so far and says how many were left out (the MCP server waits up
  to 170 s for this tool; an MCP client with a shorter limit of its own gives
  up earlier). A frame that will not decode is skipped and counted.
- The GIF is always saved by the native host under
  `~/.config/familiar/gifs/` (name `recording-<timestamp>.gif` or
  the given `filename`, reduced to letters, digits, `.`, `_`, `-`; an existing
  name gets `-2`, `-3`; never overwritten). The host writes only data that
  starts with a GIF header, readable by the owner only, at most 40 MB. With
  `download: true` it is also downloaded in the browser (as a data URL: the
  browser refuses those past about 2 MB, and the result then says so); with
  `coordinate` it is also dropped on the page (same three ways as
  `upload_image`).
- The result gives the frame count, pixel size, byte size, saved path and
  which deliveries happened. When the GIF reached nobody (not saved, not
  downloaded, not dropped) the result is `Error [not_supported]`; the frames
  are kept, so export can be repeated.

The encoder (`gif-encoder.js`) is written for this package, no dependency:
GIF89a, NETSCAPE2.0 loop, a 256-colour median-cut palette per frame
(`quality` is the pixel sampling step: lower is better and slower), LZW.

## Recording without transcription

The recorder (right-click the Familiar icon, "Start recording" and "Stop
recording", or the keyboard command you set for it; a plain click on the icon
opens the chat panel) always
records: clicks, pages, screen frames and the sound of your narration. It
checks the transcription service at the start (the endpoint, model and key on
the Recorder options page, `familiar_transcribe_v1`; a custom OpenAI-compatible
endpoint, such as a local whisper server, needs no key unless "requires a key"
is ticked). When no service is usable (no key, the endpoint is down, the probe
failed) it records anyway:

- the toolbar title reads "Recording (narration will not be transcribed:
  <reason>)";
- on stop the bundle is saved with `transcript_status` `"skipped: <reason>"`,
  an empty `cognitive` track and the sound in `audio/`;
- `recording_complete` still goes to the connected agents, and its summary
  (and the clipboard reference) says the narration was not transcribed and
  that `retranscribe_recording` can transcribe it later, once a service is
  set.

The microphone is optional in the same way. The recording runs in a hidden
page that cannot show Chrome's permission prompt, so when the microphone is
not allowed yet a small window comes to the front: "Familiar wants your
microphone to record your narration", with "Allow microphone" (Chrome then
shows its real prompt, and remembers the answer for the extension) and
"Record without narration". When the microphone is allowed the recording
goes on with sound. When there is no microphone, it is refused, or the window
is closed, the recording goes on without sound:

- the toolbar title reads "Recording (no microphone: <reason>; narration
  off). Click to stop.";
- on stop the bundle is saved with `transcript_status`
  `"skipped: no audio (<reason>)"`, and `recording_complete` and the
  clipboard reference say no narration was captured.

Only a failure of the recording itself (its database or hidden page) stops a
start.

## downloads_list

Parameter: `limit` (1 to 50, default 10). Lists the browser's most recent
downloads, newest first, one line each:
`- id 12: "orders.csv": complete, 3456 bytes, path "/.../Downloads/orders.csv"`.
The state carries the reason when a download was interrupted
(`interrupted (NETWORK_FAILED: a network error)`), a download the browser
holds as possibly dangerous shows `held as possibly dangerous (danger: file),
waiting for the person`, and `renamed: the name was taken`,
`no longer on disk` and `removed from the browser's list` are added where
they apply. Downloads the worker saw that the browser has since erased from
its list stay listed. Never the source URL (it can carry tokens).

A session sees only the downloads its own actions started (the ones reported
in its results, below), never the person's own download history or another
session's. Only a session in dangerous bypass mode gets the whole browser's
download list.

## Downloads an action starts

`extension/familiar/media/downloads.js` listens to `chrome.downloads`
(`onCreated`, `onChanged`, `onErased`; Firefox has the same events) and a
wrapper (order 600) on `computer`, `javascript_tool`, `navigate`,
`form_input` and `handle_dialog` adds a note to the result when a download
started during the call:

```
This action started a download:
- Download 21: complete, saved as "/.../Downloads/orders (1).csv" (300 bytes). The name ends in a number in brackets: the browser probably renamed it because a file with that name already existed.
```

- A download still running is given up to 5 s to finish; after that it is
  reported as `still downloading (x of y bytes)`.
- Interrupted: `failed (CODE: plain reason). Nothing was saved.`
- Held as dangerous: the person has to keep or discard it.
- The browser often reports a download a moment after the click or script
  answered. Such a download is reported in the next action's result
  (`Since the last action, a download started:`), but only when it started
  within 10 s of that earlier action answering, so a download the person
  started later is not blamed on the agent.
- Downloads Familiar starts itself (a GIF export) are left out.
- Every note ends with a reminder that a download the browser never started
  is invisible: a site that starts several downloads at once needs the
  person's permission (the download icon in the address bar), and until then
  no download exists.

## Errors used

`invalid_args`, `upload_path_denied`, `upload_too_large`, `image_expired`,
`not_supported` (no downloads API, no image decoding in the worker, staging or
drop failed). A tab outside the MCP group gets
`Tab N is not in the MCP group.` from every tool and wrapper of this package,
before anything touches the tab.

## Known limits

- Nothing prunes `~/.config/familiar/screenshots/` (written by
  `image_results: "path"` and `save_to_disk`) or `gifs/`. Clean them by hand.
- `image_results: "path"` saves through the worker's screenshot writer, which
  always uses a `.jpg` name; all images this extension produces are JPEG.
- Whether a dropped file landed cannot be confirmed from the extension.
- The clip origin of every capture rests on reading the browser's source and
  two other tools' code, not on a run in a real browser. Check 4 below
  settles it; `screenshot_scroll_offset` false is the switch if it is wrong.
- A `*.key` file is judged a Keynote deck by its zip header alone.
- Chromium's `Cookies` database is not refused by name (the name is too
  common; on macOS its values are encrypted with a Keychain key). To keep an
  agent out of browser profiles altogether, add the profile folders to
  `upload_blocked_dirs`, for example `~/Library/Application Support/Google`.
- Between the host's check and the browser reading the file there is a short
  window in which the file at that path could be swapped.
- The credential check reads 4 KB per file and does not look inside archives.
- The IndexedDB frame store is not covered by the node tests (there is no
  IndexedDB in node); tests use the in-memory store with the same interface.
- Export needs `createImageBitmap` and `OffscreenCanvas` in the service worker
  (Chrome has both); without them export returns `Error [not_supported]`.
- A download is tied to an action by time, not by tab (the downloads API does
  not say which tab started it): a download the person starts while an action
  runs is reported with that action, and two sessions acting at once both
  see it.
- Downloads held behind the browser's "download multiple files" permission do
  not exist for the downloads API until the person allows them; the notes can
  only point at that, not count them.
- Whether "renamed" is right is read from the final name (`name (1).ext`);
  a file whose real name ends that way is reported as renamed too.

## Check by hand in a browser

These pass against the mocked `chrome.*` API only. With the extension and the
native host reloaded from this branch:

1. `file_upload` a normal file into a file input (for example on a test page
   with `<input type=file>`): it attaches.
2. `file_upload` a `.env`, a file in `~/.ssh`, and a copy of a private key
   renamed `notes-backup`: each is refused with `Error [upload_path_denied]`.
3. Stop the native host (or point it elsewhere) and try `file_upload`: refused,
   saying the paths could not be checked.
4. `computer` screenshot with `scale: 0.5`: half-size image, text states the
   full frame; click a point read off the image times 2 and confirm it hits.
   Then scroll a long page down and take one screenshot with `scale: 0.5` and
   one without: both must show what is on screen. If they show another part
   of the page, set `screenshot_scroll_offset` to false and repeat.
5. `computer` zoom on a small region: only that region comes back, enlarged.
   Repeat on the scrolled page: the zoom must show the region you see.
6. Take a screenshot, then `upload_image` with `coordinate` onto a drop zone
   (Google Docs, an image uploader): check which way was used and that the
   image appears; then with `ref` on a hidden file input.
7. Wait past `screenshot_ttl_s` (or set it to 30) and use an old id: refused
   with `Error [image_expired]`.
8. `gif_creator` start_recording, screenshot, a few clicks, typing and a
   navigate, stop_recording, export with `download: true`: open the saved GIF
   from `~/.config/familiar/gifs/` and check frames, ring, labels
   and progress bar; check the browser download too.
9. Export with `coordinate` onto an upload drop zone.
10. Restart the service worker (chrome://extensions, "service worker" link,
    stop) in the middle of a recording, then export: the frames are still
    there. Then quit and reopen the browser: the recording is gone and no
    frames are captured until `start_recording` is called again.
11. `set_config image_results "path"` then take a screenshot: the result holds a
    path instead of the image; `"omit"` drops it.
12. Open the settings page "Uploads and capture": the values load, saving
    works, the refused-names list is shown. Enter `secrets` (not absolute) as
    a blocked folder: it is not saved. `~/somefolder` is.
13. `downloads_list` after a download: id, file name, state and path appear, no URL.
14. `javascript_tool` that builds a blob and calls `a.click()` on a download
    link: the result (or the next action's result) names the download with its
    id, `complete` and the path. Run it twice: the second is reported as
    renamed (`(1)`). Three downloads in one script: the first is reported,
    and the browser's "download multiple files" prompt holds the others
    (allow it, then `downloads_list` shows them).
15. A download of a URL that fails (a dead link with a `download` attribute):
    reported as `failed (...)` with the reason.
