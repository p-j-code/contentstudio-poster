// Hands jobs to BullMQ and works out what really happened when something goes wrong.
//
// If Redis stops answering halfway, the jobs may or may not have been added. Assuming "not added"
// could post a piece twice, and assuming "added" could lose it. Job ids are predictable, so the
// queue can be asked afterwards. When even that fails, the error says `commitUnknown`: the caller
// leaves the piece where it is and the approval page's reconciler tries again later.

const { JOBS, LOG_KEY } = require("./jobs");
const { updatePublishLogAtomic } = require("./folders");
const { recordJobOutcome, summarizeCompletion } = require("./completion");
const { safePlatformErrorMessage } = require("./redact");

const MAX_ERRORS_KEPT = 50;
const MAX_RECOVERED_JOBS_KEPT = 100;

function queueCommitUnknown(message, cause, expectedJobIds, newJobIds) {
  const error = new Error(message);
  error.name = "QueueCommitUnknownError";
  error.code = "QUEUE_COMMIT_UNKNOWN";
  error.commitUnknown = true;
  error.expectedJobIds = [...expectedJobIds];
  error.newJobIds = [...newJobIds];
  error.cause = cause;
  return error;
}

function queueDefiniteFailure(error, expectedJobIds, newJobIds) {
  const failure = error instanceof Error ? error : new Error(String(error));
  failure.queueCommitDefinite = true;
  failure.expectedJobIds = [...expectedJobIds];
  failure.newJobIds = [...newJobIds];
  return failure;
}

// Splits the wanted jobs into those that must be added and those the queue already has.
//
// Normally a finished job with the same id is removed, so that a retry can take its place. During
// recovery nothing is removed: any job found belongs to the handoff that was interrupted, and
// adding it again would post twice.
async function preflightBulkJobs(queue, candidates, { recovery = false } = {}) {
  const bulkJobs = [];
  const existingJobIds = [];
  const retainedFailures = [];
  const retainedTerminalJobIds = [];

  for (const candidate of candidates) {
    const jobId = candidate.opts.jobId;
    let oldJob;
    try {
      oldJob = await queue.getJob(jobId);
    } catch (error) {
      if (recovery) {
        throw queueCommitUnknown(
          `Cannot determine whether queue job ${jobId} already exists`,
          error,
          candidates.map((item) => item.opts.jobId),
          candidates.map((item) => item.opts.jobId),
        );
      }
      throw queueDefiniteFailure(
        new Error(`Cannot preflight queue job ${jobId}: ${error.message}`),
        candidates.map((item) => item.opts.jobId),
        [],
      );
    }

    if (!oldJob) {
      bulkJobs.push(candidate);
      continue;
    }

    if (recovery) {
      existingJobIds.push(jobId);
      if (typeof oldJob.getState !== "function") {
        throw queueCommitUnknown(
          `Cannot inspect retained queue job ${jobId}`,
          new Error("BullMQ job does not expose getState()"),
          candidates.map((item) => item.opts.jobId),
          candidates.map((item) => item.opts.jobId),
        );
      }
      try {
        const state = await oldJob.getState();
        if (!state || state === "unknown") {
          throw new Error(`BullMQ returned ${state || "an empty state"}`);
        }
        if (state === "failed") {
          retainedTerminalJobIds.push(jobId);
          retainedFailures.push({
            jobId,
            jobType: candidate.name,
            groupId: candidate.data?.groupId || null,
            error: safePlatformErrorMessage(
              oldJob.failedReason || oldJob.stacktrace?.at?.(-1) || "Retained BullMQ job failed",
            ).slice(0, 1000),
          });
        } else if (state === "completed") retainedTerminalJobIds.push(jobId);
      } catch (error) {
        throw queueCommitUnknown(
          `Cannot inspect retained queue job ${jobId}`,
          error,
          candidates.map((item) => item.opts.jobId),
          candidates.map((item) => item.opts.jobId),
        );
      }
      continue;
    }

    let oldState = "terminal";
    if (typeof oldJob.getState === "function") {
      try {
        oldState = await oldJob.getState();
      } catch (error) {
        existingJobIds.push(jobId);
        console.warn(
          `[enqueue] Could not inspect existing job ${jobId}: ${error.message} — preserving it`,
        );
        continue;
      }
    }

    if (oldState === "completed" || oldState === "failed" || oldState === "terminal") {
      try {
        await oldJob.remove();
        console.log(`[enqueue] Removed stale ${oldState} job: ${jobId}`);
        bulkJobs.push(candidate);
      } catch (error) {
        // It may have started between the check and the removal. Leave it alone.
        existingJobIds.push(jobId);
        console.warn(
          `[enqueue] Could not remove stale job ${jobId}: ${error.message} — preserving it`,
        );
      }
    } else {
      existingJobIds.push(jobId);
      console.log(`[enqueue] Existing ${oldState} job already owns delivery: ${jobId}`);
    }
  }

  return {
    bulkJobs,
    existingJobIds,
    retainedFailures,
    retainedTerminalJobIds,
  };
}

