# Recording bundle, format v0

This folder holds one demonstration recorded in the browser by Familiar: a
person did a task (and usually talked about it) while the extension
watched. Read this file before reading `trace.json`.

## What is in the folder

| Path | Content |
|---|---|
| `trace.json` | Everything that was captured, as one JSON object (described below). |
| `SCHEMA_v0.md` | This reference. |
| `audio/000.webm`, `audio/001.webm`, ... | The narration as recorded, WebM with Opus audio. A new file starts every 10 minutes; each one plays on its own. |
| `images/00001.jpg`, ... | Screenshots of the visible tab, at the page's own width in CSS pixels (at most 1280 px wide, never larger than the capture), at most one per second, taken when something happened. Each `images` entry gives the tab viewport `vw` x `vh` it shows. |

## One clock for everything

Every time in `trace.json` (`t`, `end`, `t_down`, `t_up`) is a number of
milliseconds since `started_at`. `started_at` itself is a Unix time in
milliseconds: the moment the microphone was ready and the badge turned to
REC. Nothing before that moment is kept, so the four tracks line up: an
action at `t: 4200` happened 4.2 seconds in, and so did an utterance whose
`t` is 4200.

## Top level of `trace.json`

| Field | Type | Meaning |
|---|---|---|
| `schema` | string | Always `"v0"`. |
| `recording_id` | string | `rec_` followed by 8 lower-case letters or digits. Also the folder name. |
| `started_at` | number | Unix time in ms; zero of the clock. |
| `ended_at` | number or null | Unix time in ms when the recording was stopped. |
| `url0` | string or null | Address of the tab that was in front when recording began. |
| `behavior` | array | What the person did (track A), in time order. |
| `cursor` | array | Where the pointer was (track C), in time order. |
| `images` | array | The screenshots (track D), in time order. |
| `cognitive` | array | What the person said (track B), ordered by start then end. Empty until transcription has run. |
| `transcript_status` | string | `"ok"` when every audio file was transcribed; `"failed: <why>"` when none was; `"partial: <why>"` when some were; `"skipped: no audio (<why>)"` when no sound was recorded (no microphone, not allowed, or the person chose to record without narration); `"skipped: <why>"` when no transcription service was usable at the start (the sound is in `audio/`, `cognitive` is empty, and `retranscribe_recording` can transcribe it once a service is set); `"pending"` while the extension was still working. |
| `transcript_segments` | array | One entry per audio file: `{ index, t, status }`. `index` matches the file name, `t` is when that file starts on the shared clock, `status` is `"ok"` or `"failed: <why>"`. |

Important: when `transcript_status` is not `"ok"`, a short or empty
`cognitive` list does NOT mean the person was quiet. Listen to the files in
`audio/` or ask the person, and see `transcript_segments` for which parts are
missing. The `retranscribe_recording` tool can try again for the most recent
recording.

## Track A: `behavior`

Each entry is one thing the person did.

| Field | Type | When present |
|---|---|---|
| `t` | number | Always. When it happened. |
| `tab` | number | Always. Browser tab id (`-1` when unknown). |
| `frame` | number | Always. Frame id inside the tab; `0` is the top document. Tab events are always `0`. |
| `action` | string | Always. See the list below. |
| `command` | object | Every action except `tab_activated`: `{ tool, input }`, the tool call that would do the same thing. |
| `url` | string | `navigate`, `tab_opened`, `tab_activated`: the tab's address. |
| `vw`, `vh` | number | Events seen inside the page: viewport width and height in CSS pixels at that moment. |
| `anchor` | object | Events with a target element: how to find that element again (below). |
| `effect` | object | Clicks, typing, keys and drags that changed something within 0.7 s (below). |
| `suppressed` | `true` | The person held Alt while clicking: they pointed at something without clicking it. The page never received the click. |
| `inferred` | `true` | `hover` and `left_click_drag`: derived from pointer movement, so treat them as hints. |
| `t_down`, `t_up` | number | `left_click_drag`: when the button went down and came up, on the shared clock. |
| `value`, `screenshot` | | Reserved; not written by this version. |

### Actions

