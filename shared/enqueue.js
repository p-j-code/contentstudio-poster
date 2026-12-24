// Turns an approved piece into queue jobs: for the first time, for a retry of what failed, or for
// a hand-picked set of platforms.

const path = require("path");
const { Queue } = require("bullmq");
const {
  JOBS,
  QUEUE_NAME,
  LOG_KEY,
  readMetadata,
  readIntegrationFields,
  getCaptions,
  readPublishLog,
  writePublishLog,
  updatePublishLogAtomic,
  getThumbnailPath,
  getVideoPath,
  getFormat,
  jobsForPostingProfile,
  normalizeTargetPlatforms,
  normalizeAccountKey,
  assertAccountJobsUseScopedCredentials,
  mediaPresent,
  delayUntil,
  effectivePostSchedule,
  scheduleGroupAssignments,
  parseGroupsFromEnv,
  brandQualifyJobId,
  accountQualifyJobId,
  summarizeCompletion,
} = require("./index");
const { facebookGroupPostingEnabled } = require("./platform-config");
const { redisConnection } = require("./redis-connection");
const {
  preflightBulkJobs,
  projectRetainedFailuresOrUnknown,
  addBulkConfirmed,
} = require("./queue-commit");

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const JOB_ATTEMPTS = parseInt(process.env.JOB_RETRY_ATTEMPTS || "5", 10);
const JOB_RETRY_DELAY_MS = parseInt(process.env.JOB_RETRY_DELAY_MINUTES || "10", 10) * 60 * 1000;

// Retries and hand-picked posts run at once, with someone watching, so they give up sooner.
const REPOST_ATTEMPTS = 3;
const REPOST_RETRY_DELAY_MS = 60 * 1000;

let _queue = null;

function getQueue() {
  if (!_queue) _queue = new Queue(QUEUE_NAME, { connection: redisConnection() });
  return _queue;
}

async function closeQueue() {
  if (_queue) {
    await _queue.close();
    _queue = null;
  }
}

process.once("SIGTERM", () => closeQueue().catch(() => {}));
process.once("SIGINT", () => closeQueue().catch(() => {}));

// ── Shared steps ──────────────────────────────────────────────────────────────

function sameJsonValue(left, right) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

// Which account and platforms a piece posts to. The first time this comes from its metadata.
// After that the publish log decides, so editing the metadata later cannot move a piece that was
// already posted to another account.
function resolvePiecePostingProfile(metadata, existing = null) {
  const fields = readIntegrationFields(metadata);
  const committed = Array.isArray(existing?.target_jobs) && existing.target_jobs.length > 0;
  const accountKey = normalizeAccountKey(committed ? existing?.account_key : fields.account_key);
  const targetPlatforms = normalizeTargetPlatforms(
    committed ? existing?.target_platforms : fields.target_platforms,
  );
  const spec = jobsForPostingProfile(getFormat(metadata), targetPlatforms);
  return { fields, accountKey, targetPlatforms, spec };
}

function assertMediaPresent(folderPath, metadata, action) {
  if (mediaPresent(folderPath, metadata)) return;
  throw new Error(
    `Cannot ${action} "${path.basename(folderPath)}" — required media for format ${getFormat(metadata)} not found in folder`,
  );
}

// The data every job of a piece carries.
function pieceJobData(folderPath, metadata, { isRepublish, accountKey }) {
  return {
    folderName: path.basename(folderPath),
    folderPath,
    pieceId: metadata.id,
    title: metadata.title,
    videoPath: getVideoPath(folderPath),
    thumbnailPath: getThumbnailPath(folderPath),
    captions: getCaptions(folderPath, metadata),
    isRepublish,
    accountKey,
  };
}

// One BullMQ job. The id is built only from the piece and the platform, so queueing the same thing
// twice, for example with a double click, adds it once.
function queueJob(data, suffix, { delay, attempts, retryDelayMs }) {
  const jobId = brandQualifyJobId(
    data.folderName,
    accountQualifyJobId(data.accountKey, `${data.pieceId}::${data.jobType}${suffix}`),
  );
  return {
    name: data.jobType,
    data,
    opts: {
      delay,
      attempts,
      backoff: { type: "exponential", delay: retryDelayMs },
      jobId,
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 200 },
    },
  };
}

