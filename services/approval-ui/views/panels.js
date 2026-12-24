// The summary strip, the result banners, and the two automation panels.

const {
  STATES,
  autoApproveRemainingToday,
  normalizePerDay,
  readAutoApproveConfig,
  readAutoScheduleConfig,
  shouldAutoApprove,
} = require("@contentstudio/shared");
const { firstPostedAt } = require("../lib/automation");
const { escapeHtml } = require("@contentstudio/shared/html");
const { listAwaitingApproval, listFolders } = require("../lib/pieces");
const {
  currentISTDate,
  currentISTTime,
  fmtIST,
  istDateOf,
  normalizeDailyTime,
} = require("../lib/time");

const PLATFORM_NAME = {
  instagram: "Instagram",
  facebook: "Facebook",
  linkedin: "LinkedIn",
  youtube: "YouTube",
};

// ── Summary strip ────────────────────────────────────────────────────────────
function computeStats() {
  const today = currentISTDate();
  const weekAgo = istDateOf(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const published = listFolders(STATES.PUBLISHED);
  const byPlatform = Object.fromEntries(Object.keys(PLATFORM_NAME).map((k) => [k, 0]));
  const byPillar = {};
  let postedToday = 0;
  let postedThisWeek = 0;

  for (const { log, metadata } of published) {
    // A reel and its story count once for the platform.
    const platforms = new Set(
      Object.entries(log?.published || {})
        .filter(([, entry]) => entry?.posted_at)
        .map(([logKey]) => logKey.split("_")[0]),
    );
    for (const platform of platforms) {
      if (platform in byPlatform) byPlatform[platform]++;
    }
    const postedAt = firstPostedAt(log);
    if (postedAt) {
      const day = istDateOf(postedAt);
      if (day === today) postedToday++;
      if (day >= weekAgo) postedThisWeek++;
    }
    const pillar = metadata?.pillar || "Uncategorised";
    byPillar[pillar] = (byPillar[pillar] || 0) + 1;
  }

  return {
    published: published.length,
    today: postedToday,
    thisWeek: postedThisWeek,
    pending: listFolders(STATES.PENDING).length,
    inProgress: listFolders(STATES.IN_PROGRESS).length,
    failed: listFolders(STATES.FAILED).length,
    byPlatform,
    byPillar,
  };
}

function renderStatsBar() {
  const stats = computeStats();

  const platformHtml = Object.entries(stats.byPlatform)
    .map(
      ([k, n]) =>
        `<div class="stat-item sub"><span class="stat-n">${n}</span><span class="stat-l">${PLATFORM_NAME[k]}</span></div>`,
    )
    .join("");

  const pillarHtml = Object.entries(stats.byPillar)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([p, n]) => `<span class="pillar-stat">${escapeHtml(p)} <b>${n}</b></span>`)
    .join("");

  return `
  <div class="stats-bar" role="group" aria-label="Pipeline summary">
    <div class="stat-item attn"><span class="stat-n">${stats.pending}</span><span class="stat-l">Pending</span></div>
    <div class="stat-item live"><span class="stat-n">${stats.inProgress}</span><span class="stat-l">In Progress</span></div>
    ${stats.failed ? `<div class="stat-item"><span class="stat-n" style="color:var(--danger)">${stats.failed}</span><span class="stat-l">Failed</span></div>` : ""}
    <div class="stat-divider"></div>
    <div class="stat-item hero"><span class="stat-n">${stats.published}</span><span class="stat-l">Published</span></div>
    <div class="stat-item sub"><span class="stat-n">${stats.today}</span><span class="stat-l">Today</span></div>
    <div class="stat-item sub"><span class="stat-n">${stats.thisWeek}</span><span class="stat-l">This week</span></div>
    <div class="stat-divider"></div>
    ${platformHtml}
    ${pillarHtml ? `<div class="stat-divider"></div><div class="stat-pillars">${pillarHtml}</div>` : ""}
  </div>`;
}