| `action` | Seen as | `command.tool` | `command.input` |
|---|---|---|---|
| `left_click` | a click | `computer` | `{ action, coordinate: [x, y], modifiers? }` |
| `right_click` | a context-menu click | `computer` | same shape |
| `double_click` | a double click | `computer` | same shape |
| `triple_click` | a triple click | `computer` | same shape |
| `hover` | the pointer rested 350 ms on an element | `computer` | `{ action: "hover", coordinate }` |
| `left_click_drag` | the button went down, the pointer moved more than 8 px, the button came up | `computer` | `{ action, start_coordinate, coordinate }` |
| `type` | a form field's value was committed | `computer` | `{ action: "type", text }`, the whole field value, at most 200 characters |
| `key` | Enter, Tab, Escape, or any key with Ctrl or Cmd held | `computer` | `{ action: "key", text }`, for example `Enter` or `cmd+a` |
| `scroll` | a burst of mouse-wheel movement | `computer` | `{ action: "scroll", coordinate, scroll_direction, scroll_amount }` |
| `navigate` | the tab's address changed | `navigate` | `{ url }` |
| `tab_opened` | a tab was created | `tabs_create_mcp` | `{}` |
| `tab_closed` | a tab was closed | `tabs_close_mcp` | `{}` |
| `tab_activated` | another tab came to the front | (none) | (none) |

Notes:

- Coordinates are CSS pixels in the viewport, the space the `computer` tool
  works in. `command.input` never names a tab; use the event's `tab`.
- `modifiers` lists held keys in the order `ctrl`, `alt`, `shift`, `cmd`,
  joined with `+`, and is left out when none was held. Alt never appears on a
  click because Alt marks a suppressed click.
- `scroll_direction` is `up`, `down`, `left` or `right`. `scroll_amount` is
  1 to 10, one step per 100 px of wheel movement.
- A double click usually shows up as `left_click` followed by
  `double_click` at the same spot.
- `type` records what ended up in the field. For a password field, or a
  field whose `autocomplete` asks for a password or a one-time code, the text
  is never stored: `text` holds a placeholder such as
  `(typed 9 characters, hidden)` and the event has `secret: true`.

### `anchor`

All keys are optional.

| Key | Content |
|---|---|
| `selector` | A CSS selector for the element: its id, else a test id attribute, else a short path of up to 5 tags. |
| `role` | The element's ARIA role, or the role its tag implies (link, button, textbox, combobox, img). |
| `name` | Its accessible name (aria-label, labelled-by text, title, alt, form label, or its own text). |
| `text` | Its visible text, at most 120 characters. |
| `tag` | Lower-case tag name. |
| `attrs` | The element's identity attributes (`id`, `class`, `name`, `type`), its accessibility attributes (`role`, `aria-label`, `aria-labelledby`), `href` and `placeholder`, and the test hooks `data-testid` and `data-test`; only those that are set, each cut to 80 characters. |
| `path` | Up to 6 ancestors, outermost first, each written as its opening tag with only `id`, `role` and the start of `class`. |

### `effect`

What the page did in the 700 ms after the action. Each list has at most 8
entries; keys are present only when there is something to say.

| Key | Content |
|---|---|
| `added` | Elements that appeared: tag, `[role=...]` when set, then their label or the start of their text. |
| `removed` | Elements that went away, same form. |
| `urlChanged` | The page's new address, when it changed. |
| `leftPage` | `true` when the page went away before the effect window ended (the click or key led to another document, or the tab closed); the event was sent as the page left, so `added`/`removed` cover only what happened until then. |
| `textChanged` | Reserved; not written by this version. |

## Track C: `cursor`

`{ t, x, y }`: pointer position in viewport CSS pixels, sampled at most every
50 ms while it moves. Gaps mean the pointer was still or outside the page.

## Track D: `images`

`{ t, ref, w, h, vw, vh }`: `ref` is the file under `images/`, `w` and `h`
its size in pixels, `vw` and `vh` the viewport size when it was taken. A
viewport point `(x, y)` lands on the image at `(x / vw * w, y / vh * h)`.

## Track B: `cognitive`

`{ t, end, text }`: one utterance, its start and end on the shared clock and
what was said. Speech that ended before the clock started (microphone
warm-up) is left out; speech that began just before is shown starting at 0.

## Reading tips

- Merge the tracks by `t` to see what the person said while doing each step.
- The narration usually explains intent ("I am looking for the cheapest
  option"); the behavior track shows the mechanics. Both matter.
- Find an element again with `anchor.selector` or `anchor.name` rather than
  the raw coordinate when the layout may differ.