const REPOST_OPTIONS = {
  delay: 0,
  attempts: REPOST_ATTEMPTS,
  retryDelayMs: REPOST_RETRY_DELAY_MS,
};

// Whether a platform finished during the handoff being recovered. The log may still hold a result
// from before it, so the current entry is compared with the copy saved when the handoff began.
function hasNewPlatformOutcome(log, jobType) {
  const logKey = LOG_KEY[jobType];
  if (!logKey) return false;
  const current = log?.published?.[logKey];
  if (!current || (!current.posted_at && current.permanent !== true)) return false;
  const prior = log?.queue_handoff?.rollback_log?.published?.[logKey];
  return !sameJsonValue(current, prior);
}

function hasNewGroupOutcome(log, groupId) {
  const id = String(groupId);
  const key = `fb_group_${id}`;
  const currentPost = log?.published?.[key];
  const priorPost = log?.queue_handoff?.rollback_log?.published?.[key];
  if (currentPost?.posted_at && !sameJsonValue(currentPost, priorPost)) return true;

  const currentAssignment = (log?.group_assignments || []).find(
    (assignment) => String(assignment?.group_id) === id,
  );
  const priorAssignment = (log?.queue_handoff?.rollback_log?.group_assignments || []).find(
    (assignment) => String(assignment?.group_id) === id,
  );
  return (
    ["posted", "failed"].includes(currentAssignment?.status) &&
    !sameJsonValue(currentAssignment, priorAssignment)
  );
}

// Undoes the "retrying" marks after the queue refused the jobs.
function restoreTentativePublishLog(
  folderPath,
  snapshot,
  touchedKeys,
  { restoreGroupAssignments = false } = {},
) {
  updatePublishLogAtomic(folderPath, (current) => {
    const live = current || {};
    const published = { ...(live.published || {}) };
    for (const key of touchedKeys) {
      if (Object.prototype.hasOwnProperty.call(snapshot.published || {}, key)) {
        published[key] = snapshot.published[key];
      } else {
        delete published[key];
      }
    }
    return {
      ...live,
      published,
      status: snapshot.status,
      can_republish: snapshot.can_republish,
      ...(restoreGroupAssignments ? { group_assignments: snapshot.group_assignments || [] } : {}),
    };
  });
}

// Queues a retry or a hand-picked post. If the queue refuses the jobs, the log goes back to how it
// was; if the outcome is unknown, it stays as it is for the reconciler.
async function submitRepost(
  folderPath,
  candidates,
  { snapshot, jobTypes, restoreGroups },
  options,
) {
  const queue = getQueue();
  const expectedJobIds = candidates.map((item) => item.opts.jobId);
  try {
    const { bulkJobs, retainedFailures, retainedTerminalJobIds } = await preflightBulkJobs(
      queue,
      candidates,
      options,
    );
    let projectedCompletion = projectRetainedFailuresOrUnknown(
      folderPath,
      retainedFailures,
      expectedJobIds,
      bulkJobs.map((item) => item.opts.jobId),
    );
    const commit = await addBulkConfirmed(queue, bulkJobs, expectedJobIds);
    if (options.recovery === true) {
      const allFinished =
        bulkJobs.length === 0 && retainedTerminalJobIds.length === candidates.length;
      projectedCompletion = allFinished
        ? summarizeCompletion(readPublishLog(folderPath) || {})
        : null;
    }
    return {
      jobCount: candidates.length,
      expectedJobIds,
      newJobIds: commit.newJobIds,
      confirmedAfterError: commit.confirmedAfterError,
      projectedCompletion,
      retainedFailedJobIds: retainedFailures.map((failure) => failure.jobId),
    };
  } catch (error) {
    if (error?.commitUnknown !== true) {
      restoreTentativePublishLog(
        folderPath,
        snapshot,
        jobTypes.map((jobType) => LOG_KEY[jobType]).filter(Boolean),
        { restoreGroupAssignments: restoreGroups },
      );
    }
    throw error;
  }
}

// ── First post, or posting a finished piece again ─────────────────────────────

