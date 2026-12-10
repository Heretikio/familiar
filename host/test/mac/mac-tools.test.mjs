// host/tools/mac.js: computer input "os", browser_ui, browser_status's
// Familiar for Mac line and the native_dialog error, with a fake extension
// (ctx.callExtension), a fake helper and a fake Familiar for Mac app socket.

import path from "node:path";
import { z } from "zod";
import { ok, section, finish, makeFakeHelper, newSock, fakeApp, SCRATCH } from "./_fake-mac.mjs";

const HELPER = makeFakeHelper();
const SOCK = newSock();
process.env.FAMILIAR_MAC_HELPER = HELPER;
process.env.FAMILIAR_MAC_SOCK = SOCK;
delete process.env.FAMILIAR_SESSION_NAME;

const mac = await import("../../tools/mac.js");

const FACTS = {
  browser: { name: "Chrome", displayName: "Work", deviceId: "dev-1", extensionVersion: "1.2.3" },
  window: { windowId: 1, bounds: { left: 0, top: 25, width: 1440, height: 875 }, focused: true, state: "normal", title: "A page", url: "https://a.test/" },
  tab: { tabId: 5, title: "A page", url: "https://a.test/", active: true, familiar: true, inSession: true, zoom: 1.25 }
};
const asText = (v) => ({ content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v) }] });
const textOf = (r) => (r && r.content && r.content.map((c) => c.text).join("\n")) || "";

/** A fake ctx whose extension answers from `answers` (tool name -> result or fn(args)). */
function makeCtx(answers = {}) {
  const calls = [];
  return {
    calls,
    session: "browser-session-7",
    signal: null,
    textResult: asText,
    async callExtension(name, args) {
      calls.push({ name, args });
      const a = answers[name];
      if (typeof a === "function") return a(args);
      if (a) return a;
      return asText(`${name} ok`);
    }
  };
}

let appAnswers = {};
const app = await fakeApp(SOCK, (method, params) => {
  const key = method === "tools/call" ? `tools/call ${params.name}` : method;
  const a = appAnswers[key];
  if (typeof a === "function") return a(params);
  if (a) return a;
  return { error: { code: -32601, message: `method "${method}" is not supported` } };
});
const lastReq = (key) => [...app.requests].reverse().find((r) => (r.method === "tools/call" ? `tools/call ${r.params.name}` : r.method) === key);

section("computer without input \"os\" is the browser's own computer");
{
  const ctx = makeCtx();
  const r = await mac.localTools.computer({ action: "screenshot", tabId: 5, input: "browser" }, ctx);
  ok(textOf(r) === "computer ok" && ctx.calls.length === 1 && ctx.calls[0].name === "computer", "forwarded to the extension");
  ok(!Object.hasOwn(ctx.calls[0].args, "input") && ctx.calls[0].args.action === "screenshot", "without the input key");
  const plain = await mac.localTools.computer({ action: "left_click", tabId: 5, coordinate: [1, 2] }, makeCtx());
  ok(textOf(plain) === "computer ok", "no input at all: forwarded");
  const bad = await mac.localTools.computer({ action: "left_click", tabId: 5, input: "hid" }, makeCtx());
  ok(/^Error \[invalid_args\]: input must be "browser" or "os"/.test(textOf(bad)), "any other input: invalid_args");
  ok(app.requests.length === 0, "Familiar for Mac was not involved");
}

