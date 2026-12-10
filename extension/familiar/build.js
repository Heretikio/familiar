// The build id: one short hash over every file of the extension, so the
// operator (host/doctor.js --reload) can tell whether the code running in the
// browser is the code in this checkout. The extension computes it from its own
// packaged files when the worker starts; doctor computes it from the folder on
// disk; both read the list in build-files.json and hash the same way.
//
// Pure: the caller supplies how to read a file and how to hash bytes.

export const BUILD_LIST = "build-files.json";
/**
 * The build id stamped into the worker's own code. The worker cannot tell
 * which code it runs by hashing its files: Chrome keeps running the worker
 * it registered while an unpacked extension's files on disk change, and a
 * fetch reads the files on disk. A value inside an imported module is part
 * of the running code, so it is what the worker reports.
 */
export const BUILD_STAMP = "familiar/build-id.js";

/** The text of familiar/build-id.js for a build id. */
export function stampSource(id) {
  return (
    "// Written by node host/build-list.js: the build id of the code this file ships with.\n" +
    "// Not part of the hashed files (it would change its own hash). Do not edit.\n" +
    `export const LOADED_BUILD = "${id}";\n`
  );
}

const enc = new TextEncoder();

/**
 * hex SHA-256 per file, then one over the "path hash" lines, cut to 12
 * characters. readBytes(path) -> Uint8Array; sha256Hex(bytes) -> hex string.
 * A file that cannot be read counts as the text "missing", so the hash still
 * differs from a full build.
 */
export async function buildHash(files, readBytes, sha256Hex) {
  const lines = [];
  for (const file of files) {
    let digest = "missing";
    try {
      digest = await sha256Hex(await readBytes(file));
    } catch {}
    lines.push(`${file} ${digest}`);
  }
  return (await sha256Hex(enc.encode(lines.join("\n")))).slice(0, 12);
}

/** The file list from build-files.json's parsed content. */
export function buildFiles(listJson) {
  const files = listJson && Array.isArray(listJson.files) ? listJson.files : [];
  return files.filter((f) => typeof f === "string" && f && !f.includes(".."));
}
