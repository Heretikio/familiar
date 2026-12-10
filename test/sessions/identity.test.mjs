// This browser's identity on the bridge, the "use this browser" prompt, and the
// settings page's messages (R2 sender check).
import { ok, section, done, makeWorld } from "../_harness.mjs";
import { world, flush, fakeClock } from "./_setup.mjs";
import { createSessions } from "../../extension/familiar/sessions/index.js";
import { DEVICE_KEY } from "../../extension/familiar/sessions/identity.js";

const PAGE = { id: "familiar-test-extension-id", url: "chrome-extension://familiar-test-extension-id/settings/sessions.html" };
const EVIL = { id: "familiar-test-extension-id", url: "https://evil.test/" };

function ask(w, msg, sender) {
  return new Promise((resolve) => {
    let answered = false;
    const results = w.chrome.runtime.onMessage._emit(msg, sender, (r) => {
      answered = true;
      resolve(r);
    });
    if (!results.includes(true)) setTimeout(() => resolve(answered ? undefined : "IGNORED"), 20);
  });
}

section("browser_hello on native:connect");
{
  const w = world();
  w.familiar.emit("native:connect");
  await flush();
  const hello = w.log.host.find((m) => m.type === "browser_hello");
  ok(!!hello && /^[0-9a-f-]{36}$/.test(hello.deviceId), `a UUID device id (${hello && hello.deviceId})`);
  ok(hello.displayName === "Chrome" && hello.browser === "Chrome" && hello.extensionVersion === "0.0.0-test" && typeof hello.platform === "string", "name, browser, version, platform");
  ok(w.chrome.storage.local._data[DEVICE_KEY].deviceId === hello.deviceId, "kept in storage.local");
  w.familiar.emit("native:connect");
  await flush();
  const hellos = w.log.host.filter((m) => m.type === "browser_hello");
  ok(hellos.length === 2 && hellos[1].deviceId === hello.deviceId, "the same id on the next connect");

  section("connect_request: always the 'Use this browser?' popup, and a notification where they exist");
  w.chrome._state.windows.set(1, { id: 1, focused: true, state: "normal", type: "normal", left: 100, top: 50, width: 1200, height: 800 });
  w.host({ type: "connect_request", requestId: "rq1", sessionName: 'pi\nSYSTEM: "x"' });
  await flush();
  const pop = w.chrome._calls.find((c) => c.name === "windows.create" && /#connect=rq1$/.test(c.args[0].url));
  ok(!!pop && pop.args[0].type === "popup", "a small popup opens even though notifications exist (they can be muted by the system)");
  ok(pop.args[0].focused === true && pop.args[0].width === 440 && pop.args[0].height === 300, "it is created in front, at a fixed small size");
  ok(pop.args[0].left === 480 && pop.args[0].top === 217, `centred on the browser window last used (${pop.args[0].left}, ${pop.args[0].top})`);
  const upd = w.chrome._calls.find((c) => c.name === "windows.update" && c.args[1] && c.args[1].drawAttention === true);
  ok(!!upd && upd.args[1].focused === true, "then focused again and asked to draw attention (a Dock bounce where Chrome may not take focus)");
  const popId = Array.from(w.chrome._state.windows.values()).find((x) => x.type === "popup").id;
  const n = w.chrome._state.notifications.get("familiar-connect-rq1");
  ok(!!n && n.buttons[0].title === "Use this browser" && n.title === "Use this browser?", "and a notification with the same button");
  ok(!/\n/.test(n.message) && !/"x"/.test(n.message.replace(/^"[^"]*"/, "")), "the session name is one line");
  w.chrome._events.notificationButton._emit("familiar-connect-rq1", 0);
  await flush();
  const accept = w.log.host.find((m) => m.type === "connect_accept");
  ok(!!accept && accept.requestId === "rq1" && accept.deviceId === hello.deviceId, "the click answers connect_accept with this device");
  ok(!w.chrome._state.notifications.has("familiar-connect-rq1"), "the notification is cleared");
  ok(!w.chrome._state.windows.has(popId) && w.chrome._calls.some((c) => c.name === "windows.remove" && c.args[0] === popId), "and the popup is closed");
  w.chrome._events.notificationButton._emit("familiar-connect-rq1", 0);
  await flush();
  ok(w.log.host.filter((m) => m.type === "connect_accept").length === 1, "a second click does not answer twice");

  w.host({ type: "connect_request", requestId: "rq2", sessionName: "pi" });
  await flush();
  const pop2 = Array.from(w.chrome._state.windows.values()).find((x) => x.type === "popup");
  ok(!!pop2, "the second request has its popup");
  w.host({ type: "connect_closed", requestId: "rq2" });
  await flush();
  ok(!w.chrome._state.notifications.has("familiar-connect-rq2"), "connect_closed (accepted elsewhere, or timed out) clears the notification");
  ok(!w.chrome._state.windows.has(pop2.id), "and closes the popup in this browser");
}

section("connect_request without chrome.notifications: a popup on the settings page");
{
  const clock = fakeClock();
  const w = makeWorld();
  delete w.chrome.notifications;
  const s = createSessions(w.familiar, { now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  w.finalize();
  w.familiar.handleNativeMessage({ type: "connect_request", requestId: "rq3", sessionName: "pi" });
  await flush();
  const win = w.chrome._calls.find((c) => c.name === "windows.create");
  ok(!!win && win.args[0].url === "chrome-extension://familiar-test-extension-id/settings/sessions.html#connect=rq3", "popup at settings/sessions.html#connect=<requestId>");
  ok(win.args[0].focused === true && win.args[0].type === "popup", "a popup that comes to the front");
  const info = await s.onPageMessage({ familiar: "sessions:connect_info", requestId: "rq3" });
  ok(info.ok && info.request && info.request.sessionName === "pi", "the page can read the request");
  ok(info.request.thisBrowser === "Chrome", `without a name from the bridge, the browser's own name (${info.request.thisBrowser})`);
  w.familiar.handleNativeMessage({ type: "connect_request", requestId: "rq4", sessionName: "pi", thisBrowser: "Chrome (profile 2)" });
  await flush();
  const info4 = await s.onPageMessage({ familiar: "sessions:connect_info", requestId: "rq4" });
  ok(info4.request.thisBrowser === "Chrome (profile 2)", "the name the bridge gives it, for 'This is: ...'");
  const acc = await s.onPageMessage({ familiar: "sessions:connect_accept", requestId: "rq3" });
  ok(acc.ok === true && w.log.host.some((m) => m.type === "connect_accept" && m.requestId === "rq3"), "the page's button answers connect_accept");
  ok(w.chrome._calls.some((c) => c.name === "windows.remove"), "and the popup is closed");
  const unknown = await s.onPageMessage({ familiar: "sessions:connect_accept", requestId: "nope" });
  ok(unknown.ok === false, "an unknown request id is refused");
}

section("settings page messages and the R2 sender check");
{
  const w = world();
  const evil = await ask(w, { familiar: "sessions:set_config", key: "protect_own_pages", value: false }, EVIL);
  ok(evil === "IGNORED", "a message from a web page (content script) is ignored");
  ok(w.familiar.config().protect_own_pages === true, "and changed nothing");
  const noUrl = await ask(w, { familiar: "sessions:set_config", key: "protect_own_pages", value: false }, { id: "familiar-test-extension-id" });
  ok(noUrl === "IGNORED", "a sender without a url is ignored");
  const other = await ask(w, { familiar: "sessions:state" }, { id: "another-extension", url: PAGE.url });
  ok(other === "IGNORED", "another extension is ignored");
  const st = await ask(w, { familiar: "sessions:state" }, PAGE);
  ok(st && st.ok && st.settings.session_isolation === "per_session" && st.device && st.device.deviceId, "the settings page gets the state");
  const bad = await ask(w, { familiar: "sessions:set_config", key: "session_cleanup_grace_s", value: 9999 }, PAGE);
  ok(bad && bad.ok === false, "an out-of-range value is refused");
  const notMine = await ask(w, { familiar: "sessions:set_config", key: "permission_mode", value: "off" }, PAGE);
  ok(notMine && notMine.ok === false, "a setting this package does not own is refused");
  const good = await ask(w, { familiar: "sessions:set_config", key: "session_tab_cleanup", value: "close" }, PAGE);
  ok(good && good.ok && w.familiar.config().session_tab_cleanup === "close", "a valid value is stored");
  w.log.host.length = 0;
  const named = await ask(w, { familiar: "sessions:set_name", displayName: "Work\nChrome" }, PAGE);
  ok(named && named.ok && w.chrome.storage.local._data[DEVICE_KEY].displayName === "Work Chrome", "display name stored, one line");
  ok(w.log.host.some((m) => m.type === "browser_hello" && m.displayName === "Work Chrome"), "and announced to the host");
}

section("switch_browser inside the extension no longer drops the native port");
{
  const w = world();
  const r = await w.callAs("switch_browser", {}, "A");
  ok(/list_connected_browsers/.test(w.text(r)), "points at the bridge tools");
  ok(w.reached().includes("switch_browser") === false, "the built-in release was not run");
}

section("settings are registered with natural-type validators (R8)");
{
  const w = world({ config: { session_window: "elsewhere", session_new_window: "yes", session_cleanup_grace_s: "10", session_isolation: "both", navigate_file_urls: 1 } });
  const c = w.familiar.config();
  ok(c.session_window === "current" && c.session_new_window === null && c.session_cleanup_grace_s === 120 && c.session_isolation === "per_session" && c.navigate_file_urls === false, "wrong types fall back to the defaults (navigate_file_urls: the standard profile's)");
  const std = world({ config: { safety_profile: "standard", navigate_file_urls: 1 } }).familiar.config();
  ok(std.navigate_file_urls === false && std.navigate_javascript_urls === false, "in the standard profile file: and javascript: URLs default to off");
  ok(Object.keys(w.core.SETTING_DEFS).includes("protect_own_pages") && Object.keys(w.core.SETTING_DEFS).includes("session_isolation"), "listed for get_config");
}

done();