section("computer input \"os\": checked by the extension, then sent to Familiar for Mac");
{
  appAnswers["familiar/browser/input"] = { content: [{ type: "text", text: "Clicked at (912, 448) in Chrome. Verdict: verified." }] };
  const ctx = makeCtx({ os_input_target: asText(FACTS) });
  const r = await mac.localTools.computer({ action: "left_click", tabId: 5, coordinate: [100, 200], modifiers: "shift", input: "os" }, ctx);
  ok(/^Clicked at \(912, 448\)/.test(textOf(r)), `Familiar for Mac's answer is the result (${textOf(r).slice(0, 80)})`);
  ok(ctx.calls.length === 1 && ctx.calls[0].name === "os_input_target", "the extension is asked first, through os_input_target");
  const c = ctx.calls[0].args;
  ok(c.tabId === 5 && c.action === "left_click" && c.coordinate.join(",") === "100,200" && !Object.hasOwn(c, "input"), "with the tab, action and point (so the permissions gate sees a click there)");
  const q = lastReq("familiar/browser/input");
  ok(q && q.params.action === "left_click" && q.params.coordinate.join(",") === "100,200" && q.params.modifiers === "shift", "familiar/browser/input carries the action, viewport point and modifiers");
  ok(q.params.tab.zoom === 1.25 && q.params.window.bounds.top === 25 && q.params.browser.name === "Chrome", "and the facts Familiar for Mac matches the window by (zoom, bounds, browser)");
  ok(app.hellos.length === 1 && app.hellos[0].env.FAMILIAR_SESSION === "browser-session-7", "one Familiar for Mac session, with this server's session id");

  const typed = await mac.localTools.computer({ action: "type", tabId: 5, text: "hello", input: "os" }, makeCtx({ os_input_target: asText(FACTS) }));
  ok(/^Clicked/.test(textOf(typed)) && lastReq("familiar/browser/input").params.text === "hello" && !lastReq("familiar/browser/input").params.coordinate, "type sends text, no point");
  await mac.localTools.computer({ action: "scroll", tabId: 5, coordinate: [5, 5], input: "os" }, makeCtx({ os_input_target: asText(FACTS) }));
  const sc = lastReq("familiar/browser/input").params;
  ok(sc.scroll_direction === "down" && sc.scroll_amount === 3, "scroll defaults: down, 3");

  const refused = await mac.localTools.computer(
    { action: "left_click", tabId: 6, coordinate: [1, 1], input: "os" },
    makeCtx({ os_input_target: { content: [{ type: "text", text: "Error [tab_not_shown]: Tab 6 is not the tab its window shows." }], isError: true } })
  );
  const before = app.requests.length;
  ok(/^Error \[tab_not_shown\]/.test(textOf(refused)) && app.requests.length === before, "an extension refusal comes back as is, nothing reaches Familiar for Mac");
  const perm = await mac.localTools.computer(
    { action: "left_click", tabId: 5, coordinate: [1, 1], input: "os" },
    makeCtx({ os_input_target: { content: [{ type: "text", text: "Error [permission_required]: Waiting for the user to approve left click on a.test in the browser." }], isError: true } })
  );
  ok(/^Error \[permission_required\]/.test(textOf(perm)), "so does a permission prompt");

  const refOnly = makeCtx();
  const noPoint = await mac.localTools.computer({ action: "left_click", tabId: 5, ref: "ref_3", input: "os" }, refOnly);
  ok(/^Error \[invalid_args\]: input "os" with left_click needs coordinate/.test(textOf(noPoint)) && refOnly.calls.length === 0, "a pointer action without coordinate: invalid_args, nothing asked");
  const shot = await mac.localTools.computer({ action: "screenshot", tabId: 5, input: "os" }, makeCtx());
  ok(/^Error \[invalid_args\]: input "os" works with left_click/.test(textOf(shot)), "screenshot is not an OS input action");
  const noText = await mac.localTools.computer({ action: "key", tabId: 5, input: "os" }, makeCtx());
  ok(/^Error \[invalid_args\]: input "os" with key needs text/.test(textOf(noText)), "key without text: invalid_args");
}

