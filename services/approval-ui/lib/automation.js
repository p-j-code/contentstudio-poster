// Hands-off posting: the daily auto-schedule, auto-approve, and the daily summary.
//
// Auto-schedule answers "when": at a set time each day it releases the next pending
// piece. Auto-approve answers "what": it approves pending pieces, either all of them
// or only those whose metadata opts in. Both use the same handoff as a manual click.

const fs = require("node:fs");
const path = require("node:path");
const {
  CONTENT_ROOT,
  STATES,
  atomicWriteJson,
  autoApproveRemainingToday,
  getTargetJobs,
  normalizePerDay,
  readAutoApproveConfig,
  readAutoScheduleConfig,
  shouldAutoApprove,
  updatePublishLogAtomic,
  writeAutoApproveConfig,
  writeAutoScheduleConfig,
} = require("@contentstudio/shared");
const { notify: notifyTelegram } = require("@contentstudio/shared/telegram");
const { movePendingToInProgressAndEnqueue } = require("./handoff");
const { escapeHtml } = require("@contentstudio/shared/html");
const { httpError, listAwaitingApproval, listFolders } = require("./pieces");
const { currentISTDate, currentISTTime, istDateOf, normalizeDailyTime } = require("./time");

const DAY_MS = 24 * 60 * 60 * 1000;

function addToPublishLog(folderPath, fields) {
  updatePublishLogAtomic(folderPath, (current) => ({ ...(current || {}), ...fields }));
}

// ── Auto-schedule ────────────────────────────────────────────────────────────
let scheduleRunning = false;

// How many pieces were already released today. The counter only counts for the day
// in last_run_date, so a new day always starts at zero. A config without a counter
// but with today's date was written before the counter existed, when the limit was
// one a day, so it means "one". Anything malformed reads as zero.
function releasedToday(cfg, today) {
  if (cfg.last_run_date !== today) return 0;
  if (cfg.posted_today == null) return 1;
  const count = Number(cfg.posted_today);
  return Number.isInteger(count) && count > 0 ? count : 0;
}

async function releaseNextPiece(candidate, reason, enqueuePending) {
  const { folderName, metadata } = candidate;
  const { folderPath } = await enqueuePending(folderName, { reason });
  addToPublishLog(folderPath, { auto_scheduled: true });

  const cfg = readAutoScheduleConfig();
  const today = currentISTDate();
  const title = metadata?.title || folderName;
  writeAutoScheduleConfig({
    ...cfg,
    last_run_date: today,
    last_run_at: new Date().toISOString(),
    last_run_title: title,
    posted_today: releasedToday(cfg, today) + 1,
  });
  return title;
}

async function runAutoSchedule({ enqueuePending = movePendingToInProgressAndEnqueue } = {}) {
  if (scheduleRunning) return;
  scheduleRunning = true;
  try {
    const cfg = readAutoScheduleConfig();
    if (!cfg.enabled) return;
    // Auto-approve decides what may be posted. Releasing "the first pending piece"
    // next to it could post something its policy excludes, or two pieces at once, so
    // only one of the two runs at a time.
    if (readAutoApproveConfig().enabled) return;

    const dailyTime = normalizeDailyTime(cfg.time);
    if (!dailyTime) {
      console.error("[auto-schedule] Invalid configured time — expected HH:MM; schedule skipped");
      return;
    }
    if (releasedToday(cfg, currentISTDate()) >= normalizePerDay(cfg.per_day)) return;
    if (currentISTTime() < dailyTime) return;

    const [next] = listAwaitingApproval();
    if (!next) {
      // Content may still arrive later today, so the day is not marked as done. The
      // note is throttled: this runs every minute.
      const lastEmpty = Date.parse(cfg.last_empty_check_at || "");
      if (!Number.isFinite(lastEmpty) || Date.now() - lastEmpty >= 15 * 60 * 1000) {
        console.log("[auto-schedule] Nothing is waiting yet — keeping today eligible");
        writeAutoScheduleConfig({ ...cfg, last_empty_check_at: new Date().toISOString() });
      }
      return;
    }

    try {
      const title = await releaseNextPiece(
        next,
        `Auto-scheduled at ${dailyTime} IST`,
        enqueuePending,
      );
      console.log(`[auto-schedule] ✓ Released "${title}"`);
    } catch (e) {
      console.error(`[auto-schedule] ✗ Could not release "${next.folderName}": ${e.message}`);
    }
  } finally {
    scheduleRunning = false;
  }
}

