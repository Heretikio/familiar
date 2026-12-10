// Settings of the media package, and the file_upload policy built from them.
//
// The checks themselves run in the native host (host/native/media.js), which
// has the file system. This file declares the settings, turns them into the
// policy object the host expects, and keeps a display copy of the credential
// rules for the settings page (a test checks it matches the host's).

const isBool = (v) => typeof v === "boolean";
const isStr = (v) => typeof v === "string" && v.length <= 20000;
const numIn = (lo, hi) => (v) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
const intIn = (lo, hi) => (v) => numIn(lo, hi)(v) && Number.isInteger(v);

export const IMAGE_RESULT_MODES = ["inline", "path", "omit"];

/** Every setting the package registers: key -> { description, default, validate }. */
export const SETTINGS = {
  upload_block_credentials: {
    default: true,
    validate: isBool,
    description:
      "file_upload refuses credential-like files: names such as .env, *.pem, *.key, id_ed25519*, folders such as .ssh and .aws, " +
      "and any file whose first 4 KB contain a private key. Default false in the open profile, true in standard and strict. " +
      "Outside the open profile an agent cannot loosen upload_* settings without the user's approval."
  },
  upload_roots: {
    default: "",
    validate: isStr,
    description:
      "Optional allowlist for file_upload: absolute folders, one per line or comma-separated. Empty (default) allows any folder."
  },
  upload_blocked_dirs: {
    default: "",
    validate: isStr,
    description: "Extra absolute folders file_upload refuses, one per line or comma-separated. Default empty."
  },
  upload_max_mb: {
    default: 10,
    validate: numIn(1, 200),
    description: "Largest combined size in MB of the files in one file_upload call (1 to 200). Default 200 in the open profile, 10 in standard and strict."
  },
  upload_allow_hardlinks: {
    default: false,
    validate: isBool,
    description: "Allow file_upload to send files that have more than one hard link. Default true in the open profile, false in standard and strict."
  },
  screenshot_ttl_s: {
    default: 300,
    validate: numIn(30, 3600),
    description: "Seconds a screenshot ID stays usable for upload_image (30 to 3600). Default 300."
  },
  screenshot_scale: {
    default: 1,
    validate: numIn(0.1, 1),
    description:
      "Default scale for computer screenshot and zoom when the call gives none (0.1 to 1). 0.5 returns half width and height, " +
      "about a quarter of the image tokens. Click coordinates stay in the full viewport frame. Default 1."
  },
  screenshot_quality: {
    default: 45,
    validate: numIn(10, 90),
    description: "JPEG quality of scaled screenshots and zooms (10 to 90). Default 45."
  },
  screenshot_scroll_offset: {
    default: true,
    validate: isBool,
    description:
      "Add the page's scroll position to the clip of every capture (screenshot, zoom, GIF frame): the browser reads a capture clip in document coordinates. " +
      "Default true. If a screenshot of a scrolled page shows the wrong part of the page, set this to false: every capture then clips at 0,0."
  },
  image_results: {
    default: "inline",
    validate: (v) => IMAGE_RESULT_MODES.includes(v),
    description:
      "How tool results carry images: \"inline\" (default), \"path\" (save each image under " +
      "~/.config/familiar/screenshots and return its path), or \"omit\" (drop images). " +
      "For models without vision and clients that cannot show images."
  },
  gif_max_frames: {
    default: 120,
    validate: intIn(2, 500),
    description: "Frames gif_creator keeps per recording (2 to 500); past this the oldest are dropped. Default 120."
  },
  gif_max_width: {
    default: 800,
    validate: intIn(240, 1600),
    description: "Width in pixels of an exported GIF (240 to 1600); height follows the viewport. Default 800."
  }
};

export function registerSettings(familiar) {
  for (const [key, s] of Object.entries(SETTINGS)) {
    familiar.registerConfig(key, { description: s.description, default: s.default, validate: s.validate });
  }
}

/**
 * The package's settings as stored for ALL tabs, for the security settings
 * (every upload_* key). familiar.config() without a tab id is meant to give this,
 * but the worker's resolvedSettings(undefined) also merges a per-tab entry
 * stored under the key "undefined", so the upload_* values are taken straight
 * from the stored defaults here. A value of the wrong type means the default.
 */
export function globalSettings(familiar) {
  const out = familiar.config();
  const core = familiar.core;
  const stored = core && core.settingsStore && core.settingsStore.default;
  if (!stored || typeof stored !== "object") return out;
  for (const [key, s] of Object.entries(SETTINGS)) {
    if (!key.startsWith("upload_")) continue;
    const v = stored[key];
    let valid = false;
    try {
      valid = v !== undefined && v !== null && !!s.validate(v);
    } catch {}
    out[key] = valid ? v : typeof familiar.configDefault === "function" ? familiar.configDefault(key) : s.default;
  }
  return out;
}

