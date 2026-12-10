# Text input: form_input, typing and focus

How Familiar puts text into a page, and how each tool tells whether the text
arrived. The rule behind all of it: a tool result never says a value was
entered unless the page was asked afterwards and holds it.

## form_input reads the field back

`form_input` sets the control its `ref` names, then reads it again:

- An `input`, `textarea` or a custom element with a `value` property gets the
  value through the element's own setter (so framework wrappers see it), then
  `input` and `change` events. A `select` gets the option whose value or
  visible text matches. A checkbox or radio is clicked when its state differs.
- The content script reads the field at once, and the worker reads it once
  more about 120 ms later, which catches a page that takes a value and then
  puts its own back.
- The comparison ignores what browsers and editors change on their own: line
  endings, non-breaking spaces, zero-width marks, runs of spaces within a
  line, and how many blank lines separate two paragraphs. The lines
  themselves are compared: a post whose paragraphs the editor ran together
  into one line is not applied, and the read back says so
  (`lineBreaksDiffer: true`, with `linesSent` and `linesHeld`; the error reads
  `it holds the words sent, but in 1 line(s) where 3 were sent`). For an
  editor, that also triggers the in-page retry described below.

The result:

- Held: `Set ref_N to "...", and reading the field back confirms it (applied: true). The page reported: {...}`.
- Not held: an error, `Error: form_input did not take effect on ref_N (applied: false): it holds "..." (N characters), not the value sent. Do not treat it as entered.`,
  with a hint on what to try next and the read back as JSON (`applied`,
  `value` cut to its first 300 characters, `length`, `expectedLength`). A
  password or one-time-code field reports only lengths.
- No answer from the page: an error that says it is not known whether the
  field holds the value.

### Rich text editors

Lexical, ProseMirror, Draft.js, Quill, Slate and similar editors are a
`contenteditable` element whose content is owned by the editor's script.
Writing into their DOM changes nothing the editor keeps. For a ref on such an
editor, on any element inside one (a paragraph), or on a wrapper that holds
one:

1. The content script finds the editor root (the outermost contenteditable
   element), focuses it and selects all of its content. Hidden inputs inside a
   wrapper are never picked: they hold what the page submits, not what the
   person sees.
2. The worker inserts the text the way typing does: `Input.insertText` in
   Chromium (one trusted insertion, so the editor gets its `beforeinput` and
   `input` events), the same call replayed in the page on Firefox. An empty
   value is a Delete key on the selection.
3. The field is read back (`innerText` of the editor root).
4. When nothing changed (or the lines were run together), the content script tries from the page:
   `execCommand("insertText")`, and when that changes nothing either, one
   cancelable `beforeinput` event with the text, which Lexical and Slate
   handle themselves. Then a last read back.

The `method` field of the result says which path put the text in
(`Input.insertText`, `page execCommand`, `page beforeinput`, or `none`).

An element that is neither a form control nor editable and has none inside it
is refused (`... is a <div>, which is neither a form control nor editable ...`);
earlier versions set an unused property on it and reported success.

## What a click focused

After a `left_click`, `double_click` or `triple_click`, the result ends with a
line about focus, read from `document.activeElement` and followed into shadow
roots (closed ones too, through `chrome.dom.openOrClosedShadowRoot` in
Chromium and `openOrClosedShadowRoot` in Firefox) and into frames the content
script can read:

- `Focus: <textarea#title name="title">, which takes text.`
- `Focus: <p>, which does not take text.`
- `Focus: nothing on the page has focus, so type and insert_text have no field to go to.`
- `Focus: <select#size>, which takes typed keys (type sends them) but holds no text.`
- `Focus: inside <iframe#x> (a frame Familiar cannot look into); whether it takes text cannot be told.`
  A custom element whose closed shadow root cannot be read (no way to look
  in) is reported the same way.

"Takes text" means a text-like `input` or a `textarea` that is neither
disabled nor read-only, anything inside a contenteditable area, or a widget
whose role is textbox, searchbox, combobox or spinbutton and that is not
marked `aria-readonly` or `aria-disabled`. The line is
left out when the page cannot be asked (the click started a navigation, say).
The element is named by tag, id and a few attributes, never by its content.

## type checks where its text goes

Before typing, `computer` `type` asks what has focus:

- Nothing, or an element that takes no text: nothing is sent, and the result
  is an error that says what has focus and to click the field first. Pages
  that listen for keystrokes on the document (games, keyboard shortcuts) take
  the `key` action instead.
- A widget that holds no text but acts on typed characters: a `select`, or
  an element whose role is listbox, option, grid, gridcell, treegrid, tree,
  treeitem, menu, menubar, menuitem (also checkbox and radio) or application.
  The keys are sent (for type-ahead or cell entry), and the result says what
  they did cannot be read back.
