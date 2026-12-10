// The microphone request a person can see. The recorder's offscreen document
// cannot show Chrome's permission prompt, so when the microphone is not
// allowed yet the worker opens this small window: "Allow microphone" calls
// getUserMedia here, where Chrome shows its real prompt (and remembers the
// answer for the extension, so the offscreen document can record next time);
// "Record without narration" starts the recording without sound. Closing the
// window counts as recording without narration.

const $ = (id) => document.getElementById(id);
const requestId = (/^#mic=([^&]+)$/.exec(location.hash || "") || [])[1] || "";

function answer(granted, reason) {
  return chrome.runtime.sendMessage({ familiar: "recorder:mic_answer", requestId: decodeURIComponent(requestId), granted, reason }).catch(() => {});
}

export async function allow(media = navigator.mediaDevices) {
  $("allow").disabled = true;
  $("skip").disabled = true;
  $("status").textContent = "Waiting for Chrome's prompt...";
  try {
    const stream = await media.getUserMedia({ audio: true });
    for (const t of stream.getTracks()) t.stop();
    $("status").textContent = "Allowed. Recording with narration.";
    await answer(true, "");
  } catch (e) {
    const name = e && e.name;
    const reason = name === "NotFoundError" ? "no microphone found" : "microphone access was not allowed";
    $("status").textContent = `Recording without narration: ${reason}.`;
    await answer(false, reason);
  }
  setTimeout(() => window.close(), 800);
}

export async function skip() {
  $("allow").disabled = true;
  $("skip").disabled = true;
  await answer(false, "you chose to record without narration");
  window.close();
}

$("allow").addEventListener("click", () => allow());
$("skip").addEventListener("click", () => skip());
