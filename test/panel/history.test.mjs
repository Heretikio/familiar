// Context budget, saved form, conversation and shortcut storage.
import { ok, section, done } from "../_harness.mjs";
import { mockChrome } from "../_mock-chrome.mjs";
import { blockNetwork } from "./_util.mjs";
import {
  fitHistory,
  budgetTokens,
  maxCharsFor,
  estimateTokens,
  limitImages,
  toSavedForm,
  toWire,
  SAVED_RESULT_MAX,
  SAVED_CONVERSATION_MAX
} from "../../extension/sidepanel/history.js";
import {
  saveConversation,
  loadConversations,
  clearConversations,
  saveAsShortcut,
  loadShortcuts,
  commandFrom,
  substituteInputs,
  filterShortcuts,
  newShortcutId,
  PANEL_KEY,
  SHORTCUTS_KEY,
  COMMAND_RE
} from "../../extension/sidepanel/store.js";

blockNetwork();

const sys = { role: "system", content: "SYSTEM PROMPT" };
const first = { role: "user", content: "FIRST USER MESSAGE" };
const asst = (id, name) => ({ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] });
const res = (id, name, chars) => ({ role: "tool", tool_call_id: id, content: "r".repeat(chars), _tool: name });
const img = (name, data = "AAAA") => ({ role: "user", content: [{ type: "text", text: "Screenshot:" }, { type: "image_url", image_url: { url: `data:image/jpeg;base64,${data}` } }], _image: true, _tool: name });

section("budget numbers");
ok(budgetTokens({ contextTokens: 32768, maxTokens: 2048 }) === 22528, "75% of the window minus the reply");
ok(maxCharsFor({ contextTokens: 32768 }) === Math.floor(32768 * 0.2 * 3.5), "max_chars is 20% of the window");
ok(estimateTokens([{ role: "user", content: "x".repeat(350) }]) === 104, "chars / 3.5 plus a small overhead per message");

section("under budget: nothing changes");
{
  const msgs = [sys, first, asst("a", "find"), res("a", "find", 100), { role: "assistant", content: "done" }];
  const r = fitHistory(msgs, { contextTokens: 32768, maxTokens: 2048 });
  ok(r.steps.length === 0 && JSON.stringify(r.messages) === JSON.stringify(msgs), "same messages, no steps");
}

const cfg = { contextTokens: 8192, maxTokens: 1024 }; // budget 5120 tokens, about 17900 chars

section("step 1: old tool results replaced, the 2 newest kept");
{
  const msgs = [sys, first];
  for (let i = 0; i < 5; i++) msgs.push(asst(`t${i}`, "get_text"), res(`t${i}`, "get_text", 5000));
  const r = fitHistory(msgs, cfg);
  ok(r.steps[0] === "tool_results" && r.steps.length === 1, `only step 1 was needed (${r.steps})`);
  const results = r.messages.filter((m) => m.role === "tool");
  ok(results.slice(0, 3).every((m) => m.content === "[earlier get_text result removed to save context]"), "the 3 older results replaced");
  ok(results.slice(3).every((m) => m.content.length === 5000), "the 2 newest intact");
  ok(r.tokens <= r.budget, "fits");
}
{
  const msgs = [sys, first, { role: "assistant", content: '<tool_call>{"name":"find"}</tool_call>' }, { role: "user", content: "Tool result (find):\n" + "z".repeat(12000), _tool: "find" }];
  for (let i = 0; i < 2; i++) msgs.push({ role: "assistant", content: "c" }, { role: "user", content: "Tool result (find):\n" + "z".repeat(4000), _tool: "find" });
  const r = fitHistory(msgs, cfg);
  ok(r.messages[3].content === "Tool result (find):\n[earlier find result removed to save context]", "JSON-mode results are replaced too, keeping their prefix");
}

section("step 2: old images dropped");
{
  const msgs = [sys, first, asst("a", "screenshot"), res("a", "screenshot", 10), img("screenshot", "OLD"), asst("b", "screenshot"), res("b", "screenshot", 10), img("screenshot", "NEW"), { role: "user", content: "y".repeat(14000) }];
  const r = fitHistory(msgs, { contextTokens: 8192, maxTokens: 1024 });
  ok(r.steps.includes("images") && !r.steps.includes("exchanges"), `images dropped before exchanges (${r.steps})`);
  const s = JSON.stringify(r.messages);
  ok(!s.includes("OLD") && s.includes("NEW"), "the older image goes, the newest stays");
}
{
  const many = [first, img("s", "I1"), img("s", "I2"), img("s", "I3")];
  const s = JSON.stringify(limitImages(many, 2));
  ok(!s.includes("I1") && s.includes("I2") && s.includes("I3"), "limitImages keeps the 2 newest");
}

