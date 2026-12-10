// Media package: native-host side.
//
// Two messages from the extension:
//
//   familiar_check_upload  judge the paths file_upload was given against the
//                      upload policy (credential files, folders, size). The
//                      checks need the file system, which the extension does
//                      not have, so they run here.
//   familiar_save_file     write an exported GIF under <configDir>/gifs/.
//
// checkUploadPaths() is pure apart from the fs object it is handed, so tests
// run it against a temp directory.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// --- credential rules --------------------------------------------------------
//
// Kept as data so the extension's settings page and docs/guide/media.md can show
// exactly what is refused (test/media checks the extension's copy matches).

/** Base names refused outright (compared lower-case). */
export const CREDENTIAL_NAMES = [
  ".env",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".pgpass",
  ".htpasswd",
  ".git-credentials",
  // direnv's environment file, and the stores browsers keep saved passwords
  // and session cookies in (Firefox, Chromium).
  ".envrc",
  "logins.json",
  "key4.db",
  "cookies.sqlite",
  "login data",
  "cookies",
  "local state",
  "web data",
  // Claude Code's account file, and zsh's history file under its other name.
  ".claude.json",
  ".histfile"
];
/** .env.<anything> is refused, except these templates that hold no secrets. */
export const ENV_ALLOWED = [".env.example", ".env.sample", ".env.template"];
/** File extensions refused (compared lower-case). */
export const CREDENTIAL_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".ppk", ".kdbx"];
/** Base-name prefixes refused (SSH private keys, and their .pub twins). */
export const CREDENTIAL_PREFIXES = ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"];
/** Base-name endings refused (shell and REPL history: .zsh_history, .bash_history, ...). */
export const CREDENTIAL_SUFFIXES = ["_history"];
/**
 * A folder with one of these names anywhere in the real path refuses the file.
 * "local extension settings" and "sync extension settings" are where Chromium
 * keeps extensions' storage, this extension's saved API keys included.
 */
export const CREDENTIAL_FOLDERS = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  "keychains",
  ".azure",
  ".terraform.d",
  ".claude",
  ".password-store",
  ".mozilla",
  "local extension settings",
  "sync extension settings"
];
/**
 * Path fragments refused anywhere in the real path: cloud CLI logins, and the
 * profile folders of the browsers Familiar runs in (macOS, Linux, Windows).
 */
export const CREDENTIAL_FRAGMENTS = [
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
];
/** Files with this name directly inside a folder of the given name. */
export const CREDENTIAL_IN_FOLDER = [
  { folder: ".aws", names: ["credentials", "config.json"] },
  { folder: ".docker", names: ["credentials", "config.json"] }
];
/** How much of each file the content check reads. */
export const CONTENT_SNIFF_BYTES = 4096;

const PRIVATE_KEY_RE = /-----BEGIN [\s\S]{0,40}?PRIVATE KEY/;
const PUTTY_PREFIX = "PuTTY-User-Key-File";
/**
 * Extensions that are a credential format AND an everyday document format. A
 * file with one of them is let through the name rule when its first bytes show
 * the document format. Today: *.key that is a zip archive is a Keynote
 * presentation (a private key is text or DER, never a zip).
 */
export const CREDENTIAL_EXTENSION_EXEMPT = [{ ext: ".key", magic: [0x50, 0x4b, 0x03, 0x04], what: "a Keynote presentation (zip archive)" }];

/**
 * Why a real path looks like a credential, by name or folder, or null.
 * `real` is an absolute, symlink-free path.
 */
export function credentialNameReason(real, sep = path.sep, head = null) {
  const norm = real.split(sep).join("/");
  const lower = norm.toLowerCase();
  const parts = lower.split("/").filter(Boolean);
  const base = parts[parts.length - 1] || "";
  const parent = parts[parts.length - 2] || "";

  if (CREDENTIAL_NAMES.includes(base)) return `file name ${base}`;
  if (base.startsWith(".env.") && !ENV_ALLOWED.includes(base)) return `file name ${base} (.env.*)`;
  for (const ext of CREDENTIAL_EXTENSIONS) {
    if (!base.endsWith(ext)) continue;
    const exempt = CREDENTIAL_EXTENSION_EXEMPT.find((x) => x.ext === ext);
    if (exempt && head && head.length >= exempt.magic.length && exempt.magic.every((b, i) => head[i] === b)) continue;
    return `file name ends with ${ext}`;
  }
  for (const pre of CREDENTIAL_PREFIXES) if (base.startsWith(pre)) return `file name starts with ${pre}`;
  for (const suf of CREDENTIAL_SUFFIXES) if (base.endsWith(suf)) return `file name ends with ${suf}`;
  for (const rule of CREDENTIAL_IN_FOLDER) {
    if (parent === rule.folder && rule.names.includes(base)) return `${base} inside a ${rule.folder} folder`;
  }
  for (const dir of parts.slice(0, -1)) {
    if (CREDENTIAL_FOLDERS.includes(dir)) return `inside a ${dir} folder`;
  }
  for (const frag of CREDENTIAL_FRAGMENTS) if (lower.includes(`/${frag}`)) return `inside ${frag}`;
  return null;
}

