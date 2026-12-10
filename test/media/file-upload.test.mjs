// file_upload: the host judges, the built-in attaches the real paths.
import fs from "node:fs";
import path from "node:path";
import { ok, section, done } from "../_harness.mjs";
import { mediaWorld, fakeHost, tempDir, cdpCalls, untouched, IN, OUT } from "./_world.mjs";
import { parseHostRefusal, buildUploadPolicy, parseFolderList } from "../../extension/familiar/media/upload-policy.js";

const tmp = tempDir("familiar-media-fu-");
const configDir = path.join(tmp, "config");
const files = path.join(tmp, "files");
fs.mkdirSync(files, { recursive: true });
const plain = path.join(files, "report.txt");
fs.writeFileSync(plain, "quarterly numbers\n");
const env = path.join(files, ".env");
fs.writeFileSync(env, "TOKEN=<SET>\n");
const key = path.join(files, "backup-2026");
fs.writeFileSync(key, "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n");
const link = path.join(files, "link-to-report.txt");
fs.symlinkSync(plain, link);

// The built-in stand-in does what the real one does with the paths: CDP setFileInputFiles.
function world(config = {}, native) {
  let w = null;
  w = mediaWorld({
    config,
    native: native || fakeHost(configDir),
    builtins: {
      file_upload: async (a) => {
        await w.core.cdp(a.tabId, "DOM.setFileInputFiles", { nodeId: 7, files: a.paths });
        return { content: [{ type: "text", text: `File input ${a.ref} now holds ${a.paths.join(", ")}.` }] };
      }
    }
  });
  return w;
}
const setFiles = (w) => cdpCalls(w.chrome).filter(([m]) => m === "DOM.setFileInputFiles");

try {
  section("a plain file is attached by its real path");
  let w = world();
  let r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [link] });
  ok(!r.isError && /now holds/.test(w.text(r)), `success: ${w.text(r)}`);
  const sent = setFiles(w);
  ok(sent.length === 1 && sent[0][1].files[0] === plain, "the built-in received the resolved path, not the symlink");
  ok(w.log.native[0].type === "familiar_check_upload" && w.log.native[0].policy.blockCredentials === true, "the host was asked with the default policy");

  section("credential files are refused before anything is attached");
  for (const [p, what] of [[env, ".env by name"], [key, "a private key by content"]]) {
    w = world();
    r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [plain, p] });
    const t = w.text(r);
    ok(r.isError && t.startsWith("Error [upload_path_denied]"), `${what}: ${t.split("\n")[0]}`);
    ok(/rule credentials, setting upload_block_credentials/.test(t) && /Next step:/.test(t), "the error names the rule and the setting");
    ok(setFiles(w).length === 0 && !w.reached().includes("file_upload"), "DOM.setFileInputFiles was never reached");
  }

  section("settings are honoured");
  w = world({ upload_block_credentials: false });
  r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [env] });
  ok(!r.isError && setFiles(w).length === 1, "upload_block_credentials false lets .env through");
  w = world({ upload_max_mb: 1 });
  const big = path.join(files, "big.bin");
  fs.writeFileSync(big, Buffer.alloc(1024 * 1024 + 1));
  r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [big] });
  ok(r.isError && w.text(r).startsWith("Error [upload_too_large]") && /upload_max_mb/.test(w.text(r)), "upload_max_mb caps the size");
  w = world({ upload_roots: `${path.join(tmp, "elsewhere")}\n` });
  r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [plain] });
  ok(r.isError && /outside_roots/.test(w.text(r)) && /upload_roots/.test(w.text(r)), "upload_roots limits the folders");
  w = world({ upload_roots: `${path.join(tmp, "x")}, ${files}` });
  r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [plain] });
  ok(!r.isError, "a comma-separated root list admits its folders");
  w = world({ upload_blocked_dirs: files });
  r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [plain] });
  ok(r.isError && /blocked_dir/.test(w.text(r)), "upload_blocked_dirs refuses a folder");
  const twin = path.join(files, "twin.txt");
  fs.linkSync(plain, twin);
  w = world();
  r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [twin] });
  ok(r.isError && /hardlink/.test(w.text(r)), "hard links are refused by default");
  w = world({ upload_allow_hardlinks: true });
  r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [twin] });
  ok(!r.isError, "upload_allow_hardlinks true allows them");
  fs.rmSync(twin);

  section("a per-tab override cannot weaken the upload settings");
  w = world();
  w.core.settingsStore.byTab[String(IN)] = { upload_block_credentials: false, upload_max_mb: 200 };
  r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [env] });
  ok(r.isError && /upload_path_denied/.test(w.text(r)), "upload settings are read globally");
  w = world();
  w.core.settingsStore.byTab["undefined"] = { upload_block_credentials: false };
  r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [env] });
  ok(r.isError && /upload_path_denied/.test(w.text(r)) && w.log.native[0].policy.blockCredentials === true, "nor can an entry stored under the tab key 'undefined'");
  w = world({ upload_blocked_dirs: "secrets/here" });
  r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [plain] });
  ok(r.isError && /rule bad_setting/.test(w.text(r)) && /upload_blocked_dirs/.test(w.text(r)) && setFiles(w).length === 0, `a blocked folder that is not absolute stops the upload and says so (${w.text(r).split("\n")[0]})`);
  w = world({ upload_block_credentials: "false" });
  r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [env] });
  ok(r.isError, "a string 'false' is not a boolean: the default (on) applies");

  section("the host unreachable fails closed");
  w = world({}, async () => {
    throw new Error("Native host not connected");
  });
  r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [plain] });
  ok(r.isError && /Could not check the paths/.test(w.text(r)) && setFiles(w).length === 0, "refused, nothing attached");
  w = world({}, async () => ({ files: [] }));
  r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [plain] });
  ok(r.isError && setFiles(w).length === 0, "a reply without the files is refused too");
  w = world({}, async () => ({ files: [{ path: "/some/other/file", realPath: env, size: 1 }], totalBytes: 1 }));
  r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [plain] });
  ok(r.isError && setFiles(w).length === 0, "a reply about some other path is refused too");

  section("a tab outside the group never reaches the host");
  w = world();
  r = await w.call("file_upload", { tabId: OUT, ref: "ref_1", paths: [plain] });
  ok(w.text(r) === `Tab ${OUT} is not in the MCP group.`, "the group check text");
  ok(w.log.native.length === 0 && untouched(w.chrome, OUT), "no host request, no debugger");

  section("argument checks");
  w = world();
  r = await w.call("file_upload", { tabId: IN, ref: "ref_1", paths: [] });
  ok(r.isError && /invalid_args/.test(w.text(r)) && w.log.native.length === 0, "empty paths");
  r = await w.call("file_upload", { tabId: IN, paths: [plain] });
  ok(r.isError && /invalid_args/.test(w.text(r)), "missing ref");

  section("helpers");
  ok(parseFolderList(" /a, /b\n\n/c ,").join("|") === "/a|/b|/c", "folder lists split on commas and lines");
  const pol = buildUploadPolicy({ upload_max_mb: 2, upload_roots: "/r", upload_blocked_dirs: "", upload_block_credentials: true, upload_allow_hardlinks: false });
  ok(pol.maxBytes === 2 * 1024 * 1024 && pol.roots[0] === "/r" && pol.blockedDirs.length === 0, "policy from settings");
  const pr = parseHostRefusal("upload_path_denied: /odd: name/x.pem: credentials: looks like a credential file: file name ends with .pem");
  ok(pr && pr.path === "/odd: name/x.pem" && pr.rule === "credentials", "a path containing ': ' still parses");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
done();
