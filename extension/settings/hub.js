// Overview page of the Familiar fork settings. Extension pages may not use
// inline scripts (MV3 content security policy), hence this module.
import { mountNav } from "./common.js";

mountNav("index.html");

// The worker notes in storage.session when it runs older code than the files
// on disk (Chrome keeps the old worker until the extension is reloaded).
export const STALE_KEY = "familiar_build_stale";

export async function showStale(doc = document, chromeApi = globalThis.chrome) {
  let stale = null;
  try {
    stale = ((await chromeApi.storage.session.get(STALE_KEY)) || {})[STALE_KEY] || null;
  } catch {}
  const box = doc.getElementById("staleNote");
  if (!box) return false;
  if (!stale) {
    box.hidden = true;
    return false;
  }
  box.textContent =
    `Familiar's files changed on disk after this browser loaded it, so it is running older code (build ${stale.build}, files are ${stale.onDisk}). ` +
    "Reload it: click the reload arrow on the Familiar card in the extensions page, or run node host/doctor.js --reload. Restarting the browser is not enough.";
  box.hidden = false;
  return true;
}

showStale().catch(() => {});