/** Why the first bytes of a file look like a private key, or null. */
export function credentialContentReason(head) {
  let s = Buffer.isBuffer(head) ? head.toString("latin1") : String(head || "");
  // A UTF-8 byte order mark (as latin1) or leading blank lines must not hide a PuTTY key.
  s = s.replace(/^(?:\u00ef\u00bb\u00bf|\ufeff)?\s*/, "");
  if (s.startsWith(PUTTY_PREFIX)) return "content is a PuTTY private key";
  if (PRIVATE_KEY_RE.test(s)) return "content contains a private key (-----BEGIN ... PRIVATE KEY)";
  return null;
}

function readHead(fsys, file, n) {
  const fd = fsys.openSync(file, "r");
  try {
    const buf = Buffer.alloc(n);
    const got = fsys.readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, got);
  } finally {
    fsys.closeSync(fd);
  }
}

function realpathOf(fsys, p) {
  const rp = fsys.realpathSync && fsys.realpathSync.native ? fsys.realpathSync.native : fsys.realpathSync;
  return rp.call(fsys.realpathSync, p);
}

/** "~" and "~/x" mean the home folder, as a person typing a folder expects. */
export function expandHome(dir, home = os.homedir()) {
  const d = String(dir).trim();
  if (d === "~") return home;
  if (d.startsWith("~/") || d.startsWith("~\\")) return path.join(home, d.slice(2));
  return d;
}

/**
 * Resolve a configured folder: its real path when it exists, else as written.
 * Null when it is not absolute: a relative folder would be read against the
 * native host's working directory and silently protect nothing.
 */
function resolveFolder(fsys, dir, home) {
  const expanded = expandHome(dir, home);
  if (!path.isAbsolute(expanded)) return null;
  const abs = path.resolve(expanded);
  try {
    return realpathOf(fsys, abs);
  } catch {
    return abs;
  }
}

/** True when `file` is `dir` or inside it (separator boundary: /a/b never admits /a/bc). */
export function isInside(file, dir, { caseInsensitive = false, sep = path.sep } = {}) {
  let f = file;
  let d = dir.length > 1 && dir.endsWith(sep) ? dir.slice(0, -1) : dir;
  if (caseInsensitive) {
    f = f.toLowerCase();
    d = d.toLowerCase();
  }
  if (f === d) return true;
  return f.startsWith(d.endsWith(sep) ? d : d + sep);
}

/** Fill in a policy, failing closed: anything missing means the strict value. */
export function normalizePolicy(policy = {}) {
  const p = policy && typeof policy === "object" ? policy : {};
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : []);
  return {
    roots: list(p.roots),
    blockedDirs: list(p.blockedDirs),
    blockCredentials: p.blockCredentials !== false,
    maxBytes: Number.isFinite(p.maxBytes) && p.maxBytes > 0 ? p.maxBytes : 10 * 1024 * 1024,
    allowHardlinks: p.allowHardlinks === true,
    ownDirs: list(p.ownDirs),
    caseInsensitive: typeof p.caseInsensitive === "boolean" ? p.caseInsensitive : process.platform === "darwin" || process.platform === "win32",
    home: typeof p.home === "string" && path.isAbsolute(p.home) ? p.home : os.homedir()
  };
}

function deny(code, file, rule, reason) {
  return { ok: false, code, path: file, rule, reason, error: `${code}: ${file}: ${rule}: ${reason}` };
}

/**
 * Judge each path, in this order: (a) absolute, existing regular file after
 * resolving symlinks (the REAL path is judged from then on); (a2) never a file
 * in Familiar's own folder (policy.ownDirs: recordings, audits, screenshots,
 * config), whatever the settings; (b) credential names, folders and content; (c) blocked folders; (d) allowed roots;
 * (e) hard links; (f) combined size.
 *
 * Returns { ok: true, files: [{ path, realPath, size }], totalBytes } or
 * { ok: false, code, path, rule, reason, error }.
 */
