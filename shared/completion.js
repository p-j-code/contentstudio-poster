// Decides when a piece is finished, where it belongs, and whether it is stuck. Everything here
// works from publish_log.json alone, without asking the queue.
//
// A piece is finished when every job in its `target_jobs` was posted or failed for good. Stories
// and Facebook group posts are not in that list, so they never hold a piece back.

const { DAY0_JOBS, LOG_KEY } = require("./jobs");
const { STATES, updatePublishLogAtomic } = require("./folders");

// Logs without `target_jobs` are treated as standard videos.
function getTargetJobs(log) {
  if (log && Array.isArray(log.target_jobs) && log.target_jobs.length > 0) {
    return log.target_jobs;
  }
  return DAY0_JOBS.map((j) => LOG_KEY[j]);
}

// Posted, or failed for good. A job that is still retrying is neither.
function isResolved(entry) {
  if (!entry) return false;
  return !!entry.posted_at || entry.permanent === true;
}

function summarizeCompletion(log) {
  const targets = getTargetJobs(log);
  const published = (log && log.published) || {};
  let successCount = 0;
  let failCount = 0;
  let anyRetrying = false;
  let allResolved = true;
  for (const k of targets) {
    const entry = published[k];
    if (entry && entry.retrying === true) anyRetrying = true;
    if (entry && entry.posted_at) {
      successCount++;
    } else if (entry && entry.permanent === true) {
      failCount++;
    }
    if (!isResolved(entry)) allResolved = false;
  }
  return { targets, allResolved, anyRetrying, successCount, failCount };
}

// The approval page has claimed this piece and is handing it to the queue, or could not find out
// whether the queue accepted it. Its reconciler owns the piece until that is settled.
function hasActiveHandoff(log) {
  const handoff = log?.queue_handoff;
  return (
    handoff?.version === 1 && (handoff.status === "claimed" || handoff.status === "commit_unknown")
  );
}

// The state a piece should be in according to its log, or null to leave it where it is.
function misplacedExpectedState(log) {
  if (hasActiveHandoff(log)) return STATES.IN_PROGRESS;

  const summary = summarizeCompletion(log);
  const hasAnyPosted = summary.successCount > 0;
  const hasScheduledFor = !!log.scheduled_for;

  // One successful post is enough for PUBLISHED; FAILED means nothing went out.
  if (summary.allResolved) return hasAnyPosted ? STATES.PUBLISHED : STATES.FAILED;
  if (
    log.status === "pending_approval" &&
    !hasAnyPosted &&
    !summary.anyRetrying &&
    !hasScheduledFor
  ) {
    return STATES.PENDING;
  }
  if ((summary.anyRetrying || hasScheduledFor) && !summary.allResolved) {
    return STATES.IN_PROGRESS;
  }
  return null;
}

// ── Stuck pieces ──────────────────────────────────────────────────────────────
// If Redis loses its data, the queued jobs are gone but the folders stay where they were, and
// nothing will ever move them again. These checks find such pieces by age: retries end within
// about an hour, so a piece that has been quiet for six has no job left.
//
// They only report. Queueing a piece again while its job might still exist could post it twice,
// so that decision is left to a person.

const STUCK_IN_PROGRESS_MS = Number(process.env.STUCK_IN_PROGRESS_MS) || 6 * 60 * 60 * 1000;

// The newest timestamp in the log, or null if it has none.
function lastActivityAt(log) {
  const stamps = [];
  for (const h of (log && log.state_history) || []) if (h && h.at) stamps.push(Date.parse(h.at));
  for (const entry of Object.values((log && log.published) || {})) {
    if (entry && entry.posted_at) stamps.push(Date.parse(entry.posted_at));
    if (entry && entry.failed_at) stamps.push(Date.parse(entry.failed_at));
  }
  if (log && log.created_at) stamps.push(Date.parse(log.created_at));
  const valid = stamps.filter((n) => Number.isFinite(n));
  return valid.length ? Math.max(...valid) : null;
}

// A piece in PENDING that was queued but never left the folder. Auto-approve only looks at
// pieces waiting for approval, so it would never pick this one up. Returns { ageMs } or null.
function strandedInPending(log, now = Date.now(), thresholdMs = STUCK_IN_PROGRESS_MS) {
  if (!log || log.status !== "queued") return null;
  const published = log.published || {};
  // Something was already posted or given up on. Opening the piece again could post it twice.
  for (const entry of Object.values(published)) {
    if (entry && (entry.posted_at || entry.permanent === true)) return null;
  }
  const last = lastActivityAt(log);
  if (last === null) return null;
  const ageMs = now - last;
  if (ageMs < thresholdMs) return null;
  return { ageMs };
}

// A piece in IN_PROGRESS with unfinished jobs, nothing retrying or scheduled, and no recent
// activity. Returns { ageMs, unresolved } or null.
function stuckInProgress(log, now = Date.now(), thresholdMs = STUCK_IN_PROGRESS_MS) {
  if (!log) return null;
  const summary = summarizeCompletion(log);
  if (summary.allResolved) return null;
  if (summary.anyRetrying) return null;
  if (log.scheduled_for && Date.parse(log.scheduled_for) > now) return null;
  if (hasActiveHandoff(log)) return null;
  const last = lastActivityAt(log);
  if (last === null) return null;
  const ageMs = now - last;
  if (ageMs < thresholdMs) return null;
  const published = log.published || {};
  const unresolved = summary.targets.filter((t) => !isResolved(published[t]));
  if (unresolved.length === 0) return null;
  return { ageMs, unresolved };
}

// ── Recording results ─────────────────────────────────────────────────────────

// Marks a job as failed for good. Group posts have no LOG_KEY and are tracked in
// `group_assignments`, so they are ignored here.
function recordJobOutcome(log, jobType, errMsg) {
  const logKey = LOG_KEY[jobType];
  if (!logKey) return log;
  log.published = log.published || {};
  log.published[logKey] = {
    failed_at: new Date().toISOString(),
    error: errMsg,
    permanent: true,
  };
  return log;
}

// Records a successful post. Earlier links for the platform are kept in `url_history`, because a
// piece can be posted again.
function updatePublishLog(folderPath, platform, data) {
  return updatePublishLogAtomic(folderPath, (current) => {
    const log = current || {
      piece_id: null,
      title: null,
      created_at: new Date().toISOString(),
      published: {},
      can_republish: false,
    };

    const previous = log.published[platform];
    const urlHistory = previous?.url_history || [];
    if (previous?.url && previous?.posted_at) {
      const alreadySaved = urlHistory.some((h) => h.url === previous.url);
      if (!alreadySaved) {
        urlHistory.push({ url: previous.url, posted_at: previous.posted_at });
      }
    }

    log.published[platform] = {
      ...data,
      posted_at: new Date().toISOString(),
      ...(urlHistory.length > 0 ? { url_history: urlHistory } : {}),
    };

    if (summarizeCompletion(log).allResolved) log.can_republish = true;
    return log;
  });
}

module.exports = {
  getTargetJobs,
  isResolved,
  summarizeCompletion,
  misplacedExpectedState,
  STUCK_IN_PROGRESS_MS,
  strandedInPending,
  stuckInProgress,
  recordJobOutcome,
  updatePublishLog,
};