- A field: the text is typed, then the field is checked (see below).
- A frame, or a closed shadow root, the content script cannot look into: the
  text is typed as before, and the result says it is not verified.

### How the check works

Before and after, the content script reports the field's length, how many of
its characters are selected (an insertion replaces them), and how many times
the field holds the text sent, compared loosely (white space and zero-width
marks left out, curly quotes as straight ones). It reports counts only, never
the field's content. From these:

- The count went up, or the field holds the text and its length is the old
  length minus the selection plus the text: the text landed.
  `Typed "..." into <textarea#title>`, `Inserted N characters into <x>, without the system clipboard.`
- The length is unchanged: `Error: the text did not land (applied: false): ...`.
- The field changed by less than the text: `Error: only part of the text landed (applied: false): ... the field went from 0 to 300 characters, where all of it would make 3003.`
  A length limit, an editor that dropped part of it, or one that turned list
  markers into a list.
- The field grew by at least the text's length but does not hold it as
  sent: the result says so in a note (the page may have reformatted it).
- Focus could not be read before or after, moved elsewhere, or a frame is in
  the way: the result opens with `Sent` (or `Sent the keys for`) and says
  `not verified` and why.

## Firefox: what a press focuses

On Firefox the mouse is replayed as DOM events, which move no focus on their
own, so the page-side input does what a real press would after `mousedown`:

- The element at the point is found inside shadow roots (closed ones too,
  through `openOrClosedShadowRoot`) and same-origin frames, with the point in
  that element's own frame, so the events and focus reach the field rather
  than the shadow host or the `<iframe>`.
- The nearest focusable element gets focus, found through slots and shadow
  hosts (a `<span>` inside a `<button>` focuses the button). In a
  contenteditable area that is the editor's root, and the caret goes to the
  point (`caretPositionFromPoint`).
- A press on something that cannot take focus takes focus away from the
  field that had it, as a real click on empty space does.
- When the page prevented `mousedown` (editor toolbars do this to keep the
  caret), focus does not move.

Keys and inserted text go to the element that has focus inside a shadow root
or a same-origin frame, not to its host or the frame; closed shadow roots
included, through `openOrClosedShadowRoot`.

## insert_text: text without the clipboard

`computer` `insert_text` puts all of `text` into the element that has focus in
one step, at the caret, replacing any selection:

- Chromium: one `Input.insertText`, the same call an input method uses to
  commit text, so the page gets trusted `beforeinput` and `input` events and
  rich text editors take the text as typed. No key events are sent.
- Firefox: the call is replayed in the page: `execCommand("insertText")` in a
  contenteditable area, the field's own value setter and an `input` event in
  an `input` or `textarea`. The result says it came from a page script.
- The same checks as `type`: refused when what has focus takes no text
  (widgets that only take keys included), and the field read back afterwards.
  The result opens with `Inserted` only when the text is there.
- Humanized typing does not apply; use `type` when the page should see each
  key.

It is the way to enter long text, or text with characters that have no key
(emoji, other scripts), and it never touches the system clipboard.

## Clipboard shortcuts

A `key` action with a paste shortcut (cmd+v or ctrl+v, also with shift, or
shift+Insert) inserts whatever the system clipboard holds at that moment.
Familiar never sets the clipboard, and every other app on the computer shares
it, so the text can be stale or have nothing to do with the task. The result
says so and points at `insert_text`. Copy and cut shortcuts (c, x, ctrl+Insert)
get a note that they overwrite the shared clipboard. On Firefox the shortcut
is replayed as a DOM key event, which neither pastes nor copies, and the note
says that too.

## Real OS input (Familiar for Mac)

With Familiar for Mac installed, `computer` takes `input: "os"`: a real
macOS click, hover, scroll or keystroke, for sites that ignore the browser's
own input. It goes around the page, so the checks above do not run for it:

- It is checked first as the `computer` call it stands for: the session's
  tab, site rules and the same permission prompt (a click names the point, a
  type says how much it types).
- A tab behind the group's own tabs is made the selected tab first, as for
  browser input; behind a tab of the person's it is refused, with
  `set_tab_focus` as the next step, since OS input only reaches the tab on
  screen.
- A click has no `Focus:` line; the result says none was read.
- `type` is not refused when nothing takes text, and the field is not read
  back. The result never opens with `Typed`; it says the text was not checked
  and to look (a screenshot, or reading the page) before treating it as
  entered.
- A paste shortcut really pastes the system clipboard, so the result carries
  the clipboard note; `insert_text` (browser input only) is the way to put
  known text in.
