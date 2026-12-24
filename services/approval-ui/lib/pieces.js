// Reading and moving pieces on disk, on top of the state machine in shared/.

const { AsyncLocalStorage } = require("node:async_hooks");
const fs = require("node:fs");
const path = require("node:path");
const {
  STATES,
  currentStateOf,
  getFolderPath,
  isValidPieceKey,
  readMetadata,
  readPublishLog,
  stateDir,
  writePublishLog,
} = require("@contentstudio/shared");

// ── Listing ──────────────────────────────────────────────────────────────────
// One dashboard render needs the same folders several times (stats, filters,
// sections). Scans are remembered for the lifetime of a single request, which is
// exactly as long as the answer stays true. A time-based cache would keep showing a
// just-approved piece as pending, at the moment someone checks that their click
// worked. Background jobs run outside a request, so they always read fresh.
const requestScope = new AsyncLocalStorage();

function withRequestCache(_req, _res, next) {
  requestScope.run(new Map(), next);
}

function listFolders(state) {
  const cache = requestScope.getStore();
  if (cache?.has(state)) return cache.get(state);
  const result = readFoldersFromDisk(state);
  cache?.set(state, result);
  return result;
}

function readFoldersFromDisk(state) {
  const dir = stateDir(state);
  if (!fs.existsSync(dir)) return [];
  return (
    fs
      .readdirSync(dir)
      .filter((f) => {
        try {
          return fs.statSync(path.join(dir, f)).isDirectory();
        } catch {
          return false;
        }
      })
      .map((folderName) => {
        const folderPath = path.join(dir, folderName);
        let metadata = null;
        let log = null;
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(folderPath).mtimeMs;
        } catch (_) {}
        try {
          metadata = readMetadata(folderPath);
        } catch (_) {}
        try {
          log = readPublishLog(folderPath);
        } catch (_) {}
        return { folderName, folderPath, state, metadata, log, mtimeMs };
      })
      // Newest first, so page 1 of each section shows the most recent pieces.
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
  );
}

// Pieces waiting for approval, oldest first: the order automation releases them in.
function listAwaitingApproval() {
  const createdAt = (item) => item.metadata?.createdAt || item.folderName;
  return listFolders(STATES.PENDING)
    .filter((item) => item.log?.status === "pending_approval")
    .sort((a, b) => {
      const [left, right] = [createdAt(a), createdAt(b)];
      return left < right ? -1 : left > right ? 1 : 0;
    });
}

function httpError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

// ── Removed pieces ───────────────────────────────────────────────────────────
// DELETED is deliberately not one of the shared STATES. The watcher's ingest scan,
// the misplaced-piece check, getFolderPath and the hub bot all iterate
// Object.values(STATES), and a fifth state would make them pick removed pieces back
// up. As a sibling directory it is invisible to all of them, and currentStateOf
// returns null for it, so approve, retry and republish refuse it without extra code.
const DELETED_STATE = "DELETED";

function deletedPiecePath(folderName) {
  if (!isValidPieceKey(folderName)) return null;
  const safe = path.basename(folderName);
  if (safe !== folderName) return null;
  const dir = path.join(stateDir(DELETED_STATE), safe);
  return fs.existsSync(dir) ? dir : null;
}

// Previews and captions must also work for removed pieces: nobody can decide
// whether to restore something they cannot look at.
function resolvePiecePath(folderName) {
  return getFolderPath(folderName) || deletedPiecePath(folderName);
}

function recordPieceHistory(folderPath, entry) {
  try {
    const log = readPublishLog(folderPath) || {};
    log.state_history = [...(log.state_history || []), entry];
    if (entry.state === DELETED_STATE) {
      log.deleted_at = entry.at;
      log.deleted_from = entry.from || null;
    } else {
      delete log.deleted_at;
      delete log.deleted_from;
    }
    writePublishLog(folderPath, log);
  } catch (e) {
    console.warn("[delete] could not record history:", e.message);
  }
}

function movePieceToDeleted(folderName) {
  const state = currentStateOf(folderName);
  if (!state) throw httpError("Piece not found", 404);
  // IN_PROGRESS may still have live queue jobs, and PUBLISHED is the record of
  // something that is already on the platforms.
  if (state !== STATES.PENDING && state !== STATES.FAILED) {
    throw httpError(`Only PENDING or FAILED pieces can be removed — this one is ${state}.`, 409);
  }
  const src = getFolderPath(folderName);
  if (!src) throw httpError("Piece not found", 404);
  const dir = stateDir(DELETED_STATE);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, path.basename(folderName));
  if (fs.existsSync(dest)) {
    throw httpError("A removed piece with this key already exists", 409);
  }
  fs.renameSync(src, dest);
  recordPieceHistory(dest, {
    state: DELETED_STATE,
    from: state,
    at: new Date().toISOString(),
    reason: `Removed from ${state} by the operator`,
  });
  return { from: state };
}

function restorePieceFromDeleted(folderName) {
  const src = deletedPiecePath(folderName);
  if (!src) throw httpError("Removed piece not found", 404);
  const live = currentStateOf(folderName);
  if (live) {
    throw httpError(`A live piece with this key already exists in ${live}.`, 409);
  }
  const dest = path.join(stateDir(STATES.PENDING), path.basename(folderName));
  fs.mkdirSync(stateDir(STATES.PENDING), { recursive: true });
  fs.renameSync(src, dest);
  recordPieceHistory(dest, {
    state: STATES.PENDING,
    at: new Date().toISOString(),
    reason: "Restored from Deleted by the operator",
  });
}

function purgeDeletedPiece(folderName) {
  const dir = deletedPiecePath(folderName);
  if (!dir) throw httpError("Removed piece not found", 404);
  // Belt and braces before an irreversible recursive remove: the resolved target
  // must sit strictly INSIDE the deleted directory, never be the directory itself.
  const root = path.resolve(stateDir(DELETED_STATE));
  const target = path.resolve(dir);
  if (target === root || !target.startsWith(root + path.sep)) {
    throw httpError("Refused: resolved path is outside the Deleted folder", 400);
  }
  fs.rmSync(target, { recursive: true, force: true });
}

module.exports = {
  DELETED_STATE,
  deletedPiecePath,
  httpError,
  listAwaitingApproval,
  listFolders,
  movePieceToDeleted,
  purgeDeletedPiece,
  resolvePiecePath,
  restorePieceFromDeleted,
  withRequestCache,
};
