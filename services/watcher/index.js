// Watches the PENDING folder. New ZIP files are unpacked, new folders are checked, and whatever
// passes waits there for approval.

require("dotenv").config();
const path = require("path");
const chokidar = require("chokidar");
const { STATES, ensureStateDirs, stateDir } = require("@contentstudio/shared");
const { extractZip } = require("./unzip");
const { validatePiece } = require("./validate-piece");
const { waitUntilStable } = require("./wait-until-stable");

function millisecondsFrom(name, fallback) {
  const value = Number(process.env[name] || NaN);
  return value >= 0 ? value : fallback;
}

const TIMING = {
  stabilityMs: millisecondsFrom("INGEST_STABILITY_MS", 5000),
  graceMs: millisecondsFrom("INGEST_INCOMPLETE_GRACE_MS", 60000),
  pollMs: Math.max(1, millisecondsFrom("INGEST_POLL_MS", 250)),
};

ensureStateDirs();
const PENDING_DIR = stateDir(STATES.PENDING);

const running = new Set();

async function checkFolder(folderPath) {
  // Unpacking a ZIP also triggers the folder event, so the same folder can arrive twice.
  if (running.has(folderPath)) return;
  running.add(folderPath);
  try {
    const result = await waitUntilStable(folderPath, TIMING);
    if (result !== "gone") await validatePiece(folderPath);
  } catch (error) {
    console.error(`[watcher] ${path.basename(folderPath)}: ${error.message}`);
  } finally {
    running.delete(folderPath);
  }
}

chokidar
  .watch(PENDING_DIR, { depth: 0, awaitWriteFinish: { stabilityThreshold: 2000 } })
  .on("addDir", (folderPath) => {
    if (folderPath !== PENDING_DIR) checkFolder(folderPath);
  })
  .on("add", (filePath) => {
    if (path.extname(filePath) !== ".zip") return;
    try {
      checkFolder(extractZip(filePath, PENDING_DIR));
    } catch (error) {
      console.error(`[watcher] ${error.message}`);
    }
  })
  .on("error", (error) => console.error("[watcher]", error.message));

console.log(`[watcher] Watching ${PENDING_DIR}`);
