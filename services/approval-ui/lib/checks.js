// Periodic checks that keep the folders and the publish logs telling the same story.

const fs = require("node:fs");
const path = require("node:path");
const {
  STATES,
  misplacedExpectedState,
  moveToState,
  readPublishLog,
  stateDir,
  strandedInPending,
  stuckInProgress,
} = require("@contentstudio/shared");
const {
  commitContentPostedDelivery,
  prepareContentPostedDelivery,
} = require("@contentstudio/shared/content-posted");
const { notify: notifyTelegram } = require("@contentstudio/shared/telegram");

// ── Misplaced pieces ─────────────────────────────────────────────────────────
// Compares every piece's folder with the state its publish log implies, and moves
// it when they differ: after a crash between two writes, or when someone dragged a
// folder to the wrong place. The full `<brand>__<folder>` key is used throughout, so
// two brands with the same folder name are always handled separately.
function runMisplacedCheck({
  prepareDelivery = prepareContentPostedDelivery,
  commitDelivery = commitContentPostedDelivery,
} = {}) {
  for (const currentState of Object.values(STATES)) {
    const dir = stateDir(currentState);
    if (!fs.existsSync(dir)) continue;

    let folders;
    try {
      folders = fs.readdirSync(dir).filter((f) => {
        try {
          return fs.statSync(path.join(dir, f)).isDirectory();
        } catch {
          return false;
        }
      });
    } catch {
      continue;
    }

    for (const folderName of folders) {
      const folderPath = path.join(dir, folderName);
      let log;
      try {
        log = readPublishLog(folderPath);
      } catch {
        continue;
      }
      if (!log) continue;

      // The decision itself lives in shared/, next to the completion rules, so the
      // worker, this check and the tests cannot disagree about it.
      const expectedState = misplacedExpectedState(log);
      let reason = null;
      if (expectedState === STATES.PUBLISHED) {
        reason = "Auto-fix: all target platforms resolved but content was in wrong folder";
      } else if (expectedState === STATES.PENDING) {
        reason = "Auto-fix: status is pending_approval with no active jobs — moved to PENDING";
      } else if (expectedState === STATES.IN_PROGRESS) {
        reason = "Auto-fix: has queued/scheduled jobs — moved to IN_PROGRESS";
      }

      if (expectedState && expectedState !== currentState) {
        try {
          let preparedDelivery = null;
          if (expectedState === STATES.PUBLISHED) {
            // Write the webhook to disk before the rename, as the queue worker does,
            // so a crash in between cannot lose it.
            preparedDelivery = prepareDelivery(folderName, log);
          }
          moveToState(folderName, expectedState, reason, {
            expectedState: currentState,
          });
          console.log(
            `[misplaced-check] Moved "${folderName}": ${currentState} → ${expectedState} — ${reason}`,
          );
          // A piece that only reaches PUBLISHED through this repair must still notify
          // the outreach agent. Delivery runs in the background; the delivery id is
          // deterministic, so overlapping attempts are harmless.
          if (expectedState === STATES.PUBLISHED) {
            commitDelivery(preparedDelivery);
          }
        } catch (e) {
          console.warn(`[misplaced-check] Failed to move "${folderName}": ${e.message}`);
        }
      }
    }
  }
}

// ── Abandoned pieces ─────────────────────────────────────────────────────────
// A piece that is unresolved, not retrying and not scheduled has no job behind it
// and would sit in IN_PROGRESS forever. That is what losing the Redis data leaves
// behind.
//
// This check reports and does not repair. Queueing a piece again while its job might
// still exist would post it twice, so that stays a person's decision. Each folder is
// reported once per process.
const alertedStuckFolders = new Set();

function runAbandonedCheck({ notify = notifyTelegram } = {}) {
  const found = [];
  const dir = stateDir(STATES.IN_PROGRESS);
  let folders;
  try {
    folders = fs.readdirSync(dir);
  } catch {
    return found;
  }

  for (const folderName of folders) {
    let log;
    try {
      log = readPublishLog(path.join(dir, folderName));
    } catch {
      continue;
    }
    if (!log) continue;
    const stuck = stuckInProgress(log);
    if (!stuck) continue;
    found.push({ folderName, ...stuck });
    if (alertedStuckFolders.has(folderName)) continue;
    alertedStuckFolders.add(folderName);
    const hours = Math.round(stuck.ageMs / 3_600_000);
    notify(
      `⚠️ <b>Piece stuck in IN_PROGRESS</b>\n` +
        `"${log.title || folderName}"\n` +
        `No activity for ${hours}h · unresolved: ${stuck.unresolved.join(", ")}\n` +
        `Its queue jobs are gone (usually because Redis was reset). Check which platforms it reached before posting it again.`,
    );
    console.warn(
      `[abandoned-check] "${folderName}" stuck ${hours}h — unresolved: ${stuck.unresolved.join(", ")}`,
    );
  }

  // The same problem on the PENDING side: the log says "queued", but the piece never
  // left PENDING and never posted. Neither the misplaced-piece check nor
  // auto-approve looks at those, so nothing else would report them.
  const pendingDir = stateDir(STATES.PENDING);
  let pendingFolders = [];
  try {
    pendingFolders = fs.readdirSync(pendingDir);
  } catch {
    pendingFolders = [];
  }
  const stranded = [];
  for (const folderName of pendingFolders) {
    let log;
    try {
      log = readPublishLog(path.join(pendingDir, folderName));
    } catch {
      continue;
    }
    if (!log) continue;
    if (!strandedInPending(log)) continue;
    stranded.push(folderName);
    found.push({ folderName, stranded: true });
  }
  if (stranded.length) {
    console.warn(
      `[abandoned-check] ${stranded.length} piece(s) stranded in PENDING (status 'queued', never posted) — ` +
        `unreachable by both the misplaced-checker and auto-approve`,
    );
    const key = `stranded:${stranded.length}`;
    if (!alertedStuckFolders.has(key)) {
      alertedStuckFolders.add(key);
      notify(
        `⚠️ <b>${stranded.length} piece(s) stranded in PENDING</b>\n` +
          `Their log says "queued" but they never left PENDING and never posted, so nothing will ever pick them up.\n` +
          `Reset them to pending_approval to put them back in the release queue.`,
      );
    }
  }
  return found;
}

module.exports = { runAbandonedCheck, runMisplacedCheck };