// ── Automation panels ────────────────────────────────────────────────────────
function renderAutoPanel() {
  const cfg = readAutoScheduleConfig();
  const pending = listAwaitingApproval();
  const queueDepth = pending.length;
  const nowIST = currentISTDate();
  // The config file can be edited by hand, so an invalid time falls back to a default.
  const dailyTime = normalizeDailyTime(cfg.time) || "10:00";
  const nextRunIST = `${dailyTime} IST`;
  const lastRunTitle = cfg.last_run_title ? escapeHtml(String(cfg.last_run_title)) : "";
  const perDay = normalizePerDay(cfg.per_day);

  const lastRunSuffix = lastRunTitle ? ` · last: <b>${lastRunTitle}</b>` : "";
  let statusHtml;
  if (!cfg.enabled) {
    statusHtml = `<span class="auto-status">Auto-schedule is <b>off</b> — content won't be picked automatically.</span>`;
  } else if (cfg.last_run_date === nowIST) {
    statusHtml = `<span class="auto-status">✅ Already ran today — next run <b>tomorrow at ${nextRunIST}</b>${lastRunSuffix}</span>`;
  } else if (currentISTTime() >= dailyTime && queueDepth === 0) {
    statusHtml = `<span class="auto-status">⏳ Scheduled time passed — waiting for today's generated content and will post it when it arrives.${lastRunSuffix}</span>`;
  } else {
    statusHtml = `<span class="auto-status">⏰ Next auto-post: <b>today at ${nextRunIST}</b>${lastRunSuffix}</span>`;
  }

  const drainNote =
    queueDepth > 0 && perDay > 0
      ? ` &middot; ~${Math.ceil(queueDepth / perDay)} day${Math.ceil(queueDepth / perDay) !== 1 ? "s" : ""} to drain at ${perDay}/day`
      : "";
  const queueHtml = `<span class="auto-queue">${queueDepth > 0 ? `<b>${queueDepth}</b> unscheduled piece${queueDepth !== 1 ? "s" : ""} in queue${drainNote}` : `<b style="color:#f87171">No unscheduled content</b>`}</span>`;

  return `
  <form method="POST" action="/auto-schedule" class="auto-panel${cfg.enabled ? " on" : ""}">
    <h3>When to post · Auto-Schedule</h3>
    <div class="toggle-wrap">
      <label class="toggle" title="${cfg.enabled ? "Enabled — click to disable" : "Disabled — click to enable"}">
        <input type="checkbox" name="enabled" value="1" ${cfg.enabled ? "checked" : ""} data-submit-on-change>
        <span class="toggle-slider"></span>
      </label>
      <span style="font-size:13px;color:${cfg.enabled ? "#60a5fa" : "#475569"}">${cfg.enabled ? "On" : "Off"}</span>
    </div>
    <div class="auto-time-wrap">
      <span style="font-size:12px;color:#64748b">Daily at</span>
      <input type="time" name="time" value="${dailyTime}" title="Pick-up time in IST" required>
      <span style="font-size:11px;color:#64748b">IST</span>
      <span style="font-size:12px;color:#64748b;margin-left:10px">&times;</span>
      <input type="number" name="per_day" min="1" max="24" value="${perDay}" style="width:56px"
             title="Pieces to release per day. Raise this to drain a backlog — at 1/day a large queue takes months.">
      <span style="font-size:11px;color:#64748b">per day</span>
    </div>
    ${statusHtml}
    ${queueHtml}
    <button type="submit" class="btn btn-auto-save">Save</button>
    <button type="submit" formaction="/auto-schedule/run-now" class="btn auto-run-now" title="Immediately pick and post the next unscheduled piece">▶ Run Now</button>
  </form>`;
}

function renderAutoApprovePanel() {
  const cfg = readAutoApproveConfig();
  const pending = listAwaitingApproval();
  const eligible = pending.filter((p) => shouldAutoApprove({ ...cfg, enabled: true }, p.metadata));
  const queueDepth = pending.length;

  let statusHtml;
  if (!cfg.enabled) {
    statusHtml = `<span class="auto-status">Auto-approve is <b>off</b> — pieces wait for a manual click.</span>`;
  } else if (cfg.mode === "policy") {
    statusHtml = `<span class="auto-status">🤖 Auto-approving pieces whose <b>auto_post_policy</b> opts in${cfg.last_run_at ? ` · last run <b>${fmtIST(cfg.last_run_at)}</b>` : ""}</span>`;
  } else {
    statusHtml = `<span class="auto-status">🤖 Auto-approving <b>all</b> pending pieces${cfg.last_run_at ? ` · last run <b>${fmtIST(cfg.last_run_at)}</b>` : ""}</span>`;
  }

  const remainingToday = autoApproveRemainingToday(cfg, currentISTDate());
  const drainNote =
    cfg.enabled && queueDepth > remainingToday && cfg.per_day > 0
      ? ` &middot; ~${Math.ceil(queueDepth / cfg.per_day)} day${Math.ceil(queueDepth / cfg.per_day) !== 1 ? "s" : ""} to drain at ${cfg.per_day}/day`
      : "";
  const budgetNote = cfg.enabled
    ? ` &middot; <b>${remainingToday}</b> of ${cfg.per_day} left today`
    : "";
  const queueHtml = `<span class="auto-queue">${queueDepth > 0 ? `<b>${eligible.length}</b>/${queueDepth} pending piece${queueDepth !== 1 ? "s" : ""} eligible${budgetNote}${drainNote}` : `<b style="color:#f87171">No pending content</b>`}</span>`;

  return `
  <form method="POST" action="/auto-approve" class="auto-panel${cfg.enabled ? " on" : ""}">
    <h3>What to post · Auto-Approve</h3>
    <div class="toggle-wrap">
      <label class="toggle" title="${cfg.enabled ? "Enabled — click to disable" : "Disabled — click to enable"}">
        <input type="checkbox" name="enabled" value="1" ${cfg.enabled ? "checked" : ""} data-submit-on-change>
        <span class="toggle-slider"></span>
      </label>
      <span style="font-size:13px;color:${cfg.enabled ? "#60a5fa" : "#475569"}">${cfg.enabled ? "On" : "Off"}</span>
    </div>
    <div class="auto-time-wrap">
      <span style="font-size:12px;color:#64748b">Mode</span>
      <select name="mode" title="all = approve every piece · policy = only pieces whose auto_post_policy opts in" >
        <option value="all" ${cfg.mode !== "policy" ? "selected" : ""}>all pieces</option>
        <option value="policy" ${cfg.mode === "policy" ? "selected" : ""}>by policy</option>
      </select>
      <span style="font-size:12px;color:#64748b;margin-left:10px">max</span>
      <input type="number" name="per_day" min="1" max="50" value="${cfg.per_day}" style="width:56px"
             title="Pieces released per day. YouTube allows ~6 uploads/day (10,000 quota units, ~1,600 each) — above that the extras fail permanently.">
      <span style="font-size:11px;color:#64748b">per day</span>
    </div>
    ${statusHtml}
    ${queueHtml}
    <button type="submit" class="btn btn-auto-save">Save</button>
  </form>`;
}