// The time a piece should go out: the caller's choice, else `post_at` from the metadata, else null
// for "now".
function resolveSchedule(folderName, scheduleOverride, metadata) {
  const { schedule, invalidPostAt } = effectivePostSchedule(scheduleOverride, metadata.post_at);
  if (invalidPostAt) {
    console.warn(
      `[enqueue] "${folderName}" — ignoring unparseable post_at "${metadata.post_at}" (posting now)`,
    );
    return null;
  }
  if (schedule == null) return null;
  if (Number.isNaN(new Date(schedule).getTime())) {
    throw new Error(`Cannot enqueue "${folderName}" — invalid scheduleOverride: "${schedule}"`);
  }
  if (scheduleOverride == null) {
    console.log(
      `[enqueue] "${folderName}" — scheduled for post_at ${new Date(schedule).toISOString()}`,
    );
  }
  return schedule;
}

// Chooses Facebook groups for a piece. When recovering an interrupted handoff, the groups it had
// already reserved are used again.
async function assignGroups({
  folderName,
  metadata,
  spec,
  existing,
  day0Time,
  isRepublish,
  recovery,
}) {
  const { ids: groupIds, names: groupNames } = parseGroupsFromEnv();
  if (groupIds.length === 0) return [];
  if (!facebookGroupPostingEnabled()) {
    console.warn(
      `[enqueue] "${folderName}" — FB_GROUP_IDS ignored: Meta has withdrawn the Groups publishing API. Set FB_GROUP_POSTING_ENABLED=true only if your app still has access.`,
    );
    return [];
  }
  if (!spec.groupsEligible) return [];

  if (recovery && Array.isArray(existing?.group_assignments)) {
    const reserved = existing.group_assignments
      .filter(
        (assignment) =>
          assignment?.status === "scheduled" &&
          groupIds.includes(String(assignment.group_id)) &&
          !Number.isNaN(new Date(assignment.scheduled_at).getTime()),
      )
      .map((assignment) => ({
        groupId: String(assignment.group_id),
        groupName: assignment.group_name || String(assignment.group_id),
        scheduledAt: new Date(assignment.scheduled_at),
      }));
    if (reserved.length > 0) return reserved;
  }

  const startDayOffset = parseInt(process.env.FB_GROUP_START_DAY || "3", 10);
  return scheduleGroupAssignments({
    groupIds,
    groupNames,
    startTime: new Date(day0Time.getTime() + startDayOffset * ONE_DAY_MS),
    minGapDays: parseInt(process.env.FB_GROUP_MIN_GAP_DAYS || "3", 10),
    maxGroups: parseInt(process.env.FB_GROUP_MAX_PER_PIECE || "3", 10),
    pieceId: metadata.id,
    startDayOffset,
    // A group may get the same piece twice only when someone chose to post it again.
    forceReschedule: isRepublish,
    reusePieceReservation: recovery,
  });
}

function groupAssignmentLog(groupAssignments, existing, recovery) {
  const scheduled = groupAssignments.map((assignment) => ({
    group_id: assignment.groupId,
    group_name: assignment.groupName,
    scheduled_at: assignment.scheduledAt.toISOString(),
    status: "scheduled",
  }));
  if (!recovery || !Array.isArray(existing?.group_assignments)) return scheduled;
  const known = new Set(existing.group_assignments.map((prior) => String(prior?.group_id)));
  return [
    ...existing.group_assignments,
    ...scheduled.filter((entry) => !known.has(String(entry.group_id))),
  ];
}

