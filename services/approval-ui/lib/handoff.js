// The handoff from "approved" to "queued".
//
// Approving a piece touches two systems, a folder on disk and a queue in Redis, and
// a crash between them must not lose the post or send it twice. So every approval:
//
//   1. claims the piece: moves it to IN_PROGRESS and writes a marker holding the
//      complete previous publish log;
//   2. adds the jobs to the queue from the new location;
//   3. marks the handoff committed, or, if queueing definitely failed, moves the
//      piece back and restores the previous log.
//
// Moving first means a fast worker can never look for a piece that is still in its
// old folder, and the state check makes double clicks harmless. When the outcome is
// unknown (Redis went away mid-call) the marker stays, and reconcileQueueHandoffs
// settles it later: job ids are deterministic, so asking again cannot post twice.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  STATES,
  currentStateOf,
  getFolderPath,
  misplacedExpectedState,
  readPublishLog,
  stateDir,
  transitionStateAtomic,
  updatePublishLogAtomic,
} = require("@contentstudio/shared");
const {
  enqueueFolder,
  enqueueSelective,
  reEnqueueFailed,
} = require("@contentstudio/shared/enqueue");
const {
  commitContentPostedDelivery,
  prepareContentPostedDelivery,
} = require("@contentstudio/shared/content-posted");
const { safePlatformErrorMessage } = require("@contentstudio/shared/redact");
const { httpError } = require("./pieces");

const QUEUE_HANDOFF_VERSION = 1;
const ACTIVE_HANDOFF_STATES = new Set(["claimed", "commit_unknown"]);

