// Settings for the two optional automations, stored as JSON files next to the content folders:
//
//   auto-schedule  approves the oldest waiting pieces at a set time each day
//   auto-approve   approves waiting pieces as they arrive, up to a daily limit
//
// Both are off by default. The approval page changes the files.

const fs = require("fs");
const path = require("path");
const { CONTENT_ROOT, atomicWriteJson } = require("./folders");
const { readIntegrationFields } = require("./media");

// ── Auto-schedule ─────────────────────────────────────────────────────────────

const AUTO_SCHEDULE_PATH = () => path.join(CONTENT_ROOT, "auto_schedule.json");

// `posted_today` is left out on purpose. If it is missing, `last_run_date` shows that one piece
// already went out that day; a default of 0 would hide that and release another.
const AUTO_SCHEDULE_DEFAULTS = {
  enabled: false,
  time: "10:00",
  per_day: 1,
  last_run_date: null,
  last_run_at: null,
  last_run_title: null,
};

// Pieces per day, 1 to 24. An invalid value becomes 1, not 0, which would stop posting without
// saying so.
function normalizePerDay(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return 1;
  return Math.min(parsed, 24);
}

function readAutoScheduleConfig() {
  const f = AUTO_SCHEDULE_PATH();
  if (!fs.existsSync(f)) return { ...AUTO_SCHEDULE_DEFAULTS };
  try {
    return {
      ...AUTO_SCHEDULE_DEFAULTS,
      ...JSON.parse(fs.readFileSync(f, "utf8")),
    };
  } catch {
    return { ...AUTO_SCHEDULE_DEFAULTS };
  }
}

function writeAutoScheduleConfig(cfg) {
  atomicWriteJson(AUTO_SCHEDULE_PATH(), cfg);
}

// ── Auto-approve ──────────────────────────────────────────────────────────────
// Two modes: "all" approves every waiting piece, "policy" only those whose `auto_post_policy`
// allows it. AUTO_APPROVE and AUTO_APPROVE_MODE set the starting values; once the file exists it
// wins, so a change made on the page survives a restart.

const AUTO_APPROVE_PATH = () => path.join(CONTENT_ROOT, "auto_approve.json");

// Values of `auto_post_policy` that allow posting without a person. Anything else waits.
const AUTO_POLICY_OPT_IN = new Set([
  "auto",
  "auto_post",
  "auto-post",
  "auto_approve",
  "auto-approve",
  "approve",
  "true",
  "yes",
]);

// The daily limit keeps a backlog from going out all at once. Six matches the tightest platform
// limit: YouTube's default quota covers about six uploads a day, and one over the limit is
// refused for good, not retried the next day.
const AUTO_APPROVE_DEFAULTS = {
  enabled: false,
  mode: "all",
  per_day: 6,
  last_run_at: null,
  last_run_date: null,
  approved_today: 0,
  last_approved: [],
};

function envFlag(v) {
  const s = String(v ?? "")
    .trim()
    .toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "on";
}

function autoApproveEnvDefaults() {
  const mode =
    String(process.env.AUTO_APPROVE_MODE ?? "")
      .trim()
      .toLowerCase() === "policy"
      ? "policy"
      : "all";
  return { enabled: envFlag(process.env.AUTO_APPROVE), mode };
}

// Pieces per day, 1 to 50. An invalid value becomes the default, never "no limit".
function normalizeAutoApprovePerDay(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return AUTO_APPROVE_DEFAULTS.per_day;
  return Math.min(Math.floor(n), 50);
}

// How many more pieces may be approved today. The caller passes today's date in IST, because
// the count starts again at midnight there.
function autoApproveRemainingToday(cfg, istDate) {
  const perDay = normalizeAutoApprovePerDay(cfg && cfg.per_day);
  const usedToday = cfg && cfg.last_run_date === istDate ? Number(cfg.approved_today) || 0 : 0;
  return Math.max(0, perDay - usedToday);
}

function readAutoApproveConfig() {
  const env = autoApproveEnvDefaults();
  const base = { ...AUTO_APPROVE_DEFAULTS, enabled: env.enabled, mode: env.mode };
  const f = AUTO_APPROVE_PATH();
  if (!fs.existsSync(f)) return base;
  try {
    const onDisk = JSON.parse(fs.readFileSync(f, "utf8"));
    const merged = { ...base, ...onDisk };
    merged.mode = merged.mode === "policy" ? "policy" : "all";
    merged.per_day = normalizeAutoApprovePerDay(merged.per_day);
    return merged;
  } catch {
    return base;
  }
}

function writeAutoApproveConfig(cfg) {
  atomicWriteJson(AUTO_APPROVE_PATH(), cfg);
}

function shouldAutoApprove(cfg, metadata) {
  if (!cfg || !cfg.enabled) return false;
  if (cfg.mode === "policy") {
    const policy = String(readIntegrationFields(metadata).auto_post_policy ?? "")
      .trim()
      .toLowerCase();
    return AUTO_POLICY_OPT_IN.has(policy);
  }
  return true;
}

module.exports = {
  normalizePerDay,
  readAutoScheduleConfig,
  writeAutoScheduleConfig,
  normalizeAutoApprovePerDay,
  autoApproveRemainingToday,
  readAutoApproveConfig,
  writeAutoApproveConfig,
  shouldAutoApprove,
};