async function enqueueFolder(folderPath, scheduleOverride = null, options = {}) {
  const folderName = path.basename(folderPath);
  const existing = readPublishLog(folderPath);
  const recovery = options.recovery === true;

  // Picking up a handoff that was interrupted after its log had been written. The log already
  // says whether this was a repeat post; `can_republish` may have changed since.
  const resuming =
    recovery &&
    existing?.queue_handoff?.version === 1 &&
    ["claimed", "commit_unknown"].includes(existing.queue_handoff.status) &&
    existing.status === "queued";
  const isRepublish = resuming ? existing.is_republish === true : existing?.can_republish === true;

  let metadata;
  try {
    metadata = readMetadata(folderPath);
  } catch {
    throw new Error(`Cannot enqueue — no _metadata.json in ${folderName}`);
  }
  // Without an id, different pieces would get the same job ids and BullMQ would drop all but one.
  if (!metadata.id) {
    throw new Error(
      `Cannot enqueue "${folderName}" — _metadata.json is missing a non-empty "id" field.`,
    );
  }

  const schedule = resolveSchedule(folderName, scheduleOverride, metadata);
  const {
    fields: integrationFields,
    accountKey,
    targetPlatforms,
    spec,
  } = resolvePiecePostingProfile(metadata, existing);
  assertAccountJobsUseScopedCredentials(accountKey, [...spec.day0, ...spec.day1]);
  assertMediaPresent(folderPath, metadata, "enqueue");

  const savedDay0 = resuming ? new Date(existing.queue_handoff.resolved_day0 || NaN) : null;
  const day0Time =
    savedDay0 && !Number.isNaN(savedDay0.getTime())
      ? savedDay0
      : schedule
        ? new Date(schedule)
        : new Date();

  const groupAssignments = await assignGroups({
    folderName,
    metadata,
    spec,
    existing,
    day0Time,
    isRepublish,
    recovery,
  });

  const startsOver = isRepublish && !resuming;
  const data = pieceJobData(folderPath, metadata, { isRepublish, accountKey });
  writePublishLog(folderPath, {
    ...(existing || {}),
    piece_id: metadata.id,
    title: metadata.title,
    pillar: metadata.pillar,
    created_at: metadata.createdAt,
    ...integrationFields,
    account_key: accountKey,
    target_platforms: targetPlatforms,
    ...(existing?.queue_handoff
      ? {
          queue_handoff: {
            ...existing.queue_handoff,
            resolved_day0: day0Time.toISOString(),
          },
        }
      : {}),
    status: "queued",
    scheduled_for: schedule || null,
    is_republish: isRepublish,
    republish_count: (existing?.republish_count || 0) + (startsOver ? 1 : 0),
    published: startsOver ? {} : existing?.published || {},
    // Upload checkpoints let a retry continue where it stopped. Posting again has to start fresh,
    // or the poster would find the old post id and do nothing.
    upload_progress: startsOver ? {} : existing?.upload_progress || {},
    target_jobs:
      Array.isArray(existing?.target_jobs) && existing.target_jobs.length > 0
        ? existing.target_jobs
        : spec.day0.map((j) => LOG_KEY[j]),
    can_republish: false,
    has_thumbnail: !!data.thumbnailPath,
    group_assignments: groupAssignmentLog(groupAssignments, existing, recovery),
  });

  const queued = (delay) => ({
    delay,
    attempts: JOB_ATTEMPTS,
    retryDelayMs: JOB_RETRY_DELAY_MS,
  });
  const storyTime = new Date(day0Time.getTime() + ONE_DAY_MS);
  const candidates = [
    ...spec.day0.map((jobType) => queueJob({ ...data, jobType }, "", queued(delayUntil(day0Time)))),
    ...spec.day1.map((jobType) =>
      queueJob({ ...data, jobType }, "", queued(delayUntil(storyTime))),
    ),
    ...groupAssignments.map(({ groupId, groupName, scheduledAt }) =>
      queueJob(
        { ...data, jobType: JOBS.FB_GROUP, groupId, groupName },
        `::group::${groupId}`,
        queued(delayUntil(scheduledAt)),
      ),
    ),
  ];

  const queue = getQueue();
  const expectedJobIds = candidates.map((item) => item.opts.jobId);
  const { bulkJobs, retainedFailures } = await preflightBulkJobs(queue, candidates, options);
  let projectedCompletion = projectRetainedFailuresOrUnknown(
    folderPath,
    retainedFailures,
    expectedJobIds,
    bulkJobs.map((item) => item.opts.jobId),
  );
  const commit = await addBulkConfirmed(queue, bulkJobs, expectedJobIds);
  if (recovery) {
    projectedCompletion = summarizeCompletion(readPublishLog(folderPath) || {});
  }

  for (const { name, data: jobData, opts } of candidates) {
    const label = jobData.groupName ? `${name} [${jobData.groupName}]` : name;
    console.log(`[enqueue] Queued ${label} in ${(opts.delay / ONE_DAY_MS).toFixed(2)}d`);
  }
  console.log(`[enqueue] ✓ "${metadata.title}" — ${candidates.length} jobs queued`);
  return {
    jobCount: candidates.length,
    groupCount: groupAssignments.length,
    expectedJobIds,
    newJobIds: commit.newJobIds,
    confirmedAfterError: commit.confirmedAfterError,
    projectedCompletion,
    retainedFailedJobIds: retainedFailures.map((failure) => failure.jobId),
  };
}