function jsonClone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function handoffScheduleValue(value) {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function isRecoverableQueueHandoff(marker) {
  return (
    marker &&
    marker.version === QUEUE_HANDOFF_VERSION &&
    typeof marker.id === "string" &&
    marker.id.length > 0 &&
    ACTIVE_HANDOFF_STATES.has(marker.status) &&
    Object.prototype.hasOwnProperty.call(marker, "rollback_log")
  );
}

function updateHandoffMarker(folderName, handoffId, mutator) {
  const folderPath = getFolderPath(folderName);
  if (!folderPath) throw new Error(`Queue handoff piece disappeared: ${folderName}`);
  updatePublishLogAtomic(folderPath, (current) => {
    if (!current || current.queue_handoff?.id !== handoffId) {
      throw new Error(`Queue handoff marker changed before completion: ${folderName}`);
    }
    return { ...current, queue_handoff: mutator(current.queue_handoff) };
  });
  return getFolderPath(folderName) || folderPath;
}

function markQueueHandoffCommitted(folderName, handoffId, result = {}) {
  return updateHandoffMarker(folderName, handoffId, (marker) => {
    const audit = { ...marker };
    delete audit.rollback_log;
    delete audit.reconcile_lease;
    return {
      ...audit,
      status: "committed",
      committed_at: new Date().toISOString(),
      expected_job_ids: Array.isArray(result.expectedJobIds) ? result.expectedJobIds : [],
      new_job_ids: Array.isArray(result.newJobIds) ? result.newJobIds : [],
      confirmed_after_error: result.confirmedAfterError === true,
      last_error: null,
    };
  });
}

function markQueueHandoffUnknown(folderName, handoffId, error) {
  return updateHandoffMarker(folderName, handoffId, (marker) => {
    const audit = { ...marker };
    delete audit.reconcile_lease;
    return {
      ...audit,
      status: "commit_unknown",
      attempts: (marker.attempts || 0) + 1,
      last_attempt_at: new Date().toISOString(),
      last_error: safePlatformErrorMessage(error).slice(0, 500),
      expected_job_ids: Array.isArray(error?.expectedJobIds)
        ? error.expectedJobIds
        : marker.expected_job_ids || [],
      new_job_ids: Array.isArray(error?.newJobIds) ? error.newJobIds : marker.new_job_ids || [],
    };
  });
}

function acquireQueueHandoffLease(folderName, handoffId, owner) {
  const folderPath = getFolderPath(folderName);
  if (!folderPath) return false;
  let acquired = false;
  const configured = Number(process.env.QUEUE_HANDOFF_LEASE_MS || 5 * 60 * 1000);
  const leaseMs = Number.isFinite(configured) ? Math.max(30000, configured) : 5 * 60 * 1000;
  const now = Date.now();
  updatePublishLogAtomic(folderPath, (current) => {
    const marker = current?.queue_handoff;
    if (!current || marker?.id !== handoffId || !isRecoverableQueueHandoff(marker)) {
      return undefined;
    }
    const expiresAt = Date.parse(marker.reconcile_lease?.expires_at || "");
    if (
      marker.reconcile_lease?.owner &&
      marker.reconcile_lease.owner !== owner &&
      Number.isFinite(expiresAt) &&
      expiresAt > now
    ) {
      return undefined;
    }
    acquired = true;
    return {
      ...current,
      queue_handoff: {
        ...marker,
        reconcile_lease: {
          owner,
          acquired_at: new Date(now).toISOString(),
          expires_at: new Date(now + leaseMs).toISOString(),
        },
      },
    };
  });
  return acquired;
}

function rollbackQueueHandoff(folderName, handoffId, error) {
  const livePath = getFolderPath(folderName);
  const liveLog = livePath ? readPublishLog(livePath) : null;
  const sourceState = Object.values(STATES).includes(liveLog?.queue_handoff?.source_state)
    ? liveLog.queue_handoff.source_state
    : STATES.PENDING;
  return transitionStateAtomic(folderName, sourceState, {
    expectedState: STATES.IN_PROGRESS,
    mutateWhenUnchanged: sourceState === STATES.IN_PROGRESS,
    reason: `Queue handoff failed — restored to ${sourceState}: ${safePlatformErrorMessage(error).slice(0, 300)}`,
    mutateLog(current) {
      if (!current || current.queue_handoff?.id !== handoffId) {
        throw new Error(`Queue handoff marker changed before rollback: ${folderName}`);
      }
      const prior = jsonClone(current.queue_handoff.rollback_log) || {};
      // Preserve the claim entry; transitionStateAtomic appends the rollback
      // entry after this mutator. Every other tentative enqueue field is removed
      // by restoring the complete pre-handoff snapshot.
      if (Array.isArray(current.state_history)) {
        prior.state_history = [...current.state_history];
      }
      delete prior.queue_handoff;
      if (!prior.status && sourceState === STATES.PENDING) prior.status = "pending_approval";
      return prior;
    },
  });
}

function handoffCommitUnknown(error, result = {}) {
  const uncertain = httpError(
    `Queue jobs may be committed, but the durable handoff marker could not be finalized: ${safePlatformErrorMessage(error)}`,
    503,
  );
  uncertain.code = "QUEUE_HANDOFF_FINALIZE_UNKNOWN";
  uncertain.commitUnknown = true;
  uncertain.expectedJobIds = Array.isArray(result.expectedJobIds) ? result.expectedJobIds : [];
  uncertain.newJobIds = Array.isArray(result.newJobIds) ? result.newJobIds : [];
  uncertain.cause = error;
  return uncertain;
}

async function moveStateToInProgressAndEnqueue(
  folderName,
  {
    expectedState,
    reason = "Approved for posting",
    operation = "fresh",
    enqueueArgs = {},
    enqueueOperation,
  } = {},
) {
  if (!Object.values(STATES).includes(expectedState)) {
    throw httpError("A valid source state is required for queue handoff", 400);
  }
  if (typeof enqueueOperation !== "function") {
    throw new TypeError("enqueueOperation is required");
  }
  if (!getFolderPath(folderName)) throw httpError("Folder not found", 404);
  const handoffId = crypto.randomUUID();
  let originalLog = null;
  let inProgressPath;
  try {
    inProgressPath = transitionStateAtomic(folderName, STATES.IN_PROGRESS, {
      expectedState,
      mutateWhenUnchanged: expectedState === STATES.IN_PROGRESS,
      reason,
      mutateLog(current) {
        if (
          expectedState === STATES.IN_PROGRESS &&
          isRecoverableQueueHandoff(current?.queue_handoff)
        ) {
          throw httpError("A queue handoff for this piece is already being reconciled.", 409);
        }
        // A crash between marker write and rename can leave a safe, still-pending
        // marker. Reuse its rollback snapshot instead of nesting markers.
        const prior = isRecoverableQueueHandoff(current?.queue_handoff)
          ? current.queue_handoff.rollback_log
          : current;
        originalLog = jsonClone(prior);
        return {
          ...(current || {}),
          queue_handoff: {
            version: QUEUE_HANDOFF_VERSION,
            id: handoffId,
            status: "claimed",
            claimed_at: new Date().toISOString(),
            source_state: expectedState,
            operation,
            enqueue_args: jsonClone(enqueueArgs) || {},
            schedule_override: handoffScheduleValue(enqueueArgs.scheduleOverride),
            reason,
            attempts: 0,
            rollback_log: originalLog,
          },
        };
      },
    });
  } catch (error) {
    if (error?.code === "STATE_CONFLICT") {
      throw httpError(
        `Cannot enqueue from ${error.actualState || "unknown"} — expected ${expectedState}.`,
        409,
      );
    }
    throw error;
  }

  let result;
  try {
    result = await enqueueOperation(inProgressPath, { recovery: false });
  } catch (enqueueError) {
    if (enqueueError?.commitUnknown === true) {
      try {
        markQueueHandoffUnknown(folderName, handoffId, enqueueError);
      } catch (markerError) {
        enqueueError.markerError = markerError;
      }
      if (!enqueueError.status) enqueueError.status = 503;
      throw enqueueError;
    }
    try {
      rollbackQueueHandoff(folderName, handoffId, enqueueError);
    } catch (rollbackError) {
      const combined = new Error(
        `Queue handoff failed and state rollback also failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
      );
      combined.cause = enqueueError;
      combined.rollbackError = rollbackError;
      throw combined;
    }
    throw enqueueError;
  }

  try {
    const folderPath = markQueueHandoffCommitted(folderName, handoffId, result);
    return { ...result, folderPath };
  } catch (markerError) {
    // The queue call returned success. A local disk/finalization fault can never
    // justify rolling the piece back to PENDING because workers may already own
    // every delivery. Leave the claim for the marker-only reconciler.
    throw handoffCommitUnknown(markerError, result);
  }
}

// Approve a pending piece: the common case, used by the dashboard, the automation
// and the Telegram bot.
async function movePendingToInProgressAndEnqueue(
  folderName,
  { scheduleOverride = null, reason = "Approved for posting", enqueueFn = enqueueFolder } = {},
) {
  return moveStateToInProgressAndEnqueue(folderName, {
    expectedState: STATES.PENDING,
    reason,
    operation: "fresh",
    enqueueArgs: { scheduleOverride: handoffScheduleValue(scheduleOverride) },
    enqueueOperation: (folderPath, { recovery }) =>
      enqueueFn(folderPath, scheduleOverride, { recovery }),
  });
}

async function enqueueRecoveredHandoff(folderPath, marker, overrideEnqueueFn = null) {
  if (overrideEnqueueFn) {
    return overrideEnqueueFn(folderPath, marker.schedule_override, { recovery: true, marker });
  }
  const args = marker.enqueue_args || {};
  switch (marker.operation || "fresh") {
    case "fresh":
      return enqueueFolder(folderPath, args.scheduleOverride ?? marker.schedule_override, {
        recovery: true,
      });
    case "retry_failed":
      return reEnqueueFailed(folderPath, {
        recovery: true,
        jobTypes: Array.isArray(args.jobTypes) ? args.jobTypes : [],
      });
    case "selective":
      return enqueueSelective(
        folderPath,
        Array.isArray(args.jobTypes) ? args.jobTypes : [],
        Array.isArray(args.groupIds) ? args.groupIds : [],
        { recovery: true },
      );
    default:
      throw new Error(`Unsupported queue handoff operation: ${marker.operation}`);
  }
}

// A recovered handoff can reveal that every job had already finished. In that case
// the piece goes straight to its final state.
function finalizeProjectedHandoffCompletion(
  folderName,
  enqueueResult,
  {
    prepareDelivery = prepareContentPostedDelivery,
    commitDelivery = commitContentPostedDelivery,
  } = {},
) {
  if (enqueueResult?.projectedCompletion?.allResolved !== true) return null;

  const folderPath = getFolderPath(folderName);
  if (!folderPath) throw new Error(`Completed handoff piece disappeared: ${folderName}`);
  const log = readPublishLog(folderPath);
  const terminalState = misplacedExpectedState(log);
  if (![STATES.PUBLISHED, STATES.FAILED].includes(terminalState)) return null;

  const currentState = currentStateOf(folderName);
  if (currentState === terminalState) return terminalState;
  if (currentState !== STATES.IN_PROGRESS) {
    throw new Error(
      `Cannot finalize recovered completion for ${folderName} from ${currentState || "unknown"}`,
    );
  }

  let preparedDelivery = null;
  if (terminalState === STATES.PUBLISHED) {
    // Write the webhook to disk before the rename. If this fails, the piece stays
    // IN_PROGRESS and the misplaced-piece check retries without losing the event.
    preparedDelivery = prepareDelivery(folderName, log);
  }
  transitionStateAtomic(folderName, terminalState, {
    expectedState: STATES.IN_PROGRESS,
    reason: "Recovered a finished queue outcome",
  });
  if (terminalState === STATES.PUBLISHED) {
    // markCommitted is synchronous; its returned pump promise is intentionally
    // detached so reconciliation never waits on network I/O.
    const pump = commitDelivery(preparedDelivery);
    if (pump && typeof pump.catch === "function") {
      pump.catch((error) =>
        console.warn(
          `[queue-handoff] ${folderName}: content-posted pump failed (outbox retained): ${safePlatformErrorMessage(error)}`,
        ),
      );
    }
  }
  return terminalState;
}

let reconcileInFlight = false;
async function reconcileQueueHandoffs({
  enqueueFn = null,
  prepareDelivery = prepareContentPostedDelivery,
  commitDelivery = commitContentPostedDelivery,
} = {}) {
  const result = {
    scanned: 0,
    committed: 0,
    rolledBack: 0,
    unknown: 0,
    terminalized: 0,
    completionPending: 0,
  };
  if (reconcileInFlight) return result;
  reconcileInFlight = true;
  const leaseOwner = `${process.pid}-${crypto.randomUUID()}`;
  try {
    const dir = stateDir(STATES.IN_PROGRESS);
    if (!fs.existsSync(dir)) return result;
    const folders = fs.readdirSync(dir).filter((folderName) => {
      try {
        return fs.statSync(path.join(dir, folderName)).isDirectory();
      } catch {
        return false;
      }
    });

    for (const folderName of folders) {
      const folderPath = path.join(dir, folderName);
      const log = readPublishLog(folderPath);
      const marker = log?.queue_handoff;
      // The safety boundary: recovery is never inferred from a status. Only pieces
      // that carry a handoff marker qualify.
      if (!isRecoverableQueueHandoff(marker)) continue;
      result.scanned++;
      if (!acquireQueueHandoffLease(folderName, marker.id, leaseOwner)) continue;
      let enqueueResult;
      try {
        enqueueResult = await enqueueRecoveredHandoff(folderPath, marker, enqueueFn);
      } catch (error) {
        if (error?.commitUnknown === true) {
          try {
            markQueueHandoffUnknown(folderName, marker.id, error);
          } catch (markerError) {
            console.error(
              `[queue-handoff] ${folderName}: could not persist unknown outcome: ${safePlatformErrorMessage(markerError)}`,
            );
          }
          result.unknown++;
          continue;
        }
        try {
          rollbackQueueHandoff(folderName, marker.id, error);
          result.rolledBack++;
        } catch (rollbackError) {
          console.error(
            `[queue-handoff] ${folderName}: reconciliation and rollback failed: ${safePlatformErrorMessage(rollbackError)}`,
          );
          result.unknown++;
        }
        continue;
      }

      try {
        markQueueHandoffCommitted(folderName, marker.id, enqueueResult);
        result.committed++;
        try {
          if (
            finalizeProjectedHandoffCompletion(folderName, enqueueResult, {
              prepareDelivery,
              commitDelivery,
            })
          ) {
            result.terminalized++;
          }
        } catch (completionError) {
          // Queue ownership and the marker are already durable. Never roll back;
          // a committed marker plus the projected log lets the misplaced checker
          // retry this terminal transition safely.
          result.completionPending++;
          console.error(
            `[queue-handoff] ${folderName}: terminal projection committed but state finalization is pending: ${safePlatformErrorMessage(completionError)}`,
          );
        }
      } catch (markerError) {
        // Enqueue was confirmed. Never roll back on a local marker-write fault.
        console.error(
          `[queue-handoff] ${folderName}: queue committed but marker finalization failed: ${safePlatformErrorMessage(markerError)}`,
        );
        result.unknown++;
      }
    }
    return result;
  } finally {
    reconcileInFlight = false;
  }
}

module.exports = {
  movePendingToInProgressAndEnqueue,
  moveStateToInProgressAndEnqueue,
  reconcileQueueHandoffs,
};
