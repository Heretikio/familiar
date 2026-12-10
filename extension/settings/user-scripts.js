// "Scripts on strict pages" card of the Page reading settings, Firefox only.
//
// Some sites send a Content Security Policy that forbids eval. Chromium runs
// javascript_tool through the debugger, which such a policy does not cover.
// Firefox has no debugger API, so Familiar runs the code with eval there,
// unless the person grants the optional "userScripts" permission: then the
// code runs as a user script, which the page's policy does not cover either
// (extension/fireshim.js). Firefox only lets a page ask for that permission
// from a click, so the card has a button for it.
//
// The permission alone is not enough: Familiar runs the code with
// userScripts.execute, which Firefox added in 153 (the rest of the MV3
// userScripts API came in 136). On 136 to 152 the permission can be granted
// and still changes nothing, and the card says so.
//
// Every string reaches the page through textContent, never as HTML (R3).

const PERMISSION = { permissions: ["userScripts"] };
// The first Firefox with userScripts.execute (MDN browser-compat-data).
export const FIRST_EXECUTE_VERSION = 153;

/**
 * Whether this Firefox can run user scripts on demand: true, false, or null
 * when it cannot be told. The API object answers when Firefox shows it (only
 * once the permission is granted); otherwise the version decides.
 */
export async function executeAvailable(api) {
  const us = api && api.userScripts;
  if (us && typeof us === "object") return typeof us.execute === "function";
  try {
    const info = await api.runtime.getBrowserInfo();
    const major = parseInt(String((info && info.version) || ""), 10);
    return Number.isFinite(major) ? major >= FIRST_EXECUTE_VERSION : null;
  } catch {
    return null;
  }
}

/** The Firefox extension API on this page, or null on Chromium. */
export function firefoxApi(g = globalThis) {
  const b = g.browser;
  return b && b.runtime && typeof b.runtime.getBrowserInfo === "function" && b.permissions ? b : null;
}

/**
 * Wire the card: show it on Firefox only, say whether the permission is
 * granted, and ask for it (or give it back) from the button.
 */
export async function mountUserScripts(doc, api = firefoxApi()) {
  const card = doc.getElementById("strict-pages");
  const button = doc.getElementById("user-scripts-toggle");
  const status = doc.getElementById("user-scripts-status");
  if (!card || !button || !status || !api) return null;
  card.hidden = false;

  let granted = false;
  let available = null;
  const tooOld = `this Firefox has no userScripts.execute (it came in Firefox ${FIRST_EXECUTE_VERSION}), so on pages that forbid eval javascript_tool still reports csp_blocks_eval and runs nothing. Update Firefox to use it.`;
  const show = () => {
    if (granted && available === false) {
      status.textContent = `Allowed, but ${tooOld}`;
      status.className = "status warn";
    } else if (granted) {
      status.textContent = "Allowed: scripts run on pages that forbid eval.";
      status.className = "status ok";
    } else if (available === false) {
      status.textContent = `Not allowed, and allowing it would not help yet: ${tooOld}`;
      status.className = "status warn";
    } else {
      status.textContent = "Not allowed: on pages that forbid eval, javascript_tool reports csp_blocks_eval and runs nothing.";
      status.className = "status warn";
    }
    button.textContent = granted ? "Stop allowing user scripts" : "Allow user scripts";
  };
  const refresh = async () => {
    try {
      granted = !!(await api.permissions.contains(PERMISSION));
    } catch {
      granted = false;
    }
    available = await executeAvailable(api);
    show();
  };

  button.addEventListener("click", () => {
    // Firefox accepts the request only straight from the click: no await before it.
    const asked = granted ? api.permissions.remove(PERMISSION) : api.permissions.request(PERMISSION);
    return Promise.resolve(asked)
      .catch((e) => {
        status.textContent = `Firefox refused: ${(e && e.message) || e}`;
        status.className = "status err";
      })
      .then(refresh);
  });
  // Granted or taken back elsewhere (about:addons): follow it.
  if (api.permissions.onAdded) api.permissions.onAdded.addListener(refresh);
  if (api.permissions.onRemoved) api.permissions.onRemoved.addListener(refresh);

  await refresh();
  return { refresh };
}