// Copies jobs that already failed in the queue into the piece's log. Running it twice does not
// record a failure twice.
function projectRetainedFailures(folderPath, failures) {
  if (!Array.isArray(failures) || failures.length === 0) return null;
  let completion = null;
  updatePublishLogAtomic(folderPath, (current) => {
    const log = current || {};
    log.recovered_terminal_jobs = Array.isArray(log.recovered_terminal_jobs)
      ? log.recovered_terminal_jobs
      : [];
    log.errors = Array.isArray(log.errors) ? log.errors : [];
    for (const failure of failures) {
      if (log.recovered_terminal_jobs.includes(failure.jobId)) continue;
      log.recovered_terminal_jobs.push(failure.jobId);
      if (failure.jobType === JOBS.FB_GROUP) {
        if (Array.isArray(log.group_assignments)) {
          log.group_assignments = log.group_assignments.map((assignment) =>
            String(assignment.group_id) === String(failure.groupId)
              ? { ...assignment, status: "failed" }
              : assignment,
          );
        }
      } else {
        const logKey = LOG_KEY[failure.jobType];
        if (logKey && !log.published?.[logKey]?.posted_at) {
          recordJobOutcome(log, failure.jobType, failure.error);
        }
      }
      log.errors.push({
        job: failure.jobType,
        job_id: failure.jobId,
        error: failure.error,
        at: new Date().toISOString(),
        recovered: true,
      });
    }
    log.recovered_terminal_jobs = log.recovered_terminal_jobs.slice(-MAX_RECOVERED_JOBS_KEPT);
    log.errors = log.errors.slice(-MAX_ERRORS_KEPT);
    completion = summarizeCompletion(log);
    if (completion.allResolved) log.can_republish = true;
    return log;
  });
  return completion;
}

function projectRetainedFailuresOrUnknown(folderPath, failures, expectedJobIds, newJobIds) {
  if (!Array.isArray(failures) || failures.length === 0) return null;
  try {
    return projectRetainedFailures(folderPath, failures);
  } catch (error) {
    // A failed job proves the queue accepted the piece. Rolling back now would hide that and
    // invite a second post, so leave it for the next reconciliation.
    throw queueCommitUnknown(
      "Retained queue failures exist, but their publish-log projection could not be persisted",
      error,
      expectedJobIds,
      newJobIds,
    );
  }
}

// Adds all jobs in one step, so a piece is never half queued. If the reply is lost, looks for the
// jobs: all there means it worked, none there means it did not, anything else is unknown.
async function addBulkConfirmed(queue, bulkJobs, expectedJobIds) {
  const newJobIds = bulkJobs.map((item) => item.opts.jobId);
  if (bulkJobs.length === 0) {
    return { confirmedAfterError: false, expectedJobIds, newJobIds };
  }

  try {
    await queue.addBulk(bulkJobs);
    return { confirmedAfterError: false, expectedJobIds, newJobIds };
  } catch (addError) {
    let present;
    try {
      present = await Promise.all(
        expectedJobIds.map(async (jobId) => ({ jobId, job: await queue.getJob(jobId) })),
      );
    } catch (confirmError) {
      throw queueCommitUnknown(
        `Queue write outcome is unknown after addBulk failed: ${addError.message}`,
        confirmError,
        expectedJobIds,
        newJobIds,
      );
    }

    const presentCount = present.filter((entry) => !!entry.job).length;
    if (presentCount === expectedJobIds.length) {
      console.warn(
        `[enqueue] addBulk reply failed, but all ${presentCount} deterministic jobs were confirmed`,
      );
      return { confirmedAfterError: true, expectedJobIds, newJobIds };
    }
    if (presentCount === 0) {
      throw queueDefiniteFailure(addError, expectedJobIds, newJobIds);
    }
    throw queueCommitUnknown(
      `Queue write outcome is partial (${presentCount}/${expectedJobIds.length} jobs confirmed)`,
      addError,
      expectedJobIds,
      newJobIds,
    );
  }
}

module.exports = {
  queueCommitUnknown,
  preflightBulkJobs,
  projectRetainedFailuresOrUnknown,
  addBulkConfirmed,
};
