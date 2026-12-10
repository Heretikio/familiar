// Final review: bugs found by reading and probing the merged branch, each
// pinned by a check through the REAL service worker (chrome mock only).
//   1. the built-in screenshot follows the page's scroll position, like the
//      scaled screenshot, zoom and GIF frames (one setting flips them all);
//   2. a tabId that is not a whole number never reaches a handler;
//   3. inherited property names ("constructor") are not tools;
//   4. a tab group the person named "MCP notes" is theirs, not Familiar's.
import { ok, section, done } from "../_harness.mjs";
import { bootWorker } from "../_worker.mjs";
import { isMcpTitle } from "../../extension/familiar/sessions/groups.js";

let viewport = "[1280,800,2,0,0]";
const w = await bootWorker({
  tabs: [
    { id: 1, windowId: 1, url: "https://a.test/", title: "A", groupId: 10 },
    { id: 7, windowId: 1, url: "https://notes.test/", title: "My notes", groupId: 20 }
  ],
  groups: [
    { id: 20, title: "MCP notes" },
    { id: 10, title: "MCP" }
  ],
  cdp: (tabId, method, params) => {
    if (method === "Runtime.evaluate" && /innerWidth/.test(params.expression || "")) return { result: { type: "string", value: viewport } };
    if (method === "Page.captureScreenshot") return { data: "/9j/AAAA" };
    return {};
  },
  onTabMessage: () => ({ result: { hit: { tag: "div", text: "x", attrs: {} } } })
});
const text = (r) => (r && r.content ? r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n") : JSON.stringify(r));
const captures = () => w.chrome._calls.filter((c) => c.name === "debugger.sendCommand" && c.args[1] === "Page.captureScreenshot").map((c) => c.args[2]);
const inputEvents = () => w.chrome._calls.filter((c) => c.name === "debugger.sendCommand" && /^Input\./.test(c.args[1]));

section("screenshots of a scrolled page");
viewport = "[1280,800,2,40,1500]";
w.chrome._reset();
let r = await w.request("computer", { action: "screenshot", tabId: 1 });
let cap = captures();
ok(cap.length === 1 && cap[0].clip.x === 40 && cap[0].clip.y === 1500, `the full-size screenshot clips at the scroll position (${cap[0] && cap[0].clip.x},${cap[0] && cap[0].clip.y})`);
ok(cap[0].clip.width === 1280 && cap[0].clip.height === 800 && cap[0].clip.scale === 0.5, "viewport size and 1/dpr scale as before");
w.chrome._reset();
r = await w.request("computer", { action: "screenshot", tabId: 1, scale: 0.5 });
cap = captures();
ok(cap.length === 1 && cap[0].clip.x === 40 && cap[0].clip.y === 1500, "the scaled screenshot agrees with it");
viewport = "[1280,800,2]";
w.chrome._reset();
r = await w.request("computer", { action: "screenshot", tabId: 1 });
cap = captures();
ok(cap.length === 1 && cap[0].clip.x === 0 && cap[0].clip.y === 0, "a page that reports no scroll position is captured from 0,0");

section("screenshot_scroll_offset false: every capture path goes back to 0,0");
viewport = "[1280,800,2,40,1500]";
r = await w.request("set_config", { key: "screenshot_scroll_offset", value: false });
ok(/^Set screenshot_scroll_offset=false/.test(text(r)), "the setting is accepted");
w.chrome._reset();
await w.request("computer", { action: "screenshot", tabId: 1 });
await w.request("computer", { action: "screenshot", tabId: 1, scale: 0.5 });
await w.request("computer", { action: "zoom", tabId: 1, region: [100, 200, 420, 400] });
cap = captures();
ok(cap.length === 3 && cap[0].clip.x === 0 && cap[0].clip.y === 0, "built-in screenshot at 0,0");
ok(cap[1].clip.x === 0 && cap[1].clip.y === 0, "scaled screenshot at 0,0");
ok(cap[2].clip.x === 100 && cap[2].clip.y === 200, "zoom region without the scroll offset");
await w.request("set_config", { key: "screenshot_scroll_offset", value: null });

section("a tabId that is not a whole number");
for (const bad of [[1], true, { valueOf: 1 }, 1.5, "abc", ""]) {
  w.chrome._reset();
  r = await w.request("browser_batch", { actions: [{ name: "computer", input: { action: "left_click", tabId: bad, coordinate: [5, 5] } }] });
  ok(/Error \[invalid_args\]: tabId must be a whole number/.test(text(r)) && inputEvents().length === 0, `tabId ${JSON.stringify(bad)} is refused in a batch, nothing is clicked`);
}
w.chrome._reset();
r = await w.request("browser_batch", { actions: [{ name: "computer", input: { action: "left_click", tabId: "1", coordinate: [5, 5] } }] });
ok(/Batch finished: 1 of 1/.test(text(r)) && inputEvents().length > 0, 'a numeric string ("1") still works');
w.chrome._reset();
r = await w.request("computer", { action: "left_click", tabId: 1, coordinate: [5, 5] });
ok(/Clicked at \(5, 5\)/.test(text(r)), "a plain numeric tabId is untouched");
r = await w.request("tabs_context_mcp", {});
ok(/"availableTabs"/.test(text(r)), "a call that names no tab is untouched");

section("inherited property names are not tools");
for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
  r = await w.request(name, { a: 1 });
  ok(r && r.error === `Unknown tool: ${name}`, `${name} over the bridge: unknown tool`);
  r = await w.request("browser_batch", { actions: [{ name, input: {} }] });
  ok(/Error \[unknown_tool\]/.test(text(r)), `${name} inside browser_batch: unknown tool`);
}
r = await w.request("debug", {});
ok(/^Familiar debug/.test(text(r)), "debug still reports after those calls");

section("the person's own tab group that merely starts with MCP");
ok(isMcpTitle("MCP") && isMcpTitle("MCP 2") && isMcpTitle("MCP: pi") && isMcpTitle("MCP: pi (ended)") && isMcpTitle("MCP (ended)") && isMcpTitle("MCP 3 (ended)"), "Familiar's own titles");
ok(!isMcpTitle("MCP notes") && !isMcpTitle("MCP servers") && !isMcpTitle("MCPX") && !isMcpTitle("MCP ") && !isMcpTitle("Shopping"), "not a person's own group");
w.chrome._reset();
r = await w.request("get_page_text", { tabId: 7 });
ok(text(r) === "Tab 7 is not in the MCP group.", "a tab in 'MCP notes' cannot be read");
r = await w.request("computer", { action: "left_click", tabId: 7, coordinate: [5, 5] });
ok(text(r) === "Tab 7 is not in the MCP group." && inputEvents().length === 0, "nor clicked");
r = await w.request("tabs_context_mcp", {}, { session: "another-session" });
ok(!/"tabId":7\b/.test(text(r)), "and a session without a group does not claim it");
ok(w.chrome._state.groups.get(20).title === "MCP notes", "its title is left alone");

done();
process.exit(process.exitCode || 0);
