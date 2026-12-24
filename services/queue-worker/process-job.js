// Handles one queue job: post one piece to one platform, record the result, and move the
// piece on when that was the last open platform.

const { UnrecoverableError } = require("bullmq");
const {
  JOBS,
  assertAccountJobsUseScopedCredentials,
  getCaptions,
  getFolderPath,
  mediaPresent,
  normalizeAccountKey,
  readMetadata,
  readPublishLog,
  updateGroupRoster,
  updatePublishLog,
  updatePublishLogAtomic,
} = require("@contentstudio/shared");
const { safePlatformErrorMessage } = require("@contentstudio/shared/redact");
const { finishPiece } = require("./completion");
const { postPiece, resultKey } = require("./dispatch");
const { notifyFinished, notifyPosted } = require("./notifications");
const { isPermanentError } = require("./permanent-error");

const MEDIA_WAIT_MS = 30_000;
const MEDIA_POLL_MS = 1_000;

// Finds the piece and waits until its media is on disk. The folder is looked up again on
// every pass, because the paths in the job may be older than the folder's last move.
async function locatePiece(folderName, { waitMs = MEDIA_WAIT_MS, pollMs = MEDIA_POLL_MS } = {}) {
  const deadline = Date.now() + waitMs;
  if (!getFolderPath(folderName)) throw new Error(`Folder not found: ${folderName}`);
  for (;;) {
    const folderPath = getFolderPath(folderName);
    try {
      const metadata = readMetadata(folderPath);
      if (mediaPresent(folderPath, metadata)) return { folderPath, metadata };
    } catch {
      // Being moved or written right now; look again.
    }
    if (Date.now() >= deadline) {
      throw new Error(`Media for "${folderName}" not found after ${waitMs / 1000}s`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

function resolveAccountKey(value, jobType) {
  try {
    const accountKey = normalizeAccountKey(value);
    assertAccountJobsUseScopedCredentials(accountKey, [jobType]);
    return accountKey;
  } catch (error) {
    // Wrong routing never fixes itself, and must not fall back to another account.
    throw new UnrecoverableError(safePlatformErrorMessage(error));
  }
}

async function recordGroupPost(folderPath, { groupId, groupName, pieceId, title }) {
  await updateGroupRoster(groupId, groupName, pieceId, title);
  updatePublishLogAtomic(folderPath, (log) => {
    if (!log?.group_assignments) return undefined;
    log.group_assignments = log.group_assignments.map((assignment) =>
      assignment.group_id === groupId
        ? { ...assignment, status: "posted", posted_at: new Date().toISOString() }
        : assignment,
    );
    return log;
  });
}

// The queue stores an error's message and stack in Redis, and platform errors can quote a
// URL with a token in it. A redacted message therefore gets a fresh error object.
function toJobError(error) {
  if (error instanceof UnrecoverableError) return error;
  const message = safePlatformErrorMessage(error);
  if (isPermanentError(error)) return new UnrecoverableError(message);
  if (message === String(error?.message ?? error)) return error;
  const redacted = new Error(message);
  redacted.name = safePlatformErrorMessage(error?.name || "Error");
  if (error?.code !== undefined) redacted.code = safePlatformErrorMessage(error.code);
  return redacted;
}

async function processJob(job, options = {}) {
  const { jobType, folderName, title, isRepublish, groupId, groupName } = job.data;
  const accountKey = resolveAccountKey(job.data.accountKey, jobType);
  const label = groupName ? `${jobType} → ${groupName}` : jobType;
  const logKey = resultKey(jobType, groupId);
  console.log(`[worker] ${folderName}: ${label} — "${title}"`);

  try {
    const { folderPath, metadata } = await locatePiece(folderName, options);

    // An earlier attempt may have posted and then stopped before it could finish.
    if (readPublishLog(folderPath)?.published?.[logKey]?.posted_at) {
      console.log(`[worker] ${folderName}: ${label} already posted, skipping`);
      notifyFinished(folderName, title, finishPiece(folderName, readPublishLog(folderPath)));
      return { skipped: true };
    }

    const result = await postPiece({
      jobType,
      folderName,
      folderPath,
      metadata,
      // Read now, not when the job was queued, so later caption edits are used.
      captions: getCaptions(folderPath, metadata),
      accountKey,
      groupId,
      groupName,
    });
    updatePublishLog(
      folderPath,
      logKey,
      jobType === JOBS.FB_GROUP ? { ...result, group_name: groupName } : result,
    );
    if (jobType === JOBS.FB_GROUP) await recordGroupPost(folderPath, job.data);

    notifyPosted(folderName, label, title, isRepublish);
    notifyFinished(folderName, title, finishPiece(folderName, readPublishLog(folderPath)));
    return result;
  } catch (error) {
    throw toJobError(error);
  }
}

module.exports = { locatePiece, processJob, toJobError };
