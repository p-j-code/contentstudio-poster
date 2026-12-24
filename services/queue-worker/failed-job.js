// Records a failed job once the queue has given up on it.

const { createClient } = require("redis");
const {
  JOBS,
  LOG_KEY,
  getFolderPath,
  readPublishLog,
  recordJobOutcome,
  summarizeCompletion,
  updatePublishLogAtomic,
} = require("@contentstudio/shared");
const { isContentPostedOutboxError } = require("@contentstudio/shared/content-posted");
const { safePlatformErrorMessage } = require("@contentstudio/shared/redact");
const { redisUrl } = require("@contentstudio/shared/redis-connection");
const { finishPiece } = require("./completion");
const { jobFailureIsTerminal } = require("./failure-policy");
const { notifyFailed, notifyFinished, notifyLoginExpired } = require("./notifications");

const MAX_ERRORS_KEPT = 50;

// Tells the token refresher to send a new sign-in link.
async function requestMetaLogin() {
  const redis = createClient({ url: redisUrl() });
  redis.on("error", () => {}); // connect() below reports the failure
  try {
    await redis.connect();
    await redis.set("signal:meta_reauth_needed", "1");
  } catch (e) {
    console.warn("[worker] Could not request a new Meta login:", safePlatformErrorMessage(e));
  } finally {
    if (redis.isOpen) await redis.disconnect();
  }
}

function recordFailure(folderPath, { jobType, groupId }, label, message) {
  return updatePublishLogAtomic(folderPath, (current) => {
    const log = current || {};
    log.errors = [
      ...(log.errors || []),
      { job: label, error: message, at: new Date().toISOString() },
    ].slice(-MAX_ERRORS_KEPT);

    if (jobType === JOBS.FB_GROUP) {
      log.group_assignments = log.group_assignments?.map((assignment) =>
        assignment.group_id === groupId ? { ...assignment, status: "failed" } : assignment,
      );
    } else if (LOG_KEY[jobType]) {
      // Every platform's failure is recorded, not only the ones that decide completion.
      // Otherwise a failed story would leave its piece in IN_PROGRESS forever.
      recordJobOutcome(log, jobType, message);
      log.can_republish = summarizeCompletion(log).allResolved;
    }
    return log;
  });
}

function finishOrReport(folderName, title, log) {
  try {
    const result = finishPiece(folderName, log);
    if (!result) console.log(`[worker] ${folderName}: other platforms are still open`);
    notifyFinished(folderName, title, result);
  } catch (e) {
    // The webhook could not be saved. The piece stays in IN_PROGRESS and the dashboard's
    // misplaced-piece check finishes it when the disk works again.
    console.error(
      `[worker] ${folderName}: left in IN_PROGRESS, webhook not saved: ${safePlatformErrorMessage(e)}`,
    );
  }
}

async function handleFailedJob(job, error, { requestLogin = requestMetaLogin } = {}) {
  const message = safePlatformErrorMessage(error);
  if (!job) {
    console.error("[worker] A job failed before its data was available:", message);
    return;
  }
  const { jobType, title, folderName, groupName } = job.data;
  const label = groupName ? `${jobType} [${groupName}]` : jobType;
  console.error(`[worker] ${folderName}: ✗ ${label} — "${title}": ${message}`);

  const folderPath = getFolderPath(folderName);

  // The post itself succeeded and only the webhook could not be saved, so the platform
  // must not be marked as failed.
  if (isContentPostedOutboxError(error)) {
    if (folderPath && (await jobFailureIsTerminal(job, error))) {
      finishOrReport(folderName, title, readPublishLog(folderPath));
    }
    return;
  }

  if (/code 190|Session has expired/i.test(message)) {
    notifyLoginExpired(folderName, label, title);
    await requestLogin();
  } else {
    notifyFailed(folderName, label, title, message);
  }

  if (!folderPath || !(await jobFailureIsTerminal(job, error))) return;
  const log = recordFailure(folderPath, job.data, label, message);
  if (LOG_KEY[jobType]) finishOrReport(folderName, title, log);
}

module.exports = { handleFailedJob };
