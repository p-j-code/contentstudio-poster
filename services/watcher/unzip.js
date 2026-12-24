// Unpacks an uploaded ZIP. A piece named `<key>` arrives as `<key>.zip` and contains exactly one
// folder, also named `<key>`. Anything else is refused before a single file is written.

const fs = require("fs");
const path = require("path");
const AdmZip = require("adm-zip");
const { isValidPieceKey } = require("@contentstudio/shared");

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;

// Unix archives keep the file type in the upper half of this field. Zero means "not set".
function isRegularEntry(entry) {
  const type = (Number(entry?.header?.attr || 0) >>> 16) & 0o170000;
  return type === 0 || type === 0o040000 || type === 0o100000;
}

// Returns what is wrong with the archive, or null.
function zipProblem(entries, pieceKey) {
  if (!isValidPieceKey(pieceKey)) return "zip filename does not identify a piece";
  if (!Array.isArray(entries) || entries.length === 0) return "zip archive is empty";

  for (const entry of entries) {
    const name = String(entry?.entryName || "");
    // A folder may end with one slash. No other part of the path may be empty.
    const segments = (entry?.isDirectory ? name.replace(/\/$/, "") : name).split("/");
    if (
      CONTROL_CHARACTERS.test(name) ||
      name.includes("\\") ||
      /^[A-Za-z]:/.test(name) ||
      segments.some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
      return `unsafe zip entry path: ${name || "(empty)"}`;
    }
    if (segments[0] !== pieceKey) {
      return `zip entry is outside the named piece folder: ${name}`;
    }
    if (segments.length === 1 && !entry.isDirectory) {
      return `named piece must be a folder, not a file: ${name}`;
    }
    if (!isRegularEntry(entry)) return `special zip entry is not allowed: ${name}`;
  }
  return null;
}

// macOS adds these to folders and archives.
function removeMacFiles(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.name === ".DS_Store" || entry.name === "__MACOSX") {
      fs.rmSync(target, { recursive: true, force: true });
    } else if (entry.isDirectory()) {
      removeMacFiles(target);
    }
  }
}

// Unpacks into `pendingDir`, removes the ZIP and returns the new folder. A ZIP that cannot be used
// is renamed to `<name>.zip.rejected`, so it is kept but not tried again after a restart.
function extractZip(zipPath, pendingDir) {
  const pieceKey = path.basename(zipPath, ".zip");
  const folderPath = path.join(pendingDir, pieceKey);
  let created = false;
  try {
    const zip = new AdmZip(zipPath);
    // Finder adds a __MACOSX folder next to the real one.
    const entries = zip.getEntries().filter((entry) => !entry.entryName.startsWith("__MACOSX/"));
    const problem = zipProblem(entries, pieceKey);
    if (problem) throw new Error(problem);

    // Fails if the folder exists, so an upload never overwrites a piece.
    fs.mkdirSync(folderPath);
    created = true;
    for (const entry of entries) {
      if (!entry.isDirectory) zip.extractEntryTo(entry, pendingDir, true, true);
    }
    removeMacFiles(folderPath);
    fs.unlinkSync(zipPath);
    return folderPath;
  } catch (error) {
    if (created) fs.rmSync(folderPath, { recursive: true, force: true });
    fs.renameSync(zipPath, `${zipPath}.rejected`);
    const reason =
      error.code === "EEXIST" ? "a piece with this name already exists" : error.message;
    throw new Error(`${path.basename(zipPath)} was not unpacked: ${reason}`);
  }
}

module.exports = { extractZip, zipProblem };
