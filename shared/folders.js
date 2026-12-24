// Piece folders on disk. A piece's state is the folder it sits in:
//
//   PENDING → IN_PROGRESS → PUBLISHED or FAILED
//
// Several processes work on the same folders, so every move and every publish_log.json update
// happens under a lock for that piece.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { atomicWriteJsonFile, fsyncDirectory } = require("./atomic-file");
const { isValidPieceKey } = require("./piece-key");

const STATES = {
  PENDING: "PENDING",
  IN_PROGRESS: "IN_PROGRESS",
  PUBLISHED: "PUBLISHED",
  FAILED: "FAILED",
};

const CONTENT_ROOT = path.resolve(process.env.CONTENT_ROOT || "content");
const PUBLISH_LOG_FILE = "publish_log.json";
const STATE_HISTORY_LIMIT = 30;

function stateDir(state) {
  return path.join(CONTENT_ROOT, state);
}

function ensureStateDirs() {
  Object.values(STATES).forEach((s) => {
    const d = stateDir(s);
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  });
}

function assertPieceKey(folderName) {
  if (!isValidPieceKey(folderName)) {
    const error = new Error("Invalid piece key — expected one safe path segment");
    error.code = "INVALID_PIECE_KEY";
    error.status = 400;
    throw error;
  }
}

function assertState(state) {
  if (!Object.values(STATES).includes(state)) {
    const error = new Error(`Invalid content state: ${state}`);
    error.code = "INVALID_CONTENT_STATE";
    error.status = 400;
    throw error;
  }
}

function stateMatchesUnlocked(folderName, root = CONTENT_ROOT) {
  return Object.values(STATES).filter((s) => fs.existsSync(path.join(root, s, folderName)));
}

// ── Locking ───────────────────────────────────────────────────────────────────

const PIECE_LOCK_TIMEOUT_MS = 5000;
const PIECE_LOCK_STALE_MS = 30000;
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(LOCK_SLEEP, 0, 0, ms);
}

function pieceLockDescriptor(pieceRef) {
  const absolute = path.resolve(String(pieceRef));
  const isPath = path.isAbsolute(String(pieceRef)) || String(pieceRef).includes(path.sep);
  const folderName = isPath ? path.basename(absolute) : String(pieceRef);
  assertPieceKey(folderName);

  let root = CONTENT_ROOT;
  if (isPath) {
    const parent = path.dirname(absolute);
    root = Object.values(STATES).includes(path.basename(parent)) ? path.dirname(parent) : parent;
  }

  const lockDir = path.join(root, ".piece-locks");
  const digest = crypto
    .createHash("sha256")
    .update(`${path.resolve(root)}\0${folderName}`)
    .digest("hex");
  return { folderName, root, lockDir, lockPath: path.join(lockDir, `${digest}.lock`) };
}

// Runs `operation` while holding the piece's lock, across processes. The lock file lives outside
// the state folders, so moving the piece does not move the lock away from whoever waits for it.
// A lock older than 30 seconds belonged to a process that died, and is taken over.
function withPieceLock(pieceRef, operation) {
  const descriptor = pieceLockDescriptor(pieceRef);
  fs.mkdirSync(descriptor.lockDir, { recursive: true });
  const startedAt = Date.now();
  let fd = null;

  while (fd == null) {
    try {
      fd = fs.openSync(descriptor.lockPath, "wx", 0o600);
      fs.writeFileSync(
        fd,
        JSON.stringify({ pid: process.pid, acquired_at: new Date().toISOString() }),
      );
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - fs.statSync(descriptor.lockPath).mtimeMs > PIECE_LOCK_STALE_MS) {
          fs.unlinkSync(descriptor.lockPath);
          continue;
        }
      } catch (statError) {
        if (statError.code === "ENOENT") continue;
      }
      if (Date.now() - startedAt >= PIECE_LOCK_TIMEOUT_MS) {
        throw new Error(`Timed out waiting for piece lock: ${descriptor.folderName}`);
      }
      sleepSync(10);
    }
  }

  try {
    const result = operation(descriptor);
    if (result && typeof result.then === "function") {
      throw new Error("withPieceLock operations must be synchronous");
    }
    return result;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(descriptor.lockPath);
    } catch {}
  }
}

function stateConflict(folderName, expectedState, actualState) {
  const error = new Error(
    `Cannot move ${folderName}: expected ${expectedState}, found ${actualState || "no state"}`,
  );
  error.code = "STATE_CONFLICT";
  error.status = 409;
  error.expectedState = expectedState;
  error.actualState = actualState || null;
  return error;
}

// ── Moving between states ─────────────────────────────────────────────────────

function withHistoryEntry(log, from, to, reason) {
  const history = Array.isArray(log.state_history) ? log.state_history : [];
  return {
    ...log,
    state_history: [...history, { from, to, reason, at: new Date().toISOString() }].slice(
      -STATE_HISTORY_LIMIT,
    ),
  };
}

