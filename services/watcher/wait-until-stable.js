// A folder shows up in PENDING before its files have been copied. This waits until nothing in it
// changes any more, so that a copy in progress is not mistaken for a broken piece.

const fs = require("fs");
const path = require("path");
const { mediaComplete } = require("./validate-piece");
const { readMetadata } = require("@contentstudio/shared");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One line per file with its size and time. Two equal snapshots mean nothing changed. Returns null
// when the folder is gone.
function folderSnapshot(folderPath) {
  if (!fs.statSync(folderPath, { throwIfNoEntry: false })?.isDirectory()) return null;
  const lines = [];
  const walk = (dir) => {
    const names = fs.readdirSync(dir).sort();
    for (const name of names) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      lines.push(`${file}:${stat.size}:${stat.mtimeMs}`);
      if (stat.isDirectory()) walk(file);
    }
  };
  walk(folderPath);
  return lines.join("\n");
}

function isComplete(folderPath) {
  try {
    return mediaComplete(folderPath, readMetadata(folderPath));
  } catch {
    return false; // _metadata.json is missing or half written
  }
}

// Resolves to "ready", "incomplete" or "gone". A complete piece is ready after `stabilityMs`
// without changes. An incomplete one gets `graceMs` for the missing files to arrive, and longer
// than that while files are still changing.
async function waitUntilStable(
  folderPath,
  { stabilityMs = 5000, graceMs = 60000, pollMs = 250 } = {},
) {
  const startedAt = Date.now();
  let last = null;
  let unchangedSince = startedAt;

  for (;;) {
    let snapshot;
    try {
      snapshot = folderSnapshot(folderPath);
      if (snapshot === null) return "gone";
    } catch {
      snapshot = `unreadable at ${Date.now()}`; // a file moved while it was being read
    }
    if (snapshot !== last) {
      last = snapshot;
      unchangedSince = Date.now();
    }

    if (Date.now() - unchangedSince >= stabilityMs) {
      if (isComplete(folderPath)) return "ready";
      if (Date.now() - startedAt >= graceMs) return "incomplete";
    }
    await delay(pollMs);
  }
}

module.exports = { waitUntilStable };