section("step 3: oldest exchanges dropped, system, first user and last 4 kept");
{
  const msgs = [sys, first];
  for (let i = 0; i < 8; i++) msgs.push({ role: "user", content: `question ${i} ` + "q".repeat(2500) }, { role: "assistant", content: `answer ${i} ` + "a".repeat(2500) });
  const r = fitHistory(msgs, cfg);
  ok(r.steps.includes("exchanges"), `exchanges dropped (${r.steps})`);
  ok(r.messages[0] === sys || r.messages[0].content === "SYSTEM PROMPT", "system prompt survives");
  ok(r.messages[1].content === "FIRST USER MESSAGE", "first user message survives");
  const tail = r.messages.slice(-4).map((m) => m.content.split(" ").slice(0, 2).join(" "));
  ok(tail.join("|") === "question 6|answer 6|question 7|answer 7", `the last 4 messages survive (${tail.join("|")})`);
  ok(!r.messages.some((m) => /^question 0 /.test(m.content)), "the oldest exchange is gone");
  ok(r.tokens <= r.budget, "fits");
}
{
  // A tool call and its result are dropped together, never split.
  const msgs = [sys, first];
  for (let i = 0; i < 6; i++) msgs.push(asst(`k${i}`, "find"), res(`k${i}`, "find", 200), { role: "assistant", content: "p".repeat(4000) });
  const r = fitHistory(msgs, cfg);
  const ids = new Set(r.messages.filter((m) => m.tool_calls).map((m) => m.tool_calls[0].id));
  const answered = r.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
  ok(answered.every((id) => ids.has(id)) && [...ids].every((id) => answered.includes(id)), "no orphan tool message and no unanswered call");
}

section("step 4: a single huge message is cut");
{
  const msgs = [sys, first, { role: "user", content: "h".repeat(100000) }];
  const r = fitHistory(msgs, cfg);
  ok(r.steps.includes("cut") && r.tokens <= r.budget && r.messages[1].content === "FIRST USER MESSAGE", "cut to fit, first message intact");
}

section("toWire strips panel fields");
ok(JSON.stringify(toWire([res("a", "find", 3)])) === JSON.stringify([{ role: "tool", tool_call_id: "a", content: "rrr" }]), "no _tool on the wire");