section("computer input \"os\": the browser input's checks do not run, and the result says so");
{
  appAnswers["familiar/browser/input"] = (p) => ({ content: [{ type: "text", text: `${p.action} sent as OS input. Verdict: verified.` }] });
  const blocks = (r) => r.content.map((c) => c.text);

  const click = await mac.localTools.computer({ action: "left_click", tabId: 5, coordinate: [1, 2], input: "os" }, makeCtx({ os_input_target: asText(FACTS) }));
  ok(!click.isError && blocks(click)[0].startsWith("left_click sent") && /no Focus line: Familiar did not read what the click focused/.test(blocks(click).at(-1)), "a click: no Focus line, and a note saying none was read");
  ok(!/^Focus:/m.test(textOf(click)), "nothing that reads like the browser input's Focus line");

  const typed = await mac.localTools.computer({ action: "type", tabId: 5, text: "hello", input: "os" }, makeCtx({ os_input_target: asText(FACTS) }));
  ok(!/^(Typed|Inserted) /m.test(textOf(typed)), "type never claims the text landed (no Typed or Inserted line)");
  ok(/did not check what had focus before typing, nor read the field back/.test(blocks(typed).at(-1)) && /take a screenshot/.test(blocks(typed).at(-1)), "and says the focus check and read back did not run, with how to look");

  const enter = await mac.localTools.computer({ action: "key", tabId: 5, text: "Enter", input: "os" }, makeCtx({ os_input_target: asText(FACTS) }));
  ok(enter.content.length === 1, "an ordinary key: no note");
  const paste = await mac.localTools.computer({ action: "key", tabId: 5, text: "cmd+v", input: "os" }, makeCtx({ os_input_target: asText(FACTS) }));
  ok(/paste shortcut sent as real OS input pastes whatever the system clipboard holds/.test(blocks(paste).at(-1)), "a paste shortcut: the clipboard note, since a real paste really happens");
  ok(/paste/.test(mac.osClipboardNote("ctrl+shift+v")) && /paste/.test(mac.osClipboardNote("shift+Insert")) && /paste/.test(mac.osClipboardNote("v", "cmd")), "ctrl+shift+v, shift+Insert and v with modifiers cmd are pastes too");
  ok(/copy and cut/.test(mac.osClipboardNote("cmd+c")) && mac.osClipboardNote("a b c") === "", "copy gets its own note; plain letters none");

  const scroll = await mac.localTools.computer({ action: "scroll", tabId: 5, coordinate: [1, 2], input: "os" }, makeCtx({ os_input_target: asText(FACTS) }));
  ok(scroll.content.length === 1, "scroll: no note");

  // The extension's notes after the facts (a tab brought forward, tabs not put
  // back after a reload) reach the agent instead of going with the JSON.
  const forward = "(Tab 5 was in the background; Familiar made it the selected tab of its window first, without raising the window.)";
  const checked = { content: [{ type: "text", text: JSON.stringify(FACTS) }, { type: "text", text: forward }] };
  const fwd = await mac.localTools.computer({ action: "left_click", tabId: 5, coordinate: [1, 2], input: "os" }, makeCtx({ os_input_target: checked }));
  ok(blocks(fwd)[0].startsWith("left_click sent") && blocks(fwd).includes(forward), "a note from the check is passed on after Familiar for Mac's result");

  appAnswers["familiar/browser/input"] = { content: [{ type: "text", text: "Error [window_not_found]: no window." }], isError: true };
  const failed = await mac.localTools.computer({ action: "type", tabId: 5, text: "x", input: "os" }, makeCtx({ os_input_target: checked }));
  ok(failed.isError && blocks(failed).includes(forward) && !/did not check what had focus/.test(textOf(failed)), "a failure keeps the check's note but gets no OS input note");
  appAnswers["familiar/browser/input"] = { content: [{ type: "text", text: "Clicked at (912, 448) in Chrome. Verdict: verified." }] };
}

