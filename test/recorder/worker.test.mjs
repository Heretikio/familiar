// The recorder's service-worker side (extension/recorder/worker.js) against
// the chrome mock, with a scripted stand-in for the offscreen document and
// the native host. Checks the toggle, badge, routing, the stop pipeline,
// the acknowledgement and retranscription.
import { ok, section, done } from "../_harness.mjs";
import { mockChrome } from "../_mock-chrome.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function world({ session = {}, local = {}, validate = { ok: true }, offscreenReplies = {}, tabs = null, noReceiver = [] } = {}) {
  const tabMsgs = [];
  const chrome = mockChrome({
    tabs: tabs || [{ id: 7, url: "https://shop.test/start", active: true }, { id: 8, url: "https://other.test/" }],
    session,
    local,
    onTabMessage: (tabId, m) => {
      // A page with no capture script: Chrome says nobody received it.
      if (noReceiver.includes(tabId)) throw new Error("Could not establish connection. Receiving end does not exist.");
      tabMsgs.push({ tabId, m });
    }
  });
  globalThis.chrome = chrome;
  globalThis.fetch = async () => ({ ok: true, text: async () => "# schema doc" });

  // Offscreen stand-in.
  const off = [];
  const replies = {
    probe_key: { ok: true },
    start: { ok: true },
    event: { ok: true },
    cursor: { ok: true },
    image: { ok: true, dataUrl: "data:image/jpeg;base64,SMALL", w: 384, h: 240 },
    stop: {
      ok: true,
      bundle: {
        recording_id: "rec_fromoffs",
        schema: "v0",
        trace: { schema: "v0", recording_id: "rec_fromoffs", started_at: 1000, ended_at: 6000, url0: "https://shop.test/start", behavior: [{ t: 10, tab: 7, action: "left_click" }], cursor: [], images: [], cognitive: [], transcript_status: "pending", transcript_segments: [] },
        audioFiles: [{ index: 0, size: 1000000, name: "audio/000.webm" }]
      }
    },
    audio_slice: { ok: true, b64: "QUJD" },
    transcribe: { ok: true, cognitive: [{ t: 0, end: 900, text: "first I search" }], transcript_status: "ok", transcript_segments: [{ index: 0, t: 0, status: "ok" }], summary: "a summary" },
    copy: { ok: true },
    set_path: { ok: true },
    retranscribe: { ok: true, recording_id: "rec_fromoffs", trace: { schema: "v0", cognitive: [{ t: 1, end: 2, text: "x" }] }, cognitive: [{ t: 1, end: 2, text: "x" }], transcript_status: "ok", transcript_segments: [] },
    ...offscreenReplies
  };
  chrome.runtime.onMessage.addListener((m, _s, respond) => {
    if (!m || m.__familiar_offscreen !== true) return undefined;
    off.push(m);
    const r = replies[m.cmd];
    Promise.resolve(typeof r === "function" ? r(m) : r).then(respond);
    return true;
  });

  // Native port stand-in: answers save_recording, can ack recording_complete.
  const posted = [];
  let rec = null;
  let autoAck = true;
  const port = {
    postMessage(m) {
      posted.push(m);
      if (m.type === "save_recording") queueMicrotask(() => rec.onRecordingSaved({ type: "recording_saved", recording_id: m.recording_id, ok: true, path: `/cfg/recordings/${m.recording_id}` }));
      if (m.type === "recording_complete" && autoAck) setTimeout(() => rec.handleAck({ recording_id: m.recording_id }), 30);
    }
  };
  const validated = [];
  return {
    chrome,
    off,
    posted,
    tabMsgs,
    validated,
    port,
    setAutoAck: (v) => (autoAck = v),
    async make(extra = {}) {
      const { createRecorder } = await import("../../extension/recorder/worker.js");
      rec = createRecorder({
        getNativePort: () => (extra.noPort ? null : port),
        checkTranscribeKey: async (k) => (validated.push(k), validate),
        ...extra
      });
      rec.install();
      await rec.hydrated;
      return rec;
    }
  };
}

const badges = (chrome) => chrome._calls.filter((c) => c.name === "action.setBadgeText").map((c) => c.args[0].text);
const titles = (chrome) => chrome._calls.filter((c) => c.name === "action.setTitle").map((c) => c.args[0].title);