export function checkUploadPaths(paths, policyIn, fsys = fs) {
  const policy = normalizePolicy(policyIn);
  const cmp = { caseInsensitive: policy.caseInsensitive };
  if (!Array.isArray(paths) || paths.length === 0) {
    return deny("upload_path_denied", "(none)", "invalid", "paths must be a non-empty array of absolute paths");
  }
  // A folder setting that cannot be applied refuses every upload (fail closed),
  // loudly, instead of being skipped.
  for (const [setting, list] of [["upload_roots", policy.roots], ["upload_blocked_dirs", policy.blockedDirs]]) {
    const bad = list.find((d) => resolveFolder(fsys, d, policy.home) === null);
    if (bad !== undefined) {
      return deny("upload_path_denied", "(settings)", "bad_setting", `${setting} has an entry that is not an absolute folder: ${bad}`);
    }
  }
  const roots = policy.roots.map((d) => resolveFolder(fsys, d, policy.home));
  const blocked = policy.blockedDirs.map((d) => resolveFolder(fsys, d, policy.home));
  const own = policy.ownDirs.map((d) => resolveFolder(fsys, d, policy.home)).filter(Boolean);
  const files = [];
  let totalBytes = 0;

  for (const given of paths) {
    if (typeof given !== "string" || !given) return deny("upload_path_denied", String(given), "invalid", "not a path");
    // (a)
    if (!path.isAbsolute(given)) return deny("upload_path_denied", given, "not_absolute", "the path must be absolute");
    let real;
    try {
      real = realpathOf(fsys, given);
    } catch {
      return deny("upload_path_denied", given, "not_found", "no such file");
    }
    let st;
    try {
      st = fsys.statSync(real);
    } catch {
      return deny("upload_path_denied", given, "not_found", "no such file");
    }
    if (!st.isFile()) return deny("upload_path_denied", given, "not_file", "not a regular file");
    const shown = real === given ? given : `${given} (resolves to ${real})`;

    // (a2)
    const mine = own.find((d) => isInside(real, d, cmp));
    if (mine) return deny("upload_path_denied", shown, "own_folder", `inside Familiar's own folder ${mine} (recordings, audits and settings are never uploaded)`);
    // (b)
    if (policy.blockCredentials) {
      let head = null;
      let headError = null;
      try {
        head = readHead(fsys, real, CONTENT_SNIFF_BYTES);
      } catch (e) {
        headError = e;
      }
      const byName = credentialNameReason(real, path.sep, head);
      if (byName) return deny("upload_path_denied", shown, "credentials", `looks like a credential file: ${byName}`);
      if (headError) {
        return deny("upload_path_denied", shown, "unreadable", `could not read the file to check it (${headError.code ? headError.code : "error"})`);
      }
      const byContent = credentialContentReason(head);
      if (byContent) return deny("upload_path_denied", shown, "credentials", `looks like a credential file: ${byContent}`);
    }
    // (c)
    const hit = blocked.find((d) => isInside(real, d, cmp));
    if (hit) return deny("upload_path_denied", shown, "blocked_dir", `inside the blocked folder ${hit}`);
    // (d)
    if (roots.length && !roots.some((d) => isInside(real, d, cmp))) {
      return deny("upload_path_denied", shown, "outside_roots", `not inside any allowed folder (${roots.join(", ")})`);
    }
    // (e)
    if (!policy.allowHardlinks && st.nlink > 1) {
      return deny("upload_path_denied", shown, "hardlink", `the file has ${st.nlink} hard links`);
    }
    // (f)
    totalBytes += st.size;
    if (totalBytes > policy.maxBytes) {
      return deny(
        "upload_too_large",
        shown,
        "size",
        `the files add up to ${totalBytes} bytes, over the ${policy.maxBytes} byte limit`
      );
    }
    files.push({ path: given, realPath: real, size: st.size });
  }
  return { ok: true, files, totalBytes };
}

// --- saving exported files -----------------------------------------------------

/** Folders familiar_save_file may write into, under the config directory. */
export const SAVE_FOLDERS = ["gifs"];
// The extension sends at most 40 MB (a native message is limited to 64 MiB and
// base64 adds a third); this is the same limit, checked again on this side.
const MAX_SAVE_BYTES = 40 * 1024 * 1024;

