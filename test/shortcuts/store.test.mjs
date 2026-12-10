// Store: validation, create, update, delete, tolerant reads, import.
import { ok, section, done } from "../_harness.mjs";
import { mockChrome } from "../_mock-chrome.mjs";
import {
  makeStore,
  validateShortcut,
  normalizeShortcut,
  readList,
  prepareImport,
  newShortcutId,
  STORE_KEY
} from "../../extension/familiar/shortcuts/store.js";

const chrome = mockChrome();
let clock = 1000;
const store = makeStore({ area: chrome.storage.local, now: () => clock });

const base = { command: "summarize", description: "Sum up", prompt: "Summarize the page", steps: null, inputs: [], url: null, schedule: null, source: "manual" };

section("validateShortcut");
ok(validateShortcut(base).length === 0, "a plain prompt shortcut is valid");
ok(validateShortcut({ ...base, command: "Bad Command!" }).some((p) => /command must be/.test(p)), "a bad command is refused");
ok(validateShortcut({ ...base, command: "/summarize" }).some((p) => /command must be/.test(p)), "a leading slash is refused by the pure check");
ok(validateShortcut({ ...base, command: "a".repeat(41) }).length > 0, "a 41-character command is refused");
ok(
  validateShortcut({ ...base, id: "sc_new00000" }, [{ id: "sc_other000", command: "summarize" }]).some((p) => /already used/.test(p)),
  "a duplicate command is refused"
);
ok(validateShortcut({ ...base, id: "sc_same0000" }, [{ id: "sc_same0000", command: "summarize" }]).length === 0, "the same shortcut keeps its own command");
ok(validateShortcut({ ...base, prompt: "", steps: null }).some((p) => /prompt or at least one step/.test(p)), "neither prompt nor steps is refused");
ok(validateShortcut({ ...base, prompt: "", steps: [] }).some((p) => /prompt or at least one step/.test(p)), "an empty step list counts as no steps");
ok(validateShortcut({ ...base, url: "file:///etc/passwd" }).some((p) => /http/.test(p)), "a file: url is refused");
ok(validateShortcut({ ...base, url: "javascript:alert(1)" }).some((p) => /http/.test(p)), "a javascript: url is refused");
ok(validateShortcut({ ...base, url: "https://example.com/" }).length === 0, "an https url is accepted");
ok(validateShortcut({ ...base, steps: [{ name: "navigate", input: "x" }] }).some((p) => /input must be an object/.test(p)), "a step input that is not an object is refused");
ok(validateShortcut({ ...base, inputs: [{ name: "tabId" }] }).some((p) => /automatically/.test(p)), "tabId cannot be declared as an input");
ok(validateShortcut({ ...base, inputs: [{ name: "a" }, { name: "a" }] }).some((p) => /twice/.test(p)), "duplicate input names are refused");
ok(validateShortcut({ ...base, schedule: { kind: "daily", time: "25:00", enabled: true } }).some((p) => /schedule: time/.test(p)), "a bad schedule is refused");
ok(validateShortcut({ ...base, source: "evil" }).some((p) => /source/.test(p)), "an unknown source is refused");

section("newShortcutId");
const id = newShortcutId();
ok(/^sc_[a-z0-9]{8}$/.test(id), `ids are sc_ + 8 base36 characters (${id})`);

