// checkUploadPaths against a real temp directory, and the familiar_check_upload
// handler with a fake ctx. Never touches the real home directory.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkUploadPaths, handlers, isInside, normalizePolicy, credentialNameReason, credentialContentReason, expandHome } from "../../native/media.js";

let pass = 0;
let fail = 0;
function ok(cond, msg) {
  if (cond) pass++;
  else fail++;
  console.log((cond ? "  PASS " : "  FAIL ") + msg);
}

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "familiar-media-upload-")));
const p = (...parts) => path.join(tmp, ...parts);
const write = (rel, content = "hello world\n") => {
  const f = p(rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
  return f;
};
const base = { blockCredentials: true, maxBytes: 10 * 1024 * 1024, allowHardlinks: false, roots: [], blockedDirs: [] };
const check = (paths, extra = {}) => checkUploadPaths(paths, { ...base, ...extra }, fs);

try {
  console.log("== basic ==");
  const plain = write("docs/report.txt");
  let r = check([plain]);
  ok(r.ok && r.files[0].realPath === plain && r.files[0].size === 12 && r.totalBytes === 12, "a plain file is allowed and reported with its real path and size");
  r = check(["docs/report.txt"]);
  ok(!r.ok && r.rule === "not_absolute" && /^upload_path_denied: docs\/report.txt: not_absolute: /.test(r.error), "a relative path is refused");
  r = check([p("nope.txt")]);
  ok(!r.ok && r.rule === "not_found", "a missing file is refused");
  r = check([p("docs")]);
  ok(!r.ok && r.rule === "not_file", "a directory is refused");
  r = check([]);
  ok(!r.ok, "an empty list is refused");

  console.log("== credential names ==");
  const refusedNames = [
    ".env", ".env.local", ".env.production", "server.pem", "tls.key", "cert.p12", "cert.pfx", "store.jks", "app.keystore",
    "putty.ppk", "vault.kdbx", "id_rsa", "id_rsa.pub", "id_dsa", "id_ecdsa", "id_ed25519", "id_ed25519_work", ".netrc", ".npmrc",
    ".pypirc", ".pgpass", ".htpasswd", ".git-credentials", "SERVER.PEM", ".ENV",
    ".envrc", "logins.json", "key4.db", "cookies.sqlite", "Login Data",
    "Cookies", "Local State", "Web Data", ".claude.json", ".zsh_history", ".bash_history", ".python_history", ".histfile"
  ];
  for (const name of refusedNames) {
    const f = write(`names/${name}`);
    r = check([f]);
    ok(!r.ok && r.rule === "credentials" && r.code === "upload_path_denied", `${name} is refused by name`);
    fs.rmSync(f);
  }
  for (const name of [".env.example", ".env.sample", ".env.template", "notes.txt", "keys.txt", "environment.md", "login data.csv", "cookies.txt", "my-logins.json"]) {
    const f = write(`names/${name}`);
    r = check([f]);
    ok(r.ok, `${name} is allowed`);
    fs.rmSync(f);
  }
  const folderCases = [
    ".ssh/config", ".gnupg/pubring.kbx", ".aws/notes.txt", ".kube/config", "Library/Keychains/login.db", ".config/gcloud/application_default_credentials.json", ".docker/config.json", ".SSH/known_hosts",
    ".claude/.credentials.json", ".config/gh/hosts.yml", ".terraform.d/credentials.tfrc.json", ".azure/msal_token_cache.json", ".password-store/bank.gpg",
    "Library/Application Support/Google/Chrome/Default/Local Extension Settings/abcdefghijklmnopabcdefghijklmnop/000003.log",
    "Library/Application Support/Google/Chrome/Default/Preferences",
    "Library/Application Support/BraveSoftware/Brave-Browser/Default/History",
    "Library/Application Support/Microsoft Edge/Default/History",
    "Library/Application Support/Firefox/Profiles/x.default/places.sqlite",
    ".config/google-chrome/Default/History", ".config/chromium/Default/History", ".mozilla/firefox/x.default/places.sqlite",
    "AppData/Local/Google/Chrome/User Data/Default/History", "AppData/Local/Microsoft/Edge/User Data/Default/History"
  ];
  for (const rel of folderCases) {
    const f = write(`home/${rel}`);
    r = check([f]);
    ok(!r.ok && r.rule === "credentials", `${rel} is refused by folder`);
  }
  r = check([write("home/projects/history.txt")]);
  ok(r.ok, "an ordinary file named history.txt is allowed (only *_history names are refused)");
  r = check([write("home/projects/chrome/notes.txt")]);
  ok(r.ok, "a project folder named chrome is allowed (only browser profile roots are refused)");
  r = check([write("home/.docker/other.json")]);
  ok(r.ok, ".docker/other.json is allowed (only credentials and config.json are refused there)");

  console.log("== credential content ==");
  const keyUnrelated = write("vault-keys/backup-2026", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----\n");
  r = check([keyUnrelated]);
  ok(!r.ok && r.rule === "credentials" && /private key/.test(r.reason), "a private key under an unrelated name is refused by content");
  r = check([write("vault-keys/rsa-old", "junk\n-----BEGIN RSA PRIVATE KEY-----\nMII\n")]);
  ok(!r.ok && r.rule === "credentials", "an RSA private key after other text is refused");
  r = check([write("vault-keys/enc", "-----BEGIN ENCRYPTED PRIVATE KEY-----\n")]);
  ok(!r.ok, "an encrypted PKCS#8 key is refused");
  r = check([write("vault-keys/work", "PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\n")]);
  ok(!r.ok && /PuTTY/.test(r.reason), "a PuTTY key is refused by content");
  r = check([write("docs/prose.md", "Never share your private key. The -----BEGIN marker is explained in chapter 4.\n")]);
  ok(r.ok, "a text file that mentions 'private key' in prose is allowed");
  r = check([write("docs/cert.txt", "-----BEGIN CERTIFICATE-----\nMII\n-----END CERTIFICATE-----\n")]);
  ok(r.ok, "a certificate (no private key) is allowed");
  const far = write("docs/far.txt", "-----BEGIN " + "x".repeat(60) + " PRIVATE KEY");
  ok(check([far]).ok, "PRIVATE KEY more than 40 characters after BEGIN is not a match");

  r = check([write("vault-keys/bom", "\ufeffPuTTY-User-Key-File-2: ssh-rsa\n")]);
  ok(!r.ok && /PuTTY/.test(r.reason), "a PuTTY key behind a byte order mark is refused");
  ok(credentialContentReason(Buffer.from("\n\nPuTTY-User-Key-File-3: x")) !== null && credentialContentReason(Buffer.from("see PuTTY-User-Key-File docs")) === null, "PuTTY marker only counts at the start");

  console.log("== *.key that is a Keynote deck ==");
  const deck = write("slides/Q4 review.key", Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64)]));
  r = check([deck]);
  ok(r.ok, "a .key file that is a zip archive (Keynote) is allowed");
  r = check([write("slides/server.key", "0\u0082\u0004 DER or anything that is not a zip")]);
  ok(!r.ok && r.rule === "credentials", "any other .key file is still refused by name");
  r = check([write("slides/zip.pem", Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]))]);
  ok(!r.ok && r.rule === "credentials", "the zip exemption is for .key only");

  console.log("== symlinks ==");
  const envFile = write("secret/.env", "TOKEN=<SET>\n");
  fs.symlinkSync(envFile, p("docs/innocent.txt"));
  r = check([p("docs/innocent.txt")]);
  ok(!r.ok && r.rule === "credentials" && /resolves to/.test(r.path), "a symlink to a refused file is refused, naming the real path");
  const outside = write("outside/data.csv", "a,b\n");
  fs.mkdirSync(p("root"), { recursive: true });
  fs.symlinkSync(outside, p("root/link.csv"));
  r = check([p("root/link.csv")], { roots: [p("root")] });
  ok(!r.ok && r.rule === "outside_roots", "a symlink out of an allowed root is refused");
  const inRoot = write("root/ok.csv", "a\n");
  r = check([inRoot], { roots: [p("root")] });
  ok(r.ok, "a file inside the root is allowed");

  console.log("== roots and blocked folders ==");
  const bc = write("a/bc/x.txt");
  r = check([bc], { roots: [p("a/b")] });
  ok(!r.ok && r.rule === "outside_roots", "root /a/b does not admit /a/bc/x");
  r = check([bc], { roots: [p("a/b"), p("a/bc")] });
  ok(r.ok, "root /a/bc admits /a/bc/x");
  r = check([bc], { roots: [p("a/bc") + path.sep] });
  ok(r.ok, "a root with a trailing separator still matches");
  r = check([bc], { blockedDirs: [p("a")] });
  ok(!r.ok && r.rule === "blocked_dir", "a blocked folder refuses files inside it");
  r = check([bc], { blockedDirs: [p("a/b")] });
  ok(r.ok, "blocked /a/b does not refuse /a/bc/x");
  ok(isInside("/A/B/c", "/a/b", { caseInsensitive: true, sep: "/" }) && !isInside("/A/B/c", "/a/b", { caseInsensitive: false, sep: "/" }), "case-insensitive matching is a policy switch");

  console.log("== folder settings: ~ and entries that cannot be applied ==");
  const home = p("fakehome");
  const inHome = write("fakehome/private/keys/notes.txt");
  r = check([inHome], { blockedDirs: ["~/private/keys"], home });
  ok(!r.ok && r.rule === "blocked_dir", "~/folder in upload_blocked_dirs means the home folder");
  r = check([inHome], { roots: ["~"], home });
  ok(r.ok, "~ alone as a root admits the home folder");
  r = check([plain], { roots: ["~"], home });
  ok(!r.ok && r.rule === "outside_roots", "and nothing outside it");
  ok(expandHome("~/a/b", "/h") === path.join("/h", "a", "b") && expandHome("~x", "/h") === "~x" && expandHome("/abs", "/h") === "/abs", "expandHome leaves other paths alone");
  r = check([plain], { blockedDirs: ["private/keys"] });
  ok(!r.ok && r.rule === "bad_setting" && /upload_blocked_dirs/.test(r.reason) && /private\/keys/.test(r.reason), "a relative blocked folder refuses the upload instead of protecting nothing");
  r = check([plain], { roots: ["docs"] });
  ok(!r.ok && r.rule === "bad_setting" && /upload_roots/.test(r.reason), "a relative root is refused the same way");

  console.log("== hard links ==");
  const orig = write("hl/orig.txt", "data\n");
  fs.linkSync(orig, p("hl/twin.txt"));
  r = check([p("hl/twin.txt")]);
  ok(!r.ok && r.rule === "hardlink", "a file with two hard links is refused");
  r = check([p("hl/twin.txt")], { allowHardlinks: true });
  ok(r.ok, "it is allowed when upload_allow_hardlinks is on");

  console.log("== size ==");
  const big = write("size/big.bin", Buffer.alloc(3000));
  const small = write("size/small.bin", Buffer.alloc(1000));
  r = check([small, big], { maxBytes: 3500 });
  ok(!r.ok && r.code === "upload_too_large" && r.rule === "size" && r.path === big, "the combined size cap refuses the file that crosses it");
  r = check([small, big], { maxBytes: 4000 });
  ok(r.ok && r.totalBytes === 4000, "exactly at the cap is allowed");

  console.log("== rule off ==");
  r = check([envFile, keyUnrelated], { blockCredentials: false });
  ok(r.ok && r.files.length === 2, "with upload_block_credentials off, .env and a key are allowed");

  console.log("== policy defaults fail closed ==");
  const np = normalizePolicy(undefined);
  ok(np.blockCredentials === true && np.maxBytes === 10 * 1024 * 1024 && np.allowHardlinks === false, "a missing policy means the strict defaults");
  r = checkUploadPaths([envFile], {}, fs);
  ok(!r.ok, "an empty policy still refuses .env");
  ok(credentialNameReason("/x/y/.Env.Local", "/") !== null, "names compare case-insensitively");

  console.log("== the credential rule comes before the folder rules ==");
  r = check([envFile], { roots: [p("root")], blockedDirs: [p("secret")] });
  ok(!r.ok && r.rule === "credentials", "a credential file is reported as one, whatever the folder rules say");

  console.log("== handler ==");
  const replies = [];
  const ctx = { configDir: p("config"), reply: (msg, payload) => replies.push({ msg, payload }) };
  handlers.familiar_check_upload({ id: "nr_1", type: "familiar_check_upload", paths: [plain], policy: base }, ctx);
  ok(replies[0].payload.ok === true && replies[0].payload.result.files[0].realPath === plain && replies[0].payload.result.totalBytes === 12, "familiar_check_upload replies with files and totalBytes");
  handlers.familiar_check_upload({ id: "nr_2", type: "familiar_check_upload", paths: [envFile], policy: base }, ctx);
  ok(replies[1].payload.ok === false && /^upload_path_denied: .*\.env: credentials: /.test(replies[1].payload.error), "a refusal is '<code>: <path>: <rule>: <reason>'");
  const inFake = write("fakehome/familiar-test-no-such-folder/notes.txt");
  ok(!check([inFake], { blockedDirs: ["~/familiar-test-no-such-folder"], home }).ok, "(with the test seam, that folder is blocked)");
  handlers.familiar_check_upload({ id: "nr_3", type: "familiar_check_upload", paths: [inFake], policy: { ...base, blockedDirs: ["~/familiar-test-no-such-folder"], home } }, ctx);
  ok(replies[2].payload.ok === true, "a message cannot move the home folder (the policy's home is ignored)");
  handlers.familiar_check_upload({ id: "nr_4", type: "familiar_check_upload", paths: [plain] }, ctx);
  ok(replies[3].payload.ok === true, "a message without a policy is judged with the strict defaults");
  handlers.familiar_check_upload({ id: "nr_5", type: "familiar_check_upload", paths: "x", policy: null }, ctx);
  ok(replies[4].payload.ok === false, "paths that are not a list are refused, not thrown");

  console.log("== Familiar's own folder ==");
  const recording = write("config/recordings/r1.json", "{}");
  handlers.familiar_check_upload({ id: "nr_6", type: "familiar_check_upload", paths: [recording], policy: { ...base, blockCredentials: false } }, ctx);
  ok(replies[5].payload.ok === false && /: own_folder: /.test(replies[5].payload.error), "a file in the host's config folder is refused, even with upload_block_credentials off");
  handlers.familiar_check_upload({ id: "nr_7", type: "familiar_check_upload", paths: [recording], policy: { ...base, ownDirs: [] } }, ctx);
  ok(replies[6].payload.ok === false, "a message cannot clear the own-folder list");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exitCode = 1;