// ── Result banners ───────────────────────────────────────────────────────────
// Every action redirects back to the dashboard with its result in the query string,
// and this turns that into a sentence. `message` must already be escaped.
function flashBanner(kind, message) {
  return `<div class="flash ${kind === "ok" ? "ok" : "err"}" role="status"><span>${message}</span><button class="flash-x" type="button" aria-label="Dismiss">×</button></div>`;
}

function renderFlash(query) {
  const q = query || {};
  const n = (v) => escapeHtml(String(v ?? ""));
  if (q.done === "posted")
    return flashBanner(
      "ok",
      `✅ Approved and queued${q.n ? ` — <b>${n(q.n)}</b> job(s)` : ""}. The piece moved to <b>In Progress</b>; platforms tick off as each posts.`,
    );
  if (q.done === "scheduled")
    return flashBanner(
      "ok",
      `📅 Scheduled${q.n ? ` — <b>${n(q.n)}</b> job(s)` : ""}. It stays in <b>In Progress</b> until its slot; the Queue page shows the exact fire time.`,
    );
  if (q.done === "retried")
    return flashBanner(
      "ok",
      `↺ Re-queued the failed platforms${q.n ? ` — <b>${n(q.n)}</b> job(s)` : ""}.`,
    );
  if (q.done === "republished")
    return flashBanner(
      "ok",
      "↺ Moved back to <b>Pending Approval</b> for republishing — approve it again to post.",
    );
  if (q.done === "requeued")
    return flashBanner(
      "ok",
      "↺ Moved back to <b>Pending Approval</b>. Approve it to retry the whole fan-out.",
    );
  if (q.done === "noop")
    return flashBanner("ok", "Nothing to retry — every platform on this piece already succeeded.");
  if (q.done === "removed")
    return flashBanner(
      "ok",
      "🗑 Moved to <b>Deleted</b>. It will not be posted. Open the Deleted section to restore it or erase it for good.",
    );
  if (q.done === "removedBulk")
    return flashBanner(
      Number(q.skipped) > 0 ? "err" : "ok",
      `🗑 Moved <b>${n(q.n)}</b> piece(s) to <b>Deleted</b>.${Number(q.skipped) > 0 ? ` <b>${n(q.skipped)}</b> were skipped — only Pending and Failed pieces can be removed.` : ""}`,
    );
  if (q.done === "restored") return flashBanner("ok", "↩ Restored to <b>Pending Approval</b>.");
  if (q.done === "purged")
    return flashBanner("ok", "✕ Permanently deleted — the piece's files are gone from disk.");
  if (q.done === "bulk")
    return flashBanner(
      Number(q.skipped) > 0 ? "err" : "ok",
      `📅 Bulk scheduled <b>${n(q.n)}</b> piece(s), one per day.${Number(q.skipped) > 0 ? ` <b>${n(q.skipped)}</b> were skipped — check the server log for why.` : ""}`,
    );
  if (q.gen === "ok")
    return flashBanner(
      "ok",
      `✅ Generation queued${q.n ? ` — ${n(q.n)} piece(s)` : ""}. The content factory is creating it in the background (a few minutes); it appears under <b>Pending Approval</b> when ready — watch <b>In Production</b> below for progress.`,
    );
  if (q.gen === "err")
    return flashBanner(
      "err",
      `❌ Generation was not acknowledged. Check the content factory before retrying; the same request ID is safe to retry${q.rid ? `: <code>${n(String(q.rid).slice(0, 128))}</code>` : ""}.`,
    );
  if (q.gen === "invalid")
    return flashBanner(
      "err",
      "❌ Generation request was invalid. Check the topic, format, count, and autonomy fields.",
    );
  if (q.series === "ok") return flashBanner("ok", "✅ Series saved.");
  if (q.series === "err")
    return flashBanner("err", "❌ Series action failed — is the content factory running?");
  if (q.series === "invalid")
    return flashBanner(
      "err",
      "❌ Series request was invalid. Name, pillar, cadence, and at least one valid format are required.",
    );
  return "";
}

module.exports = {
  renderAutoApprovePanel,
  renderAutoPanel,
  renderFlash,
  renderStatsBar,
};