section("computer input \"os\" when Familiar for Mac cannot help");
{
  delete appAnswers["familiar/browser/input"];
  const old = await mac.localTools.computer({ action: "left_click", tabId: 5, coordinate: [1, 1], input: "os" }, makeCtx({ os_input_target: asText(FACTS) }));
  ok(/^Error \[mac_outdated\]: This Familiar for Mac does not answer familiar\/browser\/input yet/.test(textOf(old)) && /familiar-mac update/.test(textOf(old)), "an app without the method: mac_outdated with the update command");

  mac.closeMacLink();
  process.env.FAMILIAR_MAC_HELPER = path.join(SCRATCH, "not-installed");
  const ctx = makeCtx();
  const none = await mac.localTools.computer({ action: "left_click", tabId: 5, coordinate: [1, 1], input: "os" }, ctx);
  ok(/^Error \[mac_unavailable\]: Familiar for Mac is not installed or not running\./.test(textOf(none)) && /familiar-mac setup/.test(textOf(none)), `not installed: "${textOf(none).split("\n")[0]}"`);
  ok(ctx.calls.length === 0, "and the extension is not asked");

  process.env.FAMILIAR_MAC_HELPER = HELPER;
  process.env.FAMILIAR_MAC_SOCK = newSock(); // nothing listens there
  mac.closeMacLink();
  const down = await mac.localTools.computer({ action: "left_click", tabId: 5, coordinate: [1, 1], input: "os" }, makeCtx({ os_input_target: asText(FACTS) }));
  ok(/^Error \[mac_unavailable\]: Familiar for Mac is not installed or not running/.test(textOf(down)), `installed but not running: "${textOf(down).split("\n")[0]}"`);
  const downUi = await mac.localTools.browser_ui({ tabId: 5, action: "read" }, makeCtx({ os_input_target: asText(FACTS) }));
  ok(/^Error \[mac_unavailable\]: Familiar for Mac is not installed or not running/.test(textOf(downUi)), "browser_ui too");
  process.env.FAMILIAR_MAC_SOCK = SOCK;
  mac.closeMacLink();
}