// ── Retrying what failed ──────────────────────────────────────────────────────

async function reEnqueueFailed(folderPath, options = {}) {
  const folderName = path.basename(folderPath);
  const recovery = options.recovery === true;
  const existing = readPublishLog(folderPath);
  if (!existing) throw new Error(`No publish_log found in ${folderName}`);

  let metadata;
  try {
    metadata = readMetadata(folderPath);
  } catch {
    throw new Error(`Cannot re-enqueue — no _metadata.json in ${folderName}`);
  }
  assertMediaPresent(folderPath, metadata, "re-enqueue");

  const { accountKey, targetPlatforms, spec } = resolvePiecePostingProfile(metadata, existing);
  const retryable = [...spec.day0, ...spec.day1];
  // `posted_at` is checked as well as `permanent`: a job that carries both did go out.
  const toRetry = Array.isArray(options.jobTypes)
    ? [...new Set(options.jobTypes)].filter((jobType) => retryable.includes(jobType))
    : retryable.filter((jobType) => {
        const entry = existing.published?.[LOG_KEY[jobType]];
        return entry?.permanent === true && !entry.posted_at;
      });
  if (toRetry.length === 0) {
    console.log(`[enqueue] No permanently failed platforms to retry in "${folderName}"`);
    return { jobCount: 0 };
  }

  const jobTypes = recovery
    ? toRetry.filter((jobType) => !hasNewPlatformOutcome(existing, jobType))
    : toRetry;
  assertAccountJobsUseScopedCredentials(accountKey, jobTypes);

  if (jobTypes.length > 0) {
    const queuedAt = new Date().toISOString();
    updatePublishLogAtomic(folderPath, (current) => {
      const live = current || existing;
      const published = { ...(live.published || {}) };
      for (const jobType of jobTypes) {
        const key = LOG_KEY[jobType];
        if (recovery && hasNewPlatformOutcome(live, jobType)) continue;
        if (recovery && published[key]?.retrying === true) continue;
        published[key] = { retrying: true, queued_at: queuedAt };
      }
      return {
        ...live,
        account_key: accountKey,
        target_platforms: targetPlatforms,
        published,
        can_republish: false,
        status: "queued",
      };
    });
  }

  const data = pieceJobData(folderPath, metadata, {
    isRepublish: existing.is_republish || false,
    accountKey,
  });
  const candidates = jobTypes.map((jobType) =>
    queueJob({ ...data, jobType }, "::retry", REPOST_OPTIONS),
  );
  const result = await submitRepost(
    folderPath,
    candidates,
    { snapshot: existing, jobTypes, restoreGroups: false },
    options,
  );
  console.log(
    `[enqueue] ✓ "${metadata.title}" — ${result.jobCount} failed platform(s) re-queued: ${jobTypes.join(", ")}`,
  );
  return result;
}

// ── Posting to chosen platforms ───────────────────────────────────────────────

