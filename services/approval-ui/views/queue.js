// The Queue page: what is running, what is scheduled, and what failed.

const { escapeHtml } = require("@contentstudio/shared/html");
const { renderPage } = require("./page");
const { renderStatsBar } = require("./panels");

const FAIL_PAGE_SIZE = 20;

function fmtDelay(ms) {
  if (ms <= 0) return "now";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${(s / 3600).toFixed(1)}h`;
  return `${(s / 86400).toFixed(1)}d`;
}

function jobRow(job, statusLabel, statusClass) {
  const delay = job.opts?.delay ? job.opts.delay - (Date.now() - job.timestamp) : 0;
  const fireAt = job.opts?.delay
    ? new Date(job.timestamp + job.opts.delay).toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        hour12: false,
      })
    : "—";
  return `<tr>
    <td><input type="checkbox" class="q-cb" data-job-id="${escapeHtml(String(job.id))}" data-job-name="${escapeHtml(job.data?.title || job.data?.folderName || job.name)}"></td>
    <td class="q-job">${escapeHtml(job.name)}</td>
    <td>${escapeHtml(job.data?.title || job.data?.folderName || "—")}</td>
    <td class="${statusClass}">${statusLabel}</td>
    <td class="q-del">${job.opts?.delay ? fmtDelay(delay) : "immediate"}</td>
    <td style="color:#64748b;font-size:11px">${fireAt}</td>
    <td><form class="q-remove-form" method="POST" action="/queue/remove" data-confirm="Remove this job from the queue?"><input type="hidden" name="jobId" value="${escapeHtml(String(job.id))}"><button type="submit" class="q-remove-btn">Remove</button></form></td>
  </tr>`;
}

function section(title, jobs, statusLabel, cls) {
  if (!jobs.length)
    return `<tr><td colspan="7" style="color:#475569;padding:10px 12px">No ${title.toLowerCase()} jobs</td></tr>`;
  return jobs.map((j) => jobRow(j, statusLabel, cls)).join("");
}

// Numbered links that carry ?fpage, so the page survives the automatic refresh.
function queuePager(page, total, size) {
  const pages = Math.max(1, Math.ceil(total / size));
  if (pages <= 1) return "";
  const link = (n, label, cls = "") =>
    n >= 1 && n <= pages && n !== page
      ? `<a class="pager-btn ${cls}" href="?fpage=${n}">${label}</a>`
      : `<span class="pager-btn ${cls}${n === page ? " current" : " disabled"}">${label}</span>`;
  const nums = [];
  const from = Math.max(1, Math.min(page - 2, pages - 4));
  const to = Math.min(pages, Math.max(page + 2, 5));
  if (from > 1) nums.push(link(1, "1"), `<span class="pager-gap">…</span>`);
  for (let i = from; i <= to; i++) nums.push(link(i, String(i)));
  if (to < pages) nums.push(`<span class="pager-gap">…</span>`, link(pages, String(pages)));
  return `<nav class="q-pager" aria-label="Failure pagination">${link(page - 1, "‹")}${nums.join("")}${link(page + 1, "›")}<span class="pager-info">${total} failed</span></nav>`;
}

function renderQueuePage({ active, delayed, failed, failedTotal, fpage }) {
  const failPages = Math.max(1, Math.ceil(failedTotal / FAIL_PAGE_SIZE));
  const content = `
  <div class="queue-section">
    <details class="queue-wrap" open>
      <summary>Queue Inspector (${delayed.length + active.length} pending · ${failedTotal} failed)</summary>
      <div class="queue-scroll">
        <table class="queue-table">
          <thead><tr>
            <th><input type="checkbox" class="q-cb" data-select-all title="Select all" aria-label="Select all queued jobs"></th><th>Job</th><th>Piece</th><th>Status</th><th>Fires in</th><th>Fire at (IST)</th><th></th>
          </tr></thead>
          <tbody>
            ${section("active", active, "Running", "q-act")}
            ${section("delayed", delayed, "Scheduled", "q-del")}
          </tbody>
        </table>
      </div>
      ${
        failedTotal
          ? `
      <div style="margin-top:20px">
        <div style="font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.5px;margin-bottom:8px">Failures — page ${fpage} of ${failPages} · ${failedTotal} total</div>
        <div class="queue-scroll">
        <table class="queue-table">
          <thead><tr><th><input type="checkbox" class="q-cb" data-select-all title="Select all failed" aria-label="Select all failed jobs"></th><th>Job</th><th>Piece</th><th>Attempts</th><th>Error</th><th>Failed at (IST)</th><th></th></tr></thead>
          <tbody>
            ${failed
              .map(
                (j) => `<tr>
              <td><input type="checkbox" class="q-cb" data-job-id="${escapeHtml(String(j.id))}" data-job-name="${escapeHtml(j.data?.title || j.data?.folderName || j.name)}"></td>
              <td class="q-job">${escapeHtml(j.name)}</td>
              <td>${escapeHtml(j.data?.title || j.data?.folderName || "—")}</td>
              <td class="q-fail">${j.attemptsMade}/${j.opts?.attempts || 3}</td>
              <td style="color:#f87171;font-size:11px;max-width:200px;word-break:break-word">${escapeHtml((j.failedReason || "Unknown").slice(0, 200))}</td>
              <td style="color:#64748b;font-size:11px">${j.finishedOn ? new Date(j.finishedOn).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false }) : "—"}</td>
              <td><form class="q-remove-form" method="POST" action="/queue/remove" data-confirm="Remove this failed job?"><input type="hidden" name="jobId" value="${escapeHtml(String(j.id))}"><button type="submit" class="q-remove-btn">Remove</button></form></td>
            </tr>`,
              )
              .join("")}
          </tbody>
        </table>
        </div>
        ${queuePager(fpage, failedTotal, FAIL_PAGE_SIZE)}
      </div>`
          : ""
      }
    </details>
  </div>

  <div class="q-bulk-bar" id="qBulkBar">
    <span class="q-bulk-count"><b id="qBulkCount">0</b> selected</span>
    <button type="button" class="btn btn-q-bulk-remove" data-action="remove-jobs">Remove Selected</button>
    <button type="button" class="btn btn-q-bulk-cancel" data-action="clear-jobs">Clear</button>
  </div>
  <form id="qBulkForm" method="POST" action="/queue/remove-bulk" hidden>
    <div data-values></div>
  </form>`;
  return renderPage(`${renderStatsBar()}${content}`, { nav: "queue" });
}

module.exports = { FAIL_PAGE_SIZE, renderQueuePage };