/** "a, b\nc" -> ["a", "b", "c"]: the folder-list format of upload_roots and upload_blocked_dirs. */
export function parseFolderList(text) {
  return String(text || "")
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Entries of a folder list the host will not accept: anything that is not an
 * absolute folder ("/x", "C:\\x") or one under the home folder ("~", "~/x").
 * For the settings page; the host refuses uploads while such an entry is set.
 */
export function folderListProblems(text) {
  return parseFolderList(text).filter((d) => !(d === "~" || /^~[/\\]/.test(d) || d.startsWith("/") || /^[A-Za-z]:[/\\]/.test(d) || d.startsWith("\\\\")));
}

/**
 * The policy the host's familiar_check_upload expects, from the GLOBAL settings
 * (read without a tab id, so a per-tab override cannot weaken them).
 */
export function buildUploadPolicy(cfg) {
  return {
    roots: parseFolderList(cfg.upload_roots),
    blockedDirs: parseFolderList(cfg.upload_blocked_dirs),
    blockCredentials: cfg.upload_block_credentials !== false,
    maxBytes: Math.round(Number(cfg.upload_max_mb || 10) * 1024 * 1024),
    allowHardlinks: cfg.upload_allow_hardlinks === true
  };
}

/** The setting that changes each host rule, and the next step to suggest. */
export const RULE_HINTS = {
  credentials: {
    setting: "upload_block_credentials",
    hint: "Do not upload credentials. If the user really wants this file sent, they can set upload_block_credentials to false (outside the open safety profile that needs their approval)."
  },
  blocked_dir: {
    setting: "upload_blocked_dirs",
    hint: "Pick a file outside that folder, or ask the user to change upload_blocked_dirs."
  },
  outside_roots: {
    setting: "upload_roots",
    hint: "Copy the file into one of the allowed folders, or ask the user to add its folder to upload_roots."
  },
  hardlink: {
    setting: "upload_allow_hardlinks",
    hint: "Upload a plain copy of the file, or ask the user to set upload_allow_hardlinks to true."
  },
  size: {
    setting: "upload_max_mb",
    hint: "Upload fewer or smaller files, or ask the user to raise upload_max_mb (1 to 200)."
  },
  bad_setting: {
    setting: null,
    hint: "Nothing can be uploaded until the user fixes that setting on the settings page (Uploads and capture): every folder must be absolute, or start with ~/."
  },
  not_absolute: { setting: null, hint: "Pass the absolute path of the file." },
  not_found: { setting: null, hint: "Check the path: the file must exist on this machine." },
  not_file: { setting: null, hint: "Pass a file, not a folder." },
  unreadable: { setting: null, hint: "Check the file's permissions." }
};

const HOST_ERROR_RE = /^(upload_path_denied|upload_too_large): ([\s\S]*): (credentials|blocked_dir|outside_roots|hardlink|size|bad_setting|not_absolute|not_found|not_file|unreadable|invalid|error): ([\s\S]*)$/;

/** Split the host's "<code>: <path>: <rule>: <reason>" refusal. Null when it is not one. */
export function parseHostRefusal(message) {
  const m = HOST_ERROR_RE.exec(String(message || ""));
  if (!m) return null;
  return { code: m[1], path: m[2], rule: m[3], reason: m[4] };
}

/** The refusal result a tool returns, from a parsed host refusal. */
export function refusalResult(familiar, refusal) {
  const info = RULE_HINTS[refusal.rule] || { setting: null, hint: null };
  const setting = info.setting ? ` (rule ${refusal.rule}, setting ${info.setting})` : ` (rule ${refusal.rule})`;
  return familiar.error(refusal.code, `${refusal.path}: ${refusal.reason}${setting}.`, info.hint || undefined);
}

// --- display copy of the host's credential rules ------------------------------
// Shown read-only on the settings page. test/media/settings.test.mjs checks it
// against host/native/media.js so the two cannot drift.

export const CREDENTIAL_RULES = {
  names: [".env", ".netrc", ".npmrc", ".pypirc", ".pgpass", ".htpasswd", ".git-credentials", ".envrc", "logins.json", "key4.db", "cookies.sqlite", "login data", "cookies", "local state", "web data", ".claude.json", ".histfile"],
  envAllowed: [".env.example", ".env.sample", ".env.template"],
  extensions: [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".ppk", ".kdbx"],
  prefixes: ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"],
  suffixes: ["_history"],
  folders: [".ssh", ".gnupg", ".aws", ".kube", "keychains", ".azure", ".terraform.d", ".claude", ".password-store", ".mozilla", "local extension settings", "sync extension settings"],
  fragments: [
    ".config/gcloud/",
    ".config/gh/",
    "google/chrome/",
    ".config/google-chrome/",
    "application support/chromium/",
    ".config/chromium/",
    "bravesoftware/",
    "microsoft edge/",
    "microsoft/edge/user data/",
    ".config/microsoft-edge/",
    "application support/firefox/",
    "mozilla/firefox/"
  ],
  inFolder: [
    { folder: ".aws", names: ["credentials", "config.json"] },
    { folder: ".docker", names: ["credentials", "config.json"] }
  ],
  extensionExempt: [{ ext: ".key", what: "a Keynote presentation (zip archive)" }],
  content: [
    "the first 4096 bytes contain \"-----BEGIN \" followed within 40 characters by \"PRIVATE KEY\"",
    "the file starts with \"PuTTY-User-Key-File\""
  ]
};

/** The rules as plain lines, for the settings page. */
export function credentialRuleLines() {
  const r = CREDENTIAL_RULES;
  return [
    `File names: ${r.names.join(", ")}`,
    `.env.* files, except ${r.envAllowed.join(", ")}`,
    `Extensions: ${r.extensions.map((e) => "*" + e).join(", ")}`,
    ...r.extensionExempt.map((x) => `Not refused: a *${x.ext} file that is ${x.what}`),
    `Names starting with: ${r.prefixes.map((p) => p + "*").join(", ")}`,
    `Names ending with: ${r.suffixes.map((p) => "*" + p).join(", ")}`,
    `Anything inside a folder named: ${r.folders.join(", ")} (any letter case)`,
    `Any path containing: ${r.fragments.join(", ")}`,
    ...r.inFolder.map((x) => `${x.names.join(" or ")} directly inside a ${x.folder} folder`),
    ...r.content.map((c) => `Content: ${c}`),
    "Always, whatever these settings: anything inside Familiar's own folder (~/.config/familiar)"
  ];
}