// Moves a piece to another state, optionally changing its log in the same step. With
// `expectedState` the move only happens if the piece is still there, so of two processes that
// try at once, one wins and the other gets STATE_CONFLICT. The log is written before the folder
// moves: after a crash the worst case is a marked piece still in its old folder.
function transitionStateAtomic(
  folderName,
  targetState,
  { expectedState = null, reason = null, mutateLog = null, mutateWhenUnchanged = false } = {},
) {
  assertPieceKey(folderName);
  assertState(targetState);
  if (expectedState != null) assertState(expectedState);

  return withPieceLock(folderName, () => {
    const matches = stateMatchesUnlocked(folderName);
    if (matches.length > 1) {
      const error = new Error(
        `Piece exists in multiple states (${matches.join(", ")}): ${folderName}`,
      );
      error.code = "DUPLICATE_PIECE_STATE";
      error.status = 409;
      throw error;
    }
    const currentState = matches[0] || null;
    if (expectedState != null && currentState !== expectedState) {
      throw stateConflict(folderName, expectedState, currentState);
    }
    if (!currentState) throw new Error(`Folder not found in any state: ${folderName}`);

    const src = path.join(stateDir(currentState), folderName);
    const dest = path.join(stateDir(targetState), folderName);
    if (currentState === targetState && !mutateWhenUnchanged) return dest;
    let nextLog = readPublishLog(src);
    if (typeof mutateLog === "function") nextLog = mutateLog(nextLog);

    if (reason && nextLog) {
      nextLog = withHistoryEntry(nextLog, currentState, targetState, reason);
    }

    if (nextLog !== undefined && nextLog !== null) {
      writePublishLogUnlocked(src, nextLog);
    }
    if (currentState === targetState) return dest;
    if (fs.existsSync(dest)) {
      throw stateConflict(folderName, currentState, targetState);
    }
    fs.renameSync(src, dest);
    fsyncDirectory(path.dirname(src));
    if (path.dirname(dest) !== path.dirname(src)) fsyncDirectory(path.dirname(dest));
    console.log(`[folder] ${folderName}: ${currentState} → ${targetState}`);
    return dest;
  });
}

function moveToState(folderName, targetState, reason, options = {}) {
  return transitionStateAtomic(folderName, targetState, {
    expectedState: options.expectedState ?? null,
    reason,
  });
}

// The state a piece is in, or null. The approval page uses it to check a request against the
// disk instead of trusting that the browser showed the right buttons.
function currentStateOf(folderName) {
  if (!isValidPieceKey(folderName)) return null;
  return stateMatchesUnlocked(folderName)[0] || null;
}

// The path of a piece in whichever state it is, or null if it is missing or the key is not safe.
function getFolderPath(folderName) {
  const state = currentStateOf(folderName);
  return state ? path.join(stateDir(state), folderName) : null;
}

// Records why a piece moved, for moves made outside transitionStateAtomic.
function addStateHistory(folderPath, fromState, toState, reason) {
  updatePublishLogAtomic(folderPath, (log) =>
    log ? withHistoryEntry(log, fromState, toState, reason) : undefined,
  );
}

// ── publish_log.json ──────────────────────────────────────────────────────────

function readPublishLog(folderPath) {
  const logPath = path.join(folderPath, PUBLISH_LOG_FILE);
  if (!fs.existsSync(logPath)) return null;
  try {
    const raw = fs.readFileSync(logPath, "utf8");
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch (e) {
    console.error(`[shared] Corrupt publish_log at ${folderPath}: ${e.message} — treating as null`);
    return null;
  }
}

function withPublishLogLock(folderPath, operation) {
  return withPieceLock(folderPath, ({ folderName, root }) => {
    // Another process may have moved the piece since the caller looked up its path. Find it
    // again while holding the lock, so the update follows the piece.
    const matches = stateMatchesUnlocked(folderName, root);
    if (matches.length > 1) {
      throw stateConflict(folderName, "one state", matches.join(", "));
    }
    const liveState = matches[0] || null;
    const livePath = liveState ? path.join(root, liveState, folderName) : folderPath;
    return operation(livePath);
  });
}

function writePublishLogUnlocked(folderPath, log) {
  const logPath = path.join(folderPath, PUBLISH_LOG_FILE);
  atomicWriteJsonFile(logPath, log);
  return log;
}

function writePublishLog(folderPath, log) {
  return withPublishLogLock(folderPath, (livePath) => writePublishLogUnlocked(livePath, log));
}

// Reads, changes and writes the log under the lock. The approval page and the worker are
// separate processes that edit the same file, so a plain read followed by a write could lose an
// update. A mutator that returns undefined leaves the file alone.
function updatePublishLogAtomic(folderPath, mutator) {
  return withPublishLogLock(folderPath, (livePath) => {
    const current = readPublishLog(livePath);
    const next = mutator(current);
    if (next === undefined) return current;
    return writePublishLogUnlocked(livePath, next);
  });
}

function atomicWriteJson(filePath, data) {
  atomicWriteJsonFile(filePath, data);
}

module.exports = {
  STATES,
  CONTENT_ROOT,
  stateDir,
  ensureStateDirs,
  withPieceLock,
  transitionStateAtomic,
  moveToState,
  currentStateOf,
  getFolderPath,
  addStateHistory,
  readPublishLog,
  writePublishLog,
  updatePublishLogAtomic,
  atomicWriteJson,
};