// The "Run now" button: release the next piece whatever the time or daily limit.
async function runAutoScheduleNow({ enqueuePending = movePendingToInProgressAndEnqueue } = {}) {
  if (scheduleRunning) throw httpError("Auto-schedule is already processing a piece.", 409);
  scheduleRunning = true;
  try {
    const [next] = listAwaitingApproval();
    if (!next) throw httpError("Nothing in PENDING is waiting to be scheduled.", 400);
    return await releaseNextPiece(next, "Auto-schedule: run now", enqueuePending);
  } finally {
    scheduleRunning = false;
  }
}

// ── Auto-approve ─────────────────────────────────────────────────────────────
let approveRunning = false;

async function runAutoApprove() {
  if (approveRunning) return;
  approveRunning = true;
  try {
    const cfg = readAutoApproveConfig();
    if (!cfg.enabled) return;

    const today = currentISTDate();
    // The daily limit matters most with a backlog. Without it the first run would
    // approve everything, which exceeds YouTube's upload quota (about six a day); the
    // rest would then fail for good instead of being posted tomorrow.
    let remaining = autoApproveRemainingToday(cfg, today);
    const approved = [];
    for (const { folderName, metadata } of listAwaitingApproval()) {
      if (remaining <= 0) break;
      if (!shouldAutoApprove(cfg, metadata)) continue;
      const title = metadata?.title || folderName;
      try {
        const { jobCount, folderPath } = await movePendingToInProgressAndEnqueue(folderName, {
          reason: `Auto-approved (mode: ${cfg.mode})`,
        });
        addToPublishLog(folderPath, { auto_approved: true });
        approved.push(folderName);
        remaining--;
        console.log(
          `[auto-approve] ✓ Approved "${title}" (${jobCount} jobs, ${remaining} of ${cfg.per_day} left today)`,
        );
      } catch (e) {
        console.error(`[auto-approve] ✗ Failed to approve "${title}": ${e.message}`);
      }
    }

    if (approved.length) {
      const usedToday = cfg.last_run_date === today ? Number(cfg.approved_today) || 0 : 0;
      writeAutoApproveConfig({
        ...cfg,
        last_run_at: new Date().toISOString(),
        last_run_date: today,
        approved_today: usedToday + approved.length,
        last_approved: [...(cfg.last_approved || []), ...approved].slice(-20),
      });
    }
  } finally {
    approveRunning = false;
  }
}

// ── Daily summary ────────────────────────────────────────────────────────────
const summaryConfigPath = () => path.join(CONTENT_ROOT, "daily_summary.json");

function readSummaryConfig() {
  try {
    return JSON.parse(fs.readFileSync(summaryConfigPath(), "utf8"));
  } catch {
    return {};
  }
}

// When the piece first went live anywhere, or null.
function firstPostedAt(log) {
  const times = Object.values(log?.published || {})
    .map((entry) => entry?.posted_at)
    .filter(Boolean)
    .sort();
  return times[0] || null;
}

function buildDailySummary(day) {
  const posted = listFolders(STATES.PUBLISHED).filter(({ log }) => {
    const at = firstPostedAt(log);
    return at && istDateOf(at) === day;
  });
  const lines = posted.map(({ folderName, metadata, log }) => {
    const targets = getTargetJobs(log);
    const ok = targets.filter((key) => log?.published?.[key]?.posted_at).length;
    const icon = ok === targets.length ? "✅" : "⚠️";
    return `  • <b>${escapeHtml(metadata?.title || folderName)}</b> ${icon} ${ok}/${targets.length}`;
  });
  return [
    `📅 <b>Daily summary: ${day}</b>`,
    "",
    lines.length ? `${lines.length} published:\n${lines.join("\n")}` : "Nothing was published.",
    "",
    `📥 Pending: <b>${listFolders(STATES.PENDING).length}</b> · ⚙️ In progress: <b>${listFolders(STATES.IN_PROGRESS).length}</b>`,
  ].join("\n");
}

// Sent once, in the first minutes after midnight IST, about the day that just ended.
async function runDailySummary() {
  if (currentISTTime() > "00:04") return;
  const cfg = readSummaryConfig();
  const today = currentISTDate();
  if (cfg.last_summary_date === today) return;

  await notifyTelegram(buildDailySummary(istDateOf(Date.now() - DAY_MS)));
  atomicWriteJson(summaryConfigPath(), {
    ...cfg,
    last_summary_date: today,
    last_summary_at: new Date().toISOString(),
  });
}

module.exports = {
  buildDailySummary,
  firstPostedAt,
  runAutoApprove,
  runAutoSchedule,
  runAutoScheduleNow,
  runDailySummary,
};