async function enqueueSelective(folderPath, jobTypes = [], groupIds = [], options = {}) {
  const folderName = path.basename(folderPath);
  const recovery = options.recovery === true;
  if (jobTypes.length === 0 && groupIds.length === 0) {
    throw new Error("enqueueSelective: nothing selected");
  }
  if (groupIds.length > 0 && !facebookGroupPostingEnabled()) {
    throw new Error(
      "Posting to Facebook groups is off, because Meta has withdrawn the Groups publishing API. Remove the group selection, or set FB_GROUP_POSTING_ENABLED=true if your app still has access.",
    );
  }

  let metadata;
  try {
    metadata = readMetadata(folderPath);
  } catch {
    throw new Error(`Cannot enqueue — no _metadata.json in ${folderName}`);
  }
  if (!metadata.id) {
    throw new Error(
      `Cannot enqueue "${folderName}" — _metadata.json is missing a non-empty "id" field.`,
    );
  }
  assertMediaPresent(folderPath, metadata, "enqueue");

  const existing = readPublishLog(folderPath) || {};
  const { accountKey, targetPlatforms, spec } = resolvePiecePostingProfile(metadata, existing);
  // A piece that names its platforms cannot be sent anywhere else, not even by hand.
  if (targetPlatforms !== null) {
    const allowed = new Set([...spec.day0, ...spec.day1]);
    const outsideProfile = jobTypes.filter(
      (jobType) => jobType !== JOBS.FB_GROUP && !allowed.has(jobType),
    );
    if (outsideProfile.length > 0) {
      throw new Error(
        `enqueueSelective: selected jobs outside explicit target_platforms: ${outsideProfile.join(", ")}`,
      );
    }
    if (groupIds.length > 0 && !spec.groupsEligible) {
      throw new Error(
        "enqueueSelective: Facebook group selection is outside the explicit posting profile",
      );
    }
  }
  assertAccountJobsUseScopedCredentials(accountKey, [
    ...jobTypes,
    ...groupIds.map(() => JOBS.FB_GROUP),
  ]);

  const { names: envGroupNames } = parseGroupsFromEnv();
  const platformJobTypes = recovery
    ? jobTypes.filter((jobType) => !hasNewPlatformOutcome(existing, jobType))
    : jobTypes;
  const groups = groupIds
    .filter((groupId) => !recovery || !hasNewGroupOutcome(existing, groupId))
    .map((groupId) => ({
      groupId,
      groupName:
        envGroupNames[groupId] ||
        existing.group_assignments?.find((a) => a.group_id === groupId)?.group_name ||
        groupId,
    }));

  if (platformJobTypes.length > 0 || groups.length > 0) {
    const queuedAt = new Date().toISOString();
    const selectedGroups = new Set(groups.map(({ groupId }) => String(groupId)));
    updatePublishLogAtomic(folderPath, (current) => {
      const live = current || existing;
      const published = { ...(live.published || {}) };
      for (const jobType of platformJobTypes) {
        const key = LOG_KEY[jobType];
        if (!key) continue;
        if (recovery && hasNewPlatformOutcome(live, jobType)) continue;
        if (recovery && published[key]?.retrying === true) continue;
        const postedAt = existing.published?.[key]?.posted_at;
        published[key] = {
          ...(postedAt ? { previous_posted_at: postedAt } : {}),
          retrying: true,
          queued_at: queuedAt,
        };
      }
      const groupAssignments = Array.isArray(live.group_assignments)
        ? live.group_assignments.map((assignment) => {
            const id = String(assignment?.group_id);
            if (!selectedGroups.has(id)) return assignment;
            if (recovery && hasNewGroupOutcome(live, id)) return assignment;
            if (recovery && assignment.status === "retrying") return assignment;
            return {
              ...assignment,
              previous_status: assignment.status || null,
              previous_posted_at: assignment.posted_at || null,
              status: "retrying",
              queued_at: queuedAt,
            };
          })
        : live.group_assignments;
      return {
        ...live,
        account_key: accountKey,
        target_platforms: targetPlatforms,
        published,
        group_assignments: groupAssignments,
        can_republish: false,
        status: "queued",
      };
    });
  }

  const data = pieceJobData(folderPath, metadata, {
    isRepublish: existing.is_republish || false,
    accountKey,
  });
  const candidates = [
    ...platformJobTypes
      .filter((jobType) => jobType !== JOBS.FB_GROUP)
      .map((jobType) => queueJob({ ...data, jobType }, "::selective", REPOST_OPTIONS)),
    ...groups.map(({ groupId, groupName }) =>
      queueJob(
        { ...data, jobType: JOBS.FB_GROUP, groupId, groupName },
        `::${groupId}::selective`,
        REPOST_OPTIONS,
      ),
    ),
  ];
  const result = await submitRepost(
    folderPath,
    candidates,
    { snapshot: existing, jobTypes: platformJobTypes, restoreGroups: groups.length > 0 },
    options,
  );
  console.log(`[enqueue] ✓ "${metadata.title}" selective — ${result.jobCount} job(s) queued`);
  return result;
}

module.exports = {
  enqueueFolder,
  reEnqueueFailed,
  enqueueSelective,
  closeQueue,
};