function timestampName() {
  return `recording-${new Date().toISOString().replace(/[:.]/g, "-")}.gif`;
}

/**
 * The file name a requested name becomes, or null when it must be refused.
 * Path separators are refused rather than cleaned: a caller that sends one is
 * trying to leave the folder.
 */
export function sanitizeSaveName(name, folder = "gifs") {
  if (name === undefined || name === null || name === "") return timestampName();
  const s = String(name);
  if (/[/\\]/.test(s) || s.includes("\0")) return null;
  let out = s.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  if (!out || /^[._-]*$/.test(out)) return null;
  if (folder === "gifs") {
    // Cut the stem, not the ending: a long name must still end in .gif.
    out = out.replace(/\.gif$/i, "").slice(0, 116).replace(/\.+$/, "") + ".gif";
    if (out === ".gif") return null;
    return out;
  }
  return out.slice(0, 120);
}

/**
 * Write b64 to <configDir>/<folder>/<name> without ever overwriting: an
 * existing name gets -2, -3 ... before the extension. Returns the path.
 */
export function saveFile({ configDir, folder, filename, b64 }, fsys = fs) {
  if (!SAVE_FOLDERS.includes(folder)) throw new Error(`folder must be one of: ${SAVE_FOLDERS.join(", ")}`);
  if (!configDir || !path.isAbsolute(configDir)) throw new Error("no config directory");
  const name = sanitizeSaveName(filename, folder);
  if (!name) throw new Error("filename must be a plain file name (letters, digits, . _ -), without folders");
  const data = String(b64 || "").replace(/^data:[^;]+;base64,/, "");
  if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error("empty or malformed data");
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > MAX_SAVE_BYTES) throw new Error(`file too large (${bytes.length} bytes)`);
  // gifs/ holds GIFs only: this message must not become a way to write other content.
  if (folder === "gifs" && !/^GIF8[79]a/.test(bytes.subarray(0, 6).toString("latin1"))) throw new Error("the data is not a GIF");

  const dir = path.join(configDir, folder);
  fsys.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A folder replaced by a symlink could send the write anywhere.
  if (fsys.lstatSync(dir).isSymbolicLink()) throw new Error(`${dir} is a symbolic link; refusing to write through it`);

  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; n < 1000; n++) {
    const file = path.join(dir, n === 1 ? name : `${stem}-${n}${ext}`);
    let fd;
    try {
      // "wx" fails when the file exists: never overwrites. Owner-only: a
      // recording can show account details.
      fd = fsys.openSync(file, "wx", 0o600);
    } catch (e) {
      if (e && e.code === "EEXIST") continue;
      throw e;
    }
    let failed = null;
    try {
      // writeSync may write less than it was given: loop until all of it is out.
      let off = 0;
      while (off < bytes.length) off += fsys.writeSync(fd, bytes, off, bytes.length - off);
    } catch (e) {
      failed = e;
    }
    try {
      fsys.closeSync(fd);
    } catch (e) {
      failed = failed || e;
    }
    if (failed) {
      // Do not leave half a GIF behind under a name that looks finished.
      try {
        fsys.unlinkSync(file);
      } catch {}
      throw failed;
    }
    return file;
  }
  throw new Error("too many files with that name");
}

export const handlers = {
  familiar_check_upload(msg, ctx) {
    let res;
    try {
      // `home` is a test seam of checkUploadPaths; a message never sets it.
      const { home: _ignored, ownDirs: _own, ...policy } = (msg && msg.policy && typeof msg.policy === "object" ? msg.policy : {});
      res = checkUploadPaths(msg && msg.paths, { ...policy, ownDirs: ctx.configDir ? [ctx.configDir] : [] }, fs);
    } catch (e) {
      res = deny("upload_path_denied", "(unknown)", "error", String((e && e.message) || e));
    }
    if (res.ok) ctx.reply(msg, { ok: true, result: { files: res.files, totalBytes: res.totalBytes } });
    else ctx.reply(msg, { ok: false, error: res.error });
  },

  familiar_save_file(msg, ctx) {
    try {
      const file = saveFile({ configDir: ctx.configDir, folder: msg && msg.folder, filename: msg && msg.filename, b64: msg && msg.b64 });
      ctx.reply(msg, { ok: true, result: file });
    } catch (e) {
      ctx.reply(msg, { ok: false, error: String((e && e.message) || e) });
    }
  }
};
