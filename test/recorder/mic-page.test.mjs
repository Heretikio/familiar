// recorder/mic.html: the microphone request a person can see. "Allow
// microphone" calls getUserMedia (Chrome's real prompt) and answers the
// worker; "Record without narration" answers no.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";
import { mockChrome } from "../_mock-chrome.mjs";
import { fakeDocument } from "../panel/_fake-dom.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const html = fs.readFileSync(path.join(ROOT, "extension/recorder/mic.html"), "utf-8");
const chrome = mockChrome({});
globalThis.chrome = chrome;
const sent = [];
chrome.runtime.sendMessage = async (m) => (sent.push(m), { ok: true });
globalThis.document = fakeDocument(html);
let closed = 0;
globalThis.window = { close: () => closed++ };
globalThis.location = { hash: "#mic=mic_abc" };

section("the page");
ok(/Familiar wants your microphone to record your narration/.test(html), "says in one line what it is for");
ok(/<script type="module" src="mic\.js"><\/script>/.test(html) && !/<script(?![^>]*\bsrc=)[^>]*>/.test(html) && !/\son[a-z]+\s*=/.test(html), "no inline script or handlers");

const { allow, skip } = await import("../../extension/recorder/mic.js");

section("Allow microphone: Chrome's prompt, then the answer");
let asked = 0;
await allow({ getUserMedia: async () => (asked++, { getTracks: () => [{ stop() {} }] }) });
ok(asked === 1 && sent.at(-1).familiar === "recorder:mic_answer" && sent.at(-1).requestId === "mic_abc" && sent.at(-1).granted === true, "getUserMedia was called here, and granted is reported");
await allow({ getUserMedia: async () => { const e = new Error("no"); e.name = "NotAllowedError"; throw e; } });
ok(sent.at(-1).granted === false && sent.at(-1).reason === "microphone access was not allowed", "refused in Chrome's prompt: reported with the reason");
await allow({ getUserMedia: async () => { const e = new Error("none"); e.name = "NotFoundError"; throw e; } });
ok(sent.at(-1).granted === false && sent.at(-1).reason === "no microphone found", "no microphone: reported");

section("Record without narration");
await skip();
ok(sent.at(-1).granted === false && sent.at(-1).reason === "you chose to record without narration" && closed >= 1, "answers no and closes the window");

done();
process.exit(process.exitCode || 0);