section("browser_ui: the browser window that holds the tab, read and pressed through Familiar for Mac");
{
  appAnswers["familiar/browser/window"] = { window: "w5102", pid: 812, dialogs: [{ window: "w5103", role: "AXSheet", title: "Print" }] };
  appAnswers["tools/call mac_read"] = (p) => ({
    content: [{ type: "text", text: p.arguments.window === "w5102" ? `read w5102: text field "Address and search bar" [m3], button "New Tab" [m4], button "Allow" [m12]` : `read ${p.arguments.window}: button "Print" [m12], text field "File name" [m14]` }]
  });
  appAnswers["tools/call mac_find"] = (p) => ({ content: [{ type: "text", text: `found "${p.arguments.query}" in ${p.arguments.window}` }] });
  appAnswers["tools/call mac_press"] = (p) => ({ content: [{ type: "text", text: `pressed ${p.arguments.ref}. Verdict: verified.` }] });
  appAnswers["tools/call mac_set_value"] = (p) => ({ content: [{ type: "text", text: `set ${p.arguments.ref} to ${p.arguments.value}` }] });

  const ctx = makeCtx({ os_input_target: asText(FACTS) });
  const r = await mac.localTools.browser_ui({ tabId: 5 }, ctx);
  ok(ctx.calls[0].name === "os_input_target" && ctx.calls[0].args.action === "screenshot" && ctx.calls[0].args.need_visible === false, "checked as a read of the tab, which need not be shown");
  const w = lastReq("familiar/browser/window");
  ok(w && w.params.tab.tabId === 5 && w.params.window.bounds.width === 1440 && w.params.browser.name === "Chrome", "the window is found from the extension's facts");
  const rd = lastReq("tools/call mac_read");
  ok(rd && rd.params.arguments.window === "w5102" && rd.params.arguments.scope === "window" && rd.params.arguments.filter === "interactive", "mac_read of the whole window (scope window), interactive by default");
  ok(/^Native dialogs over this window: w5103 "Print" \(AXSheet\)/.test(textOf(r)) && /read w5102: .*button "Allow" \[m12\]/.test(textOf(r)), `the read, headed by the dialogs (${textOf(r).slice(0, 100)})`);
  for (const ref of ["m3", "m4", "m12"]) {
    const pctx0 = makeCtx({ os_input_target: asText(FACTS) });
    const no = await mac.localTools.browser_ui({ tabId: 5, action: ref === "m3" ? "set_value" : "press", ref, value: "chrome-extension://x/settings/permissions.html" }, pctx0);
    ok(/^Error \[not_supported\]: m\d+ is not a control of a native dialog/.test(textOf(no)) && pctx0.calls.length === 0, `${ref} from the browser window's own read (address bar, tab strip, a button) cannot be pressed or set`);
  }

  await mac.localTools.browser_ui({ tabId: 5, action: "read", window: "w5103", filter: "all" }, makeCtx({ os_input_target: asText(FACTS) }));
  ok(lastReq("tools/call mac_read").params.arguments.window === "w5103" && lastReq("tools/call mac_read").params.arguments.filter === "all", "a listed dialog can be read");
  const stray = await mac.localTools.browser_ui({ tabId: 5, action: "read", window: "w1" }, makeCtx({ os_input_target: asText(FACTS) }));
  ok(/^Error \[invalid_args\]: window w1 is not this tab's browser window or one of its dialogs/.test(textOf(stray)), "any other window is refused");

  const f = await mac.localTools.browser_ui({ tabId: 5, action: "find", query: "allow" }, makeCtx({ os_input_target: asText(FACTS) }));
  ok(/found "allow" in w5102/.test(textOf(f)), "find searches the window");
  const afterMain = await mac.localTools.browser_ui({ tabId: 5, action: "press", ref: "m12" }, makeCtx({ os_input_target: asText(FACTS) }));
  ok(/not_supported/.test(textOf(afterMain)), "a find in the browser window clears the dialog's refs");
  await mac.localTools.browser_ui({ tabId: 5, action: "read", window: "w5103" }, makeCtx({ os_input_target: asText(FACTS) }));
  const pctx = makeCtx({ os_input_target: asText(FACTS) });
  const p = await mac.localTools.browser_ui({ tabId: 5, action: "press", ref: "m12" }, pctx);
  ok(/^pressed m12/.test(textOf(p)) && pctx.calls[0].args.action === "left_click", "press: checked as a click, then mac_press");
  const sctx = makeCtx({ os_input_target: asText(FACTS) });
  const s = await mac.localTools.browser_ui({ tabId: 5, action: "set_value", ref: "m14", value: "/tmp/report.pdf" }, sctx);
  ok(/^set m14 to \/tmp\/report\.pdf/.test(textOf(s)) && sctx.calls[0].args.action === "type" && sctx.calls[0].args.text === "/tmp/report.pdf", "set_value: checked as typing that text, then mac_set_value");

  const noRef = await mac.localTools.browser_ui({ tabId: 5, action: "press", ref: "ref_1" }, makeCtx());
  ok(/^Error \[invalid_args\]: press needs ref, an element ref like "m12"/.test(textOf(noRef)), "press needs an m<n> ref (a page ref is refused)");
  const noQuery = await mac.localTools.browser_ui({ tabId: 5, action: "find" }, makeCtx());
  ok(/^Error \[invalid_args\]: find needs query/.test(textOf(noQuery)), "find needs query");
  const refused = await mac.localTools.browser_ui({ tabId: 9 }, makeCtx({ os_input_target: asText("Tab 9 is not in the MCP group.") }));
  ok(textOf(refused) === "Tab 9 is not in the MCP group.", "a tab the extension refuses stops it");

  appAnswers["familiar/browser/window"] = { window: null, dialogs: [] };
  const lost = await mac.localTools.browser_ui({ tabId: 5 }, makeCtx({ os_input_target: asText(FACTS) }));
  ok(/^Error \[window_not_found\]: Familiar for Mac could not find the Chrome window that holds tab 5/.test(textOf(lost)), "no matching window: window_not_found");
}

section("native_dialog: a failing browser tool names the dialog over its tab");
{
  appAnswers["familiar/browser/window"] = { window: "w5102", dialogs: [{ window: "w5103", role: "AXSheet", title: "Print" }] };
  const ctx = makeCtx({ window_map: asText(FACTS) });
  const failed = { content: [{ type: "text", text: "Error: Tool request timed out after 60s" }], isError: true };
  const r = await mac.afterCall("get_page_text", { tabId: 5 }, failed, ctx);
  ok(r && /^Error \[native_dialog\]: A native dialog of the browser, "Print" \(AXSheet\), is open over tab 5/.test(textOf(r)), `native_dialog (${textOf(r).split("\n")[0]})`);
  ok(/Next step: use familiar-mac mac_read w5103 to answer it, or browser_ui with tabId 5 and window "w5103"\./.test(textOf(r)), "names the Mac window to read");
  ok(/get_page_text said: Tool request timed out after 60s/.test(textOf(r)), "and keeps what the tool said");
  ok(ctx.calls[0].name === "window_map" && ctx.calls[0].args.tabId === 5, "the window comes from window_map with the tab (the sessions gate checks it is this session's)");

  const fine = await mac.afterCall("get_page_text", { tabId: 5 }, asText("Title: T"), makeCtx({ window_map: asText(FACTS) }));
  ok(fine === undefined, "a successful call is left alone");
  const noTab = await mac.afterCall("navigate", { url: "x" }, failed, makeCtx({ window_map: asText(FACTS) }));
  ok(noTab === undefined, "a call that names no tab is left alone");
  appAnswers["familiar/browser/window"] = { window: "w5102", dialogs: [] };
  const clear = await mac.afterCall("get_page_text", { tabId: 5 }, failed, makeCtx({ window_map: asText(FACTS) }));
  ok(clear === undefined, "no dialog: the error stays as it was");

  process.env.FAMILIAR_MAC_SOCK = newSock();
  mac.closeMacLink();
  const before = app.hellos.length;
  const ctx2 = makeCtx({ window_map: asText(FACTS) });
  const notRunning = await mac.afterCall("get_page_text", { tabId: 5 }, failed, ctx2);
  ok(notRunning === undefined && ctx2.calls.length === 0 && app.hellos.length === before, "Familiar for Mac not running: nothing checked, nothing started");
  process.env.FAMILIAR_MAC_SOCK = SOCK;
  mac.closeMacLink();
}

section("browser_status gains a Familiar for Mac line");
{
  appAnswers["familiar/status"] = { version: "0.5.0", grants: { accessibility: true, screen_recording: false } };
  const r = await mac.localTools.browser_status({}, makeCtx({ browser_status: asText("Browser: Chrome\nNative host: connected") }));
  ok(/^Browser: Chrome\nNative host: connected\nFamiliar for Mac: running 0\.5\.0, Accessibility granted, Screen Recording not granted$/.test(textOf(r)), `appended (${textOf(r).split("\n").pop()})`);
  const bridgeDown = { content: [{ type: "text", text: "Error: Familiar is not connected to any browser." }], isError: true };
  const r2 = await mac.localTools.browser_status({}, makeCtx({ browser_status: bridgeDown }));
  ok(textOf(r2) === "Error: Familiar is not connected to any browser.", "an error result is passed on unchanged");
}

section("schemas: listed only when Familiar for Mac is installed");
{
  const schemaApi = () => {
    const tools = [{ name: "computer", description: "c", paramShape: { action: z.string() } }];
    return {
      z,
      tools,
      addTool: (def) => tools.push({ paramShape: {}, ...def }),
      addParams: (name, shape) => {
        const t = tools.find((x) => x.name === name);
        t.paramShape = { ...t.paramShape, ...shape };
      }
    };
  };
  const yes = schemaApi();
  mac.extendTools(yes);
  const ui = yes.tools.find((t) => t.name === "browser_ui");
  ok(!!ui && Object.hasOwn(ui.paramShape, "tabId") && Object.hasOwn(ui.paramShape, "ref"), "browser_ui is listed");
  ok(Object.hasOwn(yes.tools[0].paramShape, "input") && yes.tools[0].paramShape.input.safeParse("os").success && !yes.tools[0].paramShape.input.safeParse("x").success, "computer gains input browser | os");
  ok(!/\u2014/.test(JSON.stringify(yes.tools.map((t) => t.description))), "no em dash in the descriptions");
  process.env.FAMILIAR_MAC_HELPER = path.join(SCRATCH, "not-installed");
  const no = schemaApi();
  mac.extendTools(no);
  ok(no.tools.length === 1 && !Object.hasOwn(no.tools[0].paramShape, "input"), "not installed: the tool list is unchanged");
  process.env.FAMILIAR_MAC_HELPER = HELPER;
}

mac.closeMacLink();
await app.close();
finish();
