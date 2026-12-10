// What counts as a secret field, and what is kept instead of its text.
//
// Recordings, audits, GIF captions and the debug log never keep text typed
// into a password field or into a field whose autocomplete asks for a
// password or a one-time code. They keep a placeholder that says only how
// long the text was. The classic scripts that cannot import this module
// (recorder/capture.js, audit/inject.js, content.js) carry the same rule and
// the same placeholder; the unit tests check they agree.

/** autocomplete tokens that mark a field as secret. */
export const SECRET_AUTOCOMPLETE = /(?:^|\s)(?:current-password|new-password|one-time-code)(?:\s|$)/i;

/** A field described by its type and autocomplete attribute. */
export function isSecretField(info) {
  if (!info || typeof info !== "object") return false;
  if (String(info.type || "").trim().toLowerCase() === "password") return true;
  return SECRET_AUTOCOMPLETE.test(String(info.autocomplete || ""));
}

/** What is kept instead of text typed into a secret field. */
export function hiddenText(text) {
  const n = Array.from(String(text ?? "")).length;
  return `(typed ${n} character${n === 1 ? "" : "s"}, hidden)`;
}

/**
 * A recorder behavior event with the typed text of a secret field replaced
 * (a second line of defence for events from pages whose capture script
 * predates the rule). Returns the event itself when nothing changes.
 */
export function redactBehaviorEvent(e) {
  if (!e || e.action !== "type" || e.secret === true) return e;
  const attrs = (e.anchor && e.anchor.attrs) || {};
  if (!isSecretField(attrs)) return e;
  const input = (e.command && e.command.input) || {};
  return { ...e, secret: true, command: { ...e.command, input: { ...input, text: hiddenText(input.text) } } };
}
