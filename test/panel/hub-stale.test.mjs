// The settings overview shows one line when the worker runs older code than
// the files on disk (noted by the worker in storage.session).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ok, section, done } from "../_harness.mjs";
import { mockChrome } from "../_mock-chrome.mjs";
import { fakeDocument } from "./_fake-dom.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const chrome = mockChrome({});
globalThis.chrome = chrome;
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => "" });
globalThis.document = fakeDocument(fs.readFileSync(path.join(ROOT, "extension/settings/index.html"), "utf-8"));
globalThis.window = {};

const { showStale, STALE_KEY } = await import("../../extension/settings/hub.js");
const box = () => document.getElementById("staleNote");

section("nothing noted: no line");
ok((await showStale()) === false && box().hidden === true, "hidden");

section("the worker noted stale code");
await chrome.storage.session.set({ [STALE_KEY]: { build: "aaaaaaaaaaaa", onDisk: "bbbbbbbbbbbb", at: 1 } });
ok((await showStale()) === true && box().hidden === false, "shown");
ok(/running older code \(build aaaaaaaaaaaa, files are bbbbbbbbbbbb\)/.test(box().textContent) && /reload arrow on the Familiar card/.test(box().textContent) && /Restarting the browser is not enough\./.test(box().textContent), `says what to do (${box().textContent})`);
ok(STALE_KEY === "familiar_build_stale", "the key the worker writes");

done();