{
  const merged = toWire([first, { role: "user", content: "second" }, { role: "assistant", content: "a" }]);
  ok(merged.length === 2 && merged[0].role === "user" && merged[0].content === "FIRST USER MESSAGE\n\nsecond", "two user messages in a row are sent as one");
  const withImg = toWire([{ role: "user", content: "Tool result (screenshot):\nCaptured", _tool: "screenshot" }, img("screenshot", "PIC")]);
  ok(withImg.length === 1 && Array.isArray(withImg[0].content) && withImg[0].content[0].text.startsWith("Tool result") && withImg[0].content.some((p) => p.type === "image_url"), "text and image parts merge into one content list");
  const native = [first, asst("a", "find"), res("a", "find", 3)];
  ok(JSON.stringify(toWire(native)) === JSON.stringify(toWire(native, { flattenTools: false })) && toWire(native)[2].role === "tool", "native messages are untouched by default");
  const flat = toWire(native, { flattenTools: true });
  ok(flat.length === 3 && flat[1].role === "assistant" && !flat[1].tool_calls && /<tool_call>\{"name": "find"/.test(flat[1].content) && flat[2].role === "user" && flat[2].content === "Tool result (find):\nrrr", "flattenTools rewrites tool calls and results as text");
  const before = JSON.stringify(native);
  toWire(native, { flattenTools: true });
  toWire([first, { role: "user", content: "x" }]);
  ok(JSON.stringify(native) === before && first.content === "FIRST USER MESSAGE", "toWire does not change the history it is given");
}

section("saved form");
{
  const msgs = [sys, first, asst("a", "get_text"), res("a", "get_text", 9000), img("screenshot", "SECRETIMAGE"), { role: "assistant", content: "done" }];
  const saved = toSavedForm(msgs);
  ok(!saved.some((m) => m.role === "system"), "system prompt not saved");
  ok(!JSON.stringify(saved).includes("SECRETIMAGE") && !JSON.stringify(saved).includes("image_url"), "images removed");
  const tr = saved.find((m) => m.role === "tool");
  ok(tr.content.length <= SAVED_RESULT_MAX + 10 && tr.tool_call_id === "a", "tool result cut to 2000 characters");
  const big = [first];
  for (let i = 0; i < 400; i++) big.push({ role: "user", content: `m${i} ` + "w".repeat(1500) }, { role: "assistant", content: "ok" });
  const savedBig = toSavedForm(big);
  ok(JSON.stringify(savedBig).length <= SAVED_CONVERSATION_MAX, "conversation cut to 200 KB");
  ok(savedBig[0].content === "FIRST USER MESSAGE" && /^m399 /.test(savedBig.at(-2).content), "first message and newest kept");
  const huge = toSavedForm([first, { role: "assistant", content: "x".repeat(500000) }]);
  ok(JSON.stringify(huge).length <= SAVED_CONVERSATION_MAX, "even one enormous message is cut");
}

section("conversations in familiar_panel_v1");
{
  const chrome = mockChrome();
  const area = chrome.storage.local;
  for (let i = 0; i < 25; i++) await saveConversation(area, { id: `c${i}`, createdAt: i, messages: [{ role: "user", content: `hello ${i}` }] }, { now: 1000 + i });
  const list = await loadConversations(area);
  ok(list.length === 20 && list[0].id === "c24" && list[19].id === "c5", "the last 20, newest first");
  ok(list[0].title === "hello 24" && area._data[PANEL_KEY].version === 1, "title from the first message, versioned");
  await saveConversation(area, { id: "c10", messages: [{ role: "user", content: "updated" }] });
  const list2 = await loadConversations(area);
  ok(list2[0].id === "c10" && list2.filter((c) => c.id === "c10").length === 1, "saving again replaces and moves to the top");
  const off = await saveConversation(area, { id: "nope", messages: [first] }, { saveHistory: false });
  ok(off === false && !(await loadConversations(area)).some((c) => c.id === "nope"), "nothing saved with saveHistory off");
  await clearConversations(area);
  ok((await loadConversations(area)).length === 0 && area._data[PANEL_KEY] === undefined, "Clear history removes everything");
}

section("save as shortcut keeps the shared shape");
{
  const chrome = mockChrome({ local: { [SHORTCUTS_KEY]: { version: 1, shortcuts: [{ id: "sc_existing", command: "summarize-this-page", prompt: "p", inputs: [] }] } } });
  const area = chrome.storage.local;
  const r = await saveAsShortcut(area, "Summarize this page for {{audience}}", { now: 5, random: () => 0.5 });
  const sc = r.shortcut;
  ok(/^sc_[0-9a-z]{8}$/.test(sc.id), `id is sc_ + 8 base36 (${sc.id})`);
  ok(sc.command === "summarize-this-page-for" && COMMAND_RE.test(sc.command), `command from the first words (${sc.command})`);
  const keys = Object.keys(sc).sort().join(",");
  ok(keys === "command,createdAt,description,id,inputs,isWorkflow,prompt,schedule,source,steps,updatedAt,url", `exact shape (${keys})`);
  ok(sc.source === "manual" && sc.schedule === null && sc.steps === null && sc.isWorkflow === false && sc.url === null && sc.createdAt === 5, "manual, no schedule, no steps");
  ok(sc.inputs.length === 1 && sc.inputs[0].name === "audience" && "description" in sc.inputs[0] && "default" in sc.inputs[0], "inputs found from {{name}}");
  const again = await saveAsShortcut(area, "Summarize this page for {{audience}}");
  ok(again.shortcut.command === "summarize-this-page-for-2", "the command is made unique");
  const all = await loadShortcuts(area);
  ok(all.length === 3 && area._data[SHORTCUTS_KEY].version === 1, "appended to the existing list");
  ok((await saveAsShortcut(area, "   ")).error, "an empty message is refused");
}
ok(commandFrom("!!!", []) === "shortcut" && commandFrom("Hello World", ["hello-world"]) === "hello-world-2", "command fallbacks");
ok(/^sc_[0-9a-z]{8}$/.test(newShortcutId()), "random ids are well formed");
ok(substituteInputs("Hi {{name}}, {{ x }} {{missing}}", { name: "Bo" }, [{ name: "x", default: "dflt" }]) === "Hi Bo, dflt {{missing}}", "inputs substituted, defaults applied, unknown left");
{
  const list = [{ id: "1", command: "summarize", description: "Sum it", prompt: "p" }, { id: "2", command: "translate", description: "To French", prompt: "q" }, { id: "3", command: "steps-only", prompt: "" }];
  ok(filterShortcuts(list, "").length === 2, "steps-only shortcuts (no prompt) are not offered in the chat");
  ok(filterShortcuts(list, "tr")[0].command === "translate" && filterShortcuts(list, "french")[0].command === "translate", "filter by command prefix or description");
}

done();