section("install");
{
  const w = world();
  const rec = await w.make();
  ok(w.chrome._events.actionClicked._listeners.size === 0, "no action.onClicked listener: a click on the icon opens the chat panel");
  const menu = w.chrome._state.menus.get("familiar-recording");
  ok(menu && menu.title === "Start recording" && menu.contexts.includes("action"), "a 'Start recording' item in the icon's right-click menu");
  const reply = await w.chrome.runtime.sendMessage({ __familiar: "recorder_hello" });
  ok(reply && reply.on === false, "recorder_hello answers on: false when idle");
  ok(rec.state.active === false && rec.state.deliveredIds instanceof Set && rec.state.pendingSaves instanceof Map, "state object has the documented fields");
  const other = w.chrome._events.runtimeMessage._emit({ familiar: "something:else" }, { id: w.chrome.runtime.id }, () => {});
  ok(other.every((r) => r !== true), "other messages are left alone");
}

section("no usable transcription: it records anyway");
{
  const w = world({ validate: { ok: false, error: "no transcription key is set (enter one, or a keyless endpoint, on the recorder options page)" } });
  w.setAutoAck(false);
  const rec = await w.make({ getNativePort: () => w.port });
  const r = await rec.toggle();
  ok(r.ok && /^skipped: no transcription key is set/.test(r.transcription), `the start goes ahead and says transcription is skipped (${r.transcription})`);
  ok(rec.state.active === true && w.off.some((m) => m.cmd === "start"), "recording: the offscreen document started");
  ok(badges(w.chrome).at(-1) === "REC", "REC badge");
  ok(/^Recording \(narration will not be transcribed: no transcription key is set/.test(titles(w.chrome).at(-1)), `the tooltip says narration will not be transcribed (${titles(w.chrome).at(-1)})`);
  const out = await rec.toggle();
  ok(out.ok && /^skipped: no transcription key is set/.test(out.transcriptStatus), `saved with transcript_status skipped and the reason (${out.transcriptStatus})`);
  ok(!w.off.some((m) => m.cmd === "transcribe"), "no transcription was attempted");
  const saves = w.posted.filter((m) => m.type === "save_recording");
  ok(saves.length >= 1 && /^skipped: /.test(saves[saves.length - 1].trace.transcript_status), "the saved trace carries the skipped status");
  const done1 = w.posted.find((m) => m.type === "recording_complete");
  ok(done1 && /^skipped: /.test(done1.transcript_status) && /narration not transcribed/.test(done1.summary) && /retranscribe_recording/.test(done1.summary), `recording_complete still goes out and says how to transcribe later (${done1 && done1.summary})`);
  const copy = w.off.find((m) => m.cmd === "copy");
  ok(/was not transcribed/.test(copy.text) && /retranscribe_recording/.test(copy.text), "the clipboard reference says so too");
  ok(/retranscribe_recording can transcribe it/.test(titles(w.chrome).filter((t) => /Saved to/.test(t))[0] || ""), "and the result tooltip");
  ok(rec.state.noTranscribe === null, "the next recording starts fresh");
}

section("the recorder itself cannot start: refused");
{
  const w = world({ offscreenReplies: { start: { ok: false, error: "the recorder database is unavailable (boom)" } } });
  const rec = await w.make();
  const r = await rec.toggle();
  ok(!r.ok && /database is unavailable/.test(r.error), "a failure of the recording itself (not the microphone) still stops the start");
  ok(w.chrome._names().includes("offscreen.createDocument"), "the offscreen document was created first");
  const created = w.chrome._calls.find((c) => c.name === "offscreen.createDocument").args[0];
  ok(created.url === "recorder/offscreen.html" && created.reasons.includes("USER_MEDIA") && created.reasons.includes("CLIPBOARD"), "offscreen document: url and reasons");
}

// The offscreen start: the microphone fails as told, a noAudio start works.
const micStart = (problem) => (m) => (m.noAudio ? { ok: true, audio: false } : { ok: false, error: "mic", mic: problem });
const micWindow = (w) => w.chrome._calls.find((c) => c.name === "windows.create" && /recorder\/mic\.html#mic=/.test(c.args[0].url));
const answerMic = async (w, granted, reason = "") => {
  const win = micWindow(w);
  const requestId = /#mic=(.+)$/.exec(win.args[0].url)[1];
  return new Promise((resolve) =>
    w.chrome._events.runtimeMessage._emit({ familiar: "recorder:mic_answer", requestId, granted, reason }, { id: w.chrome.runtime.id, url: `chrome-extension://${w.chrome.runtime.id}/recorder/mic.html#mic=${requestId}` }, resolve)
  );
};

section("no microphone at all: it records without sound");
{
  const w = world({ offscreenReplies: { start: micStart({ kind: "none", reason: "no microphone found" }) } });
  w.setAutoAck(false);
  const rec = await w.make({ getNativePort: () => w.port });
  const r = await rec.toggle();
  ok(r.ok && r.audio === false && r.transcription === "skipped: no audio (no microphone found)", `started without audio (${JSON.stringify(r)})`);
  ok(!micWindow(w), "no microphone window: there is nothing to allow");
  ok(w.off.some((m) => m.cmd === "start" && m.noAudio === true), "the offscreen document was started without audio");
  ok(/^Recording \(no microphone: no microphone found; narration off\)\. Stop it from the toolbar icon's right-click menu/.test(titles(w.chrome).at(-1)), `title (${titles(w.chrome).at(-1)})`);
  const out = await rec.toggle();
  ok(out.ok && out.transcriptStatus === "skipped: no audio (no microphone found)", `saved with the status (${out.transcriptStatus})`);
  ok(!w.off.some((m) => m.cmd === "transcribe"), "nothing to transcribe");
  const done1 = w.posted.find((m) => m.type === "recording_complete");
  ok(done1 && /no narration was captured \(no microphone found\)/.test(done1.summary), `recording_complete says no narration was captured (${done1 && done1.summary})`);
  ok(/no sound was recorded/.test(w.off.find((m) => m.cmd === "copy").text), "and the clipboard reference");
}

section("microphone not allowed yet: a window asks, and allowing records with sound");
{
  let starts = 0;
  const w = world({ offscreenReplies: { start: (m) => (++starts === 1 ? { ok: false, error: "mic", mic: { kind: "denied", reason: "microphone access is not allowed for Familiar" } } : { ok: true }) } });
  const rec = await w.make({ getNativePort: () => w.port });
  const started = rec.toggle();
  for (let i = 0; i < 50 && !micWindow(w); i++) await sleep(5);
  const win = micWindow(w);
  ok(!!win && win.args[0].type === "popup" && win.args[0].focused === true, "a small window comes to the front");
  await sleep(10);
  ok(w.chrome._calls.some((c) => c.name === "windows.update" && c.args[1] && c.args[1].drawAttention === true), "and asks for attention");
  const ack = await answerMic(w, true);
  ok(ack && ack.ok === true, "the window's answer is taken");
  const r = await started;
  ok(r.ok && r.audio !== false && !r.transcription, `then it records with sound (${JSON.stringify(r)})`);
  ok(w.off.filter((m) => m.cmd === "start").length === 2 && !w.off.some((m) => m.noAudio), "the offscreen start was tried again, with audio");
  ok(rec.state.noMic === null && /^Recording\. Stop it from the toolbar icon's right-click menu \("Stop recording"\)/.test(titles(w.chrome).at(-1)), "a normal recording, and the title says how to stop it");
  const popupId = Array.from(w.chrome._calls.filter((c) => c.name === "windows.create")).length && w.chrome._calls.find((c) => c.name === "windows.remove");
  ok(!!popupId, "the microphone window is closed once answered");
  await rec.toggle();
}

section("microphone not allowed: 'Record without narration', or the window closed");
for (const how of ["skip", "closed"]) {
  const w = world({ offscreenReplies: { start: micStart({ kind: "denied", reason: "microphone access is not allowed for Familiar" }) } });
  const rec = await w.make({ getNativePort: () => w.port });
  const started = rec.toggle();
  for (let i = 0; i < 50 && !micWindow(w); i++) await sleep(5);
  if (how === "skip") await answerMic(w, false, "you chose to record without narration");
  else {
    const id = Array.from(w.chrome._state.windows.values()).find((x) => x.type === "popup").id;
    await w.chrome.windows.remove(id);
  }
  const r = await started;
  const want = how === "skip" ? "you chose to record without narration" : "the microphone window was closed";
  ok(r.ok && r.audio === false && r.transcription === `skipped: no audio (${want})`, `${how}: records without sound (${r.transcription})`);
  await rec.toggle();
}

section("pages open before the extension loaded get the capture script");
{
  const injected = [];
  const w = world({
    tabs: [
      { id: 7, url: "https://www.reddit.test/r/x/", active: true, width: 1180, height: 800 },
      { id: 8, url: "chrome://extensions/" },
      { id: 9, url: "https://other.test/" }
    ],
    noReceiver: [7, 8]
  });
  w.chrome.scripting.executeScript = async (o) => {
    injected.push(o);
    return [];
  };
  const rec = await w.make();
  await rec.toggle();
  ok(injected.length === 1 && injected[0].target.tabId === 7 && injected[0].target.allFrames === true && injected[0].files[0] === "recorder/capture.js", `the web page without a capture script got one, in every frame (${JSON.stringify(injected)})`);
  ok(!injected.some((o) => o.target.tabId === 8), "a browser page is left alone");
  ok(!injected.some((o) => o.target.tabId === 9), "a page that already has one is only told the state");

  // Frames carry the tab's own viewport, even before any capture event.
  w.chrome._events.runtimeMessage._emit({ __familiar: "cursor_batch", points: [{ t: Date.now(), x: 1, y: 2 }] }, { id: w.chrome.runtime.id, tab: { id: 7 }, frameId: 0 }, () => {});
  await sleep(30);
  const img = w.off.find((m) => m.cmd === "image");
  ok(img && img.vw === 1180 && img.vh === 800, `the frame's vw/vh come from the tab (${img && img.vw}x${img && img.vh})`);
  await rec.toggle();
}

section("start, route, stop");
{
  const w = world({ local: { openai_api_key: "sk-x" } });
  const rec = await w.make();
  const r = await rec.toggle();
  ok(r.ok && rec.state.active && /^rec_[0-9a-z]{8}$/.test(rec.state.recordingId), "recording started with a rec_ id");
  ok(w.validated[0] === "sk-x", "the stored key went to checkTranscribeKey");
  const start = w.off.find((m) => m.cmd === "start");
  ok(start && start.apiKey === "sk-x" && start.url0 === "https://shop.test/start" && start.recording_id === rec.state.recordingId, "start carries key, url0 and id");
  ok(badges(w.chrome).at(-1) === "REC", "REC badge");
  const saved = (await w.chrome.storage.session.get("recorder_state_v1")).recorder_state_v1;
  ok(saved && saved.active === true && saved.recordingId === rec.state.recordingId, "state persisted to storage.session");
  ok(w.tabMsgs.some((x) => x.m.__familiar === "recording_state" && x.m.on === true) && w.tabMsgs.length >= 2, "every tab told the recording is on");
  ok((await w.chrome.runtime.sendMessage({ __familiar: "recorder_hello" })).on === true, "recorder_hello now says on");

  w.chrome._events.runtimeMessage._emit({ __familiar: "behavior_event", t: Date.now(), vw: 1280, vh: 720, action: "left_click", command: { tool: "computer", input: { action: "left_click", coordinate: [5, 6] } } }, { id: w.chrome.runtime.id, tab: { id: 7 }, frameId: 3 }, () => {});
  await sleep(20);
  const ev = w.off.find((m) => m.cmd === "event");
  ok(ev && ev.event.tab === 7 && ev.event.frame === 3 && ev.event.action === "left_click", "behavior forwarded with tab and frame");
  ok(rec.state.lastVw === 1280 && rec.state.lastVh === 720, "viewport remembered");
  const img = w.off.find((m) => m.cmd === "image");
  ok(img && img.ref === "images/00001.jpg" && img.vw === 1280, "a frame was taken and named");
  ok(w.posted.some((m) => m.type === "save_screenshot" && m.name === "00001.jpg" && m.dataUrl.includes("SMALL")), "the shrunk frame was sent to the host");

  w.chrome._events.tabsUpdated._emit(8, { url: "https://other.test/next" }, {});
  w.chrome._events.tabsCreated._emit({ id: 9, pendingUrl: "https://new.test/" });
  w.chrome._events.tabsActivated._emit({ tabId: 8, windowId: 1 });
  w.chrome._events.tabsRemoved._emit(9, {});
  await sleep(20);
  const acts = w.off.filter((m) => m.cmd === "event").map((m) => m.event);
  const nav = acts.find((e) => e.action === "navigate");
  ok(nav && nav.tab === 8 && nav.frame === 0 && nav.command.tool === "navigate" && nav.command.input.url === "https://other.test/next", "navigate event");
  ok(acts.some((e) => e.action === "tab_opened" && e.url === "https://new.test/" && e.command.tool === "tabs_create_mcp"), "tab_opened event");
  ok(acts.some((e) => e.action === "tab_activated" && e.url === "https://other.test/" && !e.command), "tab_activated event with looked-up URL and no command");
  ok(acts.some((e) => e.action === "tab_closed" && e.command.tool === "tabs_close_mcp"), "tab_closed event");

  const out = await rec.toggle();
  ok(out.ok && out.path === "/cfg/recordings/rec_fromoffs" && out.transcriptStatus === "ok" && out.connectionState === "delivered", "stop returns path, status and delivery");
  const saves = w.posted.filter((m) => m.type === "save_recording");
  ok(saves.length === 2 && saves[0].schema_md === "# schema doc" && saves[1].trace.transcript_status === "ok" && saves[1].trace.cognitive.length === 1, "trace saved twice, the second with narration");
  const audio = w.posted.filter((m) => m.type === "save_audio");
  ok(audio.length === 2 && audio[0].append === false && audio[1].append === true && audio[0].name === "audio/000.webm", "audio copied in two slices");
  const slices = w.off.filter((m) => m.cmd === "audio_slice");
  ok(slices[1].start === 768 * 1024 && slices[0].len === 768 * 1024, "768 KiB slices");
  const copy = w.off.find((m) => m.cmd === "copy");
  ok(copy && copy.text.includes("/cfg/recordings/rec_fromoffs") && copy.text.includes("SCHEMA_v0.md") && !/Warning/.test(copy.text), "reference copied, no warning when narration is ok");
  ok(w.off.some((m) => m.cmd === "set_path" && m.path === "/cfg/recordings/rec_fromoffs"), "path handed to the offscreen document");
  const done = w.posted.find((m) => m.type === "recording_complete");
  ok(done && done.recording_id === "rec_fromoffs" && done.transcript_status === "ok" && done.summary === "a summary" && done.schema === "v0", "recording_complete posted");
  ok(rec.state.deliveredIds.has("rec_fromoffs"), "ack recorded");
  ok(!rec.state.active && !rec.state.busy, "idle again");
  ok(badges(w.chrome).includes("📋"), "saved badge shown");
  ok(w.tabMsgs.some((x) => x.m.__familiar === "recording_state" && x.m.on === false), "tabs told the recording is off");
  ok(/confirmed/.test(titles(w.chrome).at(-1)), "late tooltip says delivery was confirmed");
}

section("stop: transcription failed");
{
  const w = world({ offscreenReplies: { transcribe: { ok: false, error: "the OpenAI API key is invalid" } } });
  w.setAutoAck(false);
  const rec = await w.make({ getNativePort: () => w.port });
  await rec.toggle();
  const out = await rec.toggle();
  ok(out.ok && out.transcriptStatus === "failed: the OpenAI API key is invalid", "status says failed with the reason");
  const copy = w.off.find((m) => m.cmd === "copy");
  ok(/Caution/.test(copy.text) && /audio\//.test(copy.text) && /transcript_segments/.test(copy.text), "the reference warns about missing narration");
  ok(badges(w.chrome).includes("⚠"), "warning badge");
  ok(out.connectionState === "sent_unconfirmed", "no ack: sent but unconfirmed");
}

section("stop: no native host");
{
  const w = world();
  const rec = await w.make({ noPort: true });
  await rec.toggle();
  const out = await rec.toggle();
  ok(!out.ok && out.error === "the recording could not be saved", "save failed without a port");
  ok(badges(w.chrome).includes("✕") && /install\.sh/.test(titles(w.chrome).at(-1)), "failed badge suggests install.sh");
}

section("busy guard");
{
  let release;
  const gate = new Promise((r) => (release = r));
  const w = world({ offscreenReplies: { start: () => gate.then(() => ({ ok: true })) } });
  const rec = await w.make();
  const first = rec.toggle();
  await sleep(10);
  const second = await rec.toggle();
  ok(second.ok === false && second.error === "busy", "a click while starting is ignored");
  release();
  await first;
  ok(rec.state.active && !rec.state.busy, "the first start completes");
}

section("adopting a live offscreen recording");
{
  const w = world({ offscreenReplies: { start: { ok: false, already: true, session: { recording_id: "rec_livelive", started_at: 42 } } } });
  const rec = await w.make();
  const r = await rec.toggle();
  ok(r.ok && r.resumed && rec.state.recordingId === "rec_livelive" && rec.state.startedAt === 42, "adopts the live recording");
}

section("hydration after a worker restart");
{
  const w = world({ session: { recorder_state_v1: { active: true, recordingId: "rec_restored", startedAt: 5, imgSeq: 4, lastVw: 800, lastVh: 600 } } });
  const rec = await w.make();
  ok(rec.state.active && rec.state.recordingId === "rec_restored" && rec.state.imgSeq === 4, "state restored from storage.session");
  ok(badges(w.chrome).at(-1) === "REC", "badge put back to REC");
  ok((await w.chrome.runtime.sendMessage({ __familiar: "recorder_hello" })).on === true, "hello says on");
}

section("recording_ack and recording_saved");
{
  const w = world();
  const rec = await w.make();
  const r = rec.handleAck({ recording_id: 123 });
  ok(rec.state.deliveredIds.has("123") && r.content[0].type === "text", "ack stores the id as a string and answers with text");
  ok(rec.onRecordingSaved({ type: "something_else" }) === false && rec.onRecordingSaved({ type: "recording_saved", recording_id: "nobody", ok: true, path: "/x" }) === true, "recording_saved is claimed");
}

section("retranscribe_recording");
{
  const w = world({ local: { openai_api_key: "sk-r" } });
  const rec = await w.make();
  let r = await rec.retranscribe({});
  ok(/^Error/.test(r.content[0].text) && /required/.test(r.content[0].text), "missing id: an Error text");
  r = await rec.retranscribe({ recording_id: "rec_fromoffs" });
  const sent = w.off.find((m) => m.cmd === "retranscribe");
  ok(sent && sent.recording_id === "rec_fromoffs" && sent.apiKey === "sk-r", "retranscribe sent with the key");
  ok(w.posted.some((m) => m.type === "save_recording" && m.recording_id === "rec_fromoffs" && m.schema === "v0"), "patched trace saved through save_recording");
  ok(/rec_fromoffs/.test(r.content[0].text) && /status ok/.test(r.content[0].text) && /1 utterance\b/.test(r.content[0].text) && /trace\.json/.test(r.content[0].text), `reply names id, status, count and path (${r.content[0].text})`);

  const w2 = world({ offscreenReplies: { retranscribe: { ok: false, error: "a newer recording cleared it" } } });
  const rec2 = await w2.make();
  r = await rec2.retranscribe({ recording_id: "rec_old" });
  ok(/^Error/.test(r.content[0].text) && /newer recording/.test(r.content[0].text), "offscreen failure is reported as an error");

  const w3 = world();
  const rec3 = await w3.make({ noPort: true });
  r = await rec3.retranscribe({ recording_id: "rec_fromoffs" });
  ok(/Warning/.test(r.content[0].text), "no host: warns that the trace was not written");
}

section("recording starts and stops from the icon's menu and the command");
{
  const w = world();
  w.setAutoAck(false);
  const rec = await w.make({ getNativePort: () => w.port });
  w.chrome._events.contextMenuClicked._emit({ menuItemId: "familiar-recording" }, { id: 7, windowId: 1 });
  for (let i = 0; i < 100 && !rec.state.active; i++) await sleep(5);
  ok(rec.state.active === true, "the menu item started a recording");
  ok(w.chrome._state.menus.get("familiar-recording").title === "Stop recording", "and now reads 'Stop recording'");
  ok(badges(w.chrome).at(-1) === "REC", "the REC badge shows");
  w.chrome._events.command._emit("toggle-recording", { id: 7, windowId: 1 });
  for (let i = 0; i < 200 && rec.state.active; i++) await sleep(5);
  await sleep(50);
  ok(rec.state.active === false && w.chrome._state.menus.get("familiar-recording").title === "Start recording", "the keyboard command stopped it, and the menu reads 'Start recording' again");
  w.chrome._events.contextMenuClicked._emit({ menuItemId: "someone-else" }, {});
  await sleep(20);
  ok(rec.state.active === false, "other menu items do nothing here");
}

done();
process.exit();