section("create, update, delete");
const created = await store.saveShortcut({ ...base });
ok(created.ok && created.created, "saveShortcut creates");
const sc = created.shortcut;
ok(/^sc_[a-z0-9]{8}$/.test(sc.id), "a new shortcut gets an id");
ok(sc.createdAt === 1000 && sc.updatedAt === 1000, "timestamps are set");
const stored = chrome.storage.local._data[STORE_KEY];
ok(stored.version === 1 && Array.isArray(stored.shortcuts) && stored.shortcuts.length === 1, "stored as { version: 1, shortcuts: [...] }");
const keys = Object.keys(stored.shortcuts[0]).sort().join(",");
ok(
  keys === "command,createdAt,description,id,inputs,isWorkflow,prompt,schedule,source,steps,updatedAt,url",
  `the stored shape is exactly the contract (${keys})`
);
const dup = await store.saveShortcut({ ...base, description: "other" });
ok(!dup.ok && dup.problems.some((p) => /already used/.test(p)), "a second shortcut with the same command is refused");
const slash = await store.saveShortcut({ ...base, command: "/Other" });
ok(slash.ok && slash.shortcut.command === "other", "a leading slash and capitals are cleaned on save");
clock = 2000;
const updated = await store.saveShortcut({ id: sc.id, description: "Changed", steps: [{ name: "get_page_text", input: {} }] });
ok(updated.ok && !updated.created, "saveShortcut with a stored id updates");
ok(updated.shortcut.createdAt === 1000 && updated.shortcut.updatedAt === 2000, "update keeps createdAt and moves updatedAt");
ok(updated.shortcut.command === "summarize" && updated.shortcut.prompt === "Summarize the page", "fields not sent are kept");
ok(updated.shortcut.isWorkflow === true, "a shortcut with steps is a workflow");
ok((await store.getShortcut("summarize")).id === sc.id, "getShortcut by command");
ok((await store.getShortcut("/summarize")).id === sc.id, "getShortcut by command with a slash");
ok((await store.getShortcut(sc.id)).command === "summarize", "getShortcut by id");
ok((await store.getShortcut("nope")) === null, "getShortcut of an unknown one is null");
ok((await store.deleteShortcut(sc.id)) === true, "deleteShortcut removes it");
ok((await store.listShortcuts()).length === 1, "one shortcut left");
ok((await store.deleteShortcut("nope")) === false, "deleting an unknown one says false");

section("tolerant reads");
await chrome.storage.local.set({ [STORE_KEY]: { version: 1, shortcuts: [{ command: "partial", prompt: "x" }, "junk", null, { id: "sc_abcdefgh", command: "/Steps", steps: [{ name: "navigate" }], source: "weird" }] } });
const list = await store.listShortcuts();
ok(list.length === 2, "entries that are not objects are skipped");
const p = list[0];
ok(/^sc_/.test(p.id) && p.description === "" && Array.isArray(p.inputs) && p.steps === null && p.schedule === null && p.url === null && p.source === "manual", "a partial entry gets defaults");
ok(list[0].id === (await store.listShortcuts())[0].id, "a derived id is stable across reads");
ok(list[1].command === "steps" && list[1].steps[0].input && list[1].isWorkflow && list[1].source === "manual", "a sloppy entry is cleaned");
ok(readList(undefined).length === 0 && readList("x").length === 0 && readList({ shortcuts: "no" }).length === 0, "garbage in storage reads as an empty list");
ok(normalizeShortcut(42) === null, "normalize of a non-object is null");
await chrome.storage.local.set({ [STORE_KEY]: "corrupt" });
ok((await store.listShortcuts()).length === 0, "a corrupt key reads as empty, no throw");

section("prepareImport");
const existing = [{ id: "sc_exist000", command: "taken" }];
const imp = prepareImport(
  {
    version: 1,
    shortcuts: [
      { command: "daily-news", description: "News", prompt: "Read news", schedule: { kind: "daily", time: "08:00", enabled: true } },
      { command: "taken", description: "dup", prompt: "x" },
      { command: "nothing", description: "empty" },
      { command: "badurl", description: "x", prompt: "y", url: "ftp://x" }
    ]
  },
  existing,
  { now: 5 }
);
ok(imp.accepted.length === 1 && imp.accepted[0].command === "daily-news", "only the valid entry is accepted");
ok(imp.accepted[0].schedule.enabled === false, "an imported schedule arrives switched off");
ok(imp.notes.some((n) => /switched off/.test(n)), "with a note to switch it on");
ok(imp.rejected.length === 3, "duplicate, empty and bad-url entries are rejected with reasons");
ok(prepareImport("nonsense").rejected.length === 1, "a file without a list is rejected");

done();
