// One piece on the dashboard: preview, status per platform, and the actions that are
// possible in its current state.

const {
  DEFAULT_BRAND,
  STATES,
  getImagePaths,
  getTargetJobs,
  parsePieceKey,
  resolveMedia,
} = require("@contentstudio/shared");
const { escapeHtml } = require("@contentstudio/shared/html");
const { DELETED_STATE } = require("../lib/pieces");
const { fmtIST, futurePostAt } = require("../lib/time");
const {
  FORMAT_ICON,
  FORMAT_LABEL,
  formatOf,
  platformsFor,
  previewPlatformsFor,
} = require("./labels");

function platformTags(log, metadata) {
  return platformsFor(metadata)
    .map(({ logKey, label }) => {
      const entry = log?.published?.[logKey];
      const done = !!entry?.posted_at;
      const failed = !!entry?.permanent;
      const retrying = !!entry?.retrying;
      const cls = done ? "done" : failed ? "fail" : retrying ? "retry" : "";
      const icon = done ? " ✓" : failed ? " ✗" : retrying ? " ↻" : "";
      return `<span class="p-tag ${cls}">${label}${icon}</span>`;
    })
    .join("");
}

// What happened on each platform: posted (with links), queued, failed or waiting,
// followed by the most recent errors.
function renderStatusTimeline(log, state, metadata) {
  const rows = platformsFor(metadata)
    .map(({ logKey, label, icon }) => {
      const entry = log?.published?.[logKey];
      const posted = entry?.posted_at;
      const failed = entry?.permanent;
      const retrying = entry?.retrying;
      const prevAt = entry?.previous_posted_at;

      if (posted) {
        const postUrl = entry?.url;
        const urlHistory = entry?.url_history || [];
        const urlLink = postUrl
          ? `<a href="${escapeHtml(postUrl)}" target="_blank" rel="noopener" class="tl-url" title="Open post">🔗</a>`
          : "";
        const historyLinks =
          urlHistory.length > 0
            ? urlHistory
                .map(
                  (h, i) =>
                    `<a href="${escapeHtml(h.url)}" target="_blank" rel="noopener" class="tl-url-history" title="Previous post (${fmtIST(h.posted_at)})">🔗#${i + 1}</a>`,
                )
                .join(" ")
            : "";
        return `<div class="tl-row tl-ok">
        <span class="tl-icon">${icon}</span>
        <span class="tl-label">${label}</span>
        <span class="tl-time">✓ ${fmtIST(posted)}${prevAt ? ` <span class="tl-prev">(prev: ${fmtIST(prevAt)})</span>` : ""}</span>
        ${urlLink}${historyLinks ? ` <span class="tl-url-hist">${historyLinks}</span>` : ""}
      </div>`;
      }
      if (failed) {
        const errMsg = escapeHtml((entry.error || "").slice(0, 120));
        return `<div class="tl-row tl-fail">
        <span class="tl-icon">${icon}</span>
        <span class="tl-label">${label}</span>
        <span class="tl-err">✗ ${errMsg || "Unknown error"}</span>
      </div>`;
      }
      if (retrying) {
        return `<div class="tl-row tl-retry">
        <span class="tl-icon">${icon}</span>
        <span class="tl-label">${label}</span>
        <span class="tl-time">↻ Queued ${fmtIST(entry.queued_at)}</span>
      </div>`;
      }
      // Never attempted — show only for IN_PROGRESS cards
      if (state === STATES.IN_PROGRESS) {
        return `<div class="tl-row tl-wait">
        <span class="tl-icon">${icon}</span>
        <span class="tl-label">${label}</span>
        <span class="tl-dim">⏳ Waiting</span>
      </div>`;
      }
      return ""; // PUBLISHED with never-attempted = story that didn't need to run
    })
    .filter(Boolean)
    .join("");

  // Last 3 entries from the global error log
  const errors = (log?.errors || []).slice(-3);
  const errBlock = errors.length
    ? `
    <div class="tl-errlog">
      <div class="tl-errlog-head">Recent errors (showing last ${errors.length})</div>
      ${errors
        .map(
          (e) => `<div class="tl-errlog-row">
        <span class="tl-errlog-job">${escapeHtml(e.job)}</span>
        <span class="tl-errlog-msg">${escapeHtml((e.error || "").slice(0, 100))}</span>
        <span class="tl-dim">${fmtIST(e.at)}</span>
      </div>`,
        )
        .join("")}
    </div>`
    : "";

  if (!rows && !errBlock) return "";
  return `<div class="tl-wrap">${rows}${errBlock}</div>`;
}

function ageLabel(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 90) return `${Math.round(s)}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 172800) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

function renderCard(item) {
  const { folderName, state, metadata, log } = item;
  const preparedPostTarget = futurePostAt(metadata);
  // The brand comes from the folder name only, never from the request or the log.
  const { brand, folder } = parsePieceKey(folderName);
  const title = metadata?.title || folder;
  const pillar = metadata?.pillar || "";
  const isRepublish = log?.is_republish;
  const brandBadge =
    brand !== DEFAULT_BRAND
      ? `<span class="badge brand" title="Brand">${escapeHtml(brand)}</span>`
      : "";

  // "Published (n/m)": m platforms were targeted, n succeeded. Older pieces without an
  // explicit target list show a plain "Published" when nothing failed.
  const targetKeys = getTargetJobs(log);
  const failedTargets = targetKeys.filter((k) => log?.published?.[k]?.permanent === true);
  const hasExplicitTargets = Array.isArray(log?.target_jobs) && log.target_jobs.length > 0;

  const platforms = platformsFor(metadata);
  const failedPlatforms = platforms.filter(
    ({ logKey }) => log?.published?.[logKey]?.permanent === true,
  );

  let badgeClass = "pending";
  let badgeLabel = "Pending";
  if (state === STATES.IN_PROGRESS) {
    badgeClass = "progress";
    badgeLabel = "In Progress";
  }
  if (state === STATES.PUBLISHED) {
    badgeClass = "published";
    badgeLabel =
      failedTargets.length > 0 || hasExplicitTargets
        ? `Published (${targetKeys.length - failedTargets.length}/${targetKeys.length})`
        : "Published";
  }
  if (state === STATES.FAILED) {
    badgeClass = "failed";
    badgeLabel = "Failed";
  }
  if (state === STATES.PENDING && log?.can_republish === false && log?.republish_count > 0) {
    badgeClass = "republish";
    badgeLabel = "Republish";
  }
  if (state === DELETED_STATE) {
    badgeClass = "removed";
    badgeLabel = log?.deleted_from ? `Removed from ${log.deleted_from}` : "Removed";
  }

  const groupAssignments = log?.group_assignments || [];
  const folderNameEscaped = escapeHtml(folderName);

  function renderSelectivePanel() {
    const platformRows = platforms
      .map(({ jobType, logKey, label, icon }) => {
        const entry = log?.published?.[logKey];
        const done = !!entry?.posted_at;
        const failed = !!entry?.permanent;
        const retrying = !!entry?.retrying;
        const statusIcon = done ? "✓" : failed ? "✗" : retrying ? "↻" : "–";
        const statusCls = done ? "sp-done" : failed ? "sp-fail" : retrying ? "sp-retry" : "sp-none";
        const checked = !done ? "checked" : "";
        return `<label class="sp-row">
        <input type="checkbox" name="platforms[]" value="${escapeHtml(jobType)}" ${checked}>
        <span class="sp-icon ${statusCls}">${statusIcon}</span>
        <span class="sp-label">${icon} ${label}</span>
      </label>`;
      })
      .join("");

    const groupRows = groupAssignments
      .map((a) => {
        const gDone = a.status === "posted";
        const gFail = a.status === "failed";
        const statusIcon = gDone ? "✓" : gFail ? "✗" : "–";
        const statusCls = gDone ? "sp-done" : gFail ? "sp-fail" : "sp-none";
        const checked = !gDone ? "checked" : "";
        return `<label class="sp-row">
        <input type="checkbox" name="groupIds[]" value="${escapeHtml(a.group_id)}" ${checked}>
        <span class="sp-icon ${statusCls}">${statusIcon}</span>
        <span class="sp-label">🏘 ${escapeHtml(a.group_name)}</span>
      </label>`;
      })
      .join("");

    return `
    <div class="sp-panel">
      <form method="POST" action="/post-selective">
        <input type="hidden" name="folderName" value="${folderNameEscaped}">
        <div class="sp-grid">
          <div class="sp-col">
            <div class="sp-col-head">Platforms</div>
            ${platformRows}
          </div>
          ${
            groupRows
              ? `<div class="sp-col">
            <div class="sp-col-head">FB Groups</div>
            ${groupRows}
          </div>`
              : ""
          }
        </div>
        <div class="sp-footer">
          <button type="submit" class="btn btn-selective">▶ Post Selected</button>
          <button type="button" class="btn btn-sp-util" data-choose="all">All</button>
          <button type="button" class="btn btn-sp-util" data-choose="none">None</button>
          <button type="button" class="btn btn-sp-util" data-choose="failed">Failed only</button>
        </div>
      </form>
    </div>`;
  }

  const actions = [];

  if (state === STATES.PENDING) {
    // A piece that carries its own posting slot keeps it unless someone picks another
    // time under Schedule. Everything else posts straight away.
    const primaryLabel = preparedPostTarget ? "✓ Approve &amp; Schedule" : "▶ Post Now";
    const primaryConfirm = preparedPostTarget
      ? `Approve &quot;${escapeHtml(title.slice(0, 70))}&quot; and schedule it for ${escapeHtml(preparedPostTarget.label)} IST?`
      : `Post &quot;${escapeHtml(title.slice(0, 70))}&quot; to all target platforms now?`;
    actions.push(`
      <form method="POST" action="/approve" data-confirm="${primaryConfirm}">
        <input type="hidden" name="folderName" value="${folderNameEscaped}">
        <button class="btn btn-approve" type="submit">${primaryLabel}</button>
        <details class="sched-details">
          <summary class="btn btn-ghost">📅 Schedule</summary>
          <span class="schedule-row">
            <input type="date" name="schedDate" aria-label="Schedule date">
            <input type="time" name="schedTime" value="10:00" aria-label="Schedule time (IST)">
            <span class="cmd-label">IST</span>
            <button class="btn btn-ghost" type="submit" name="scheduled" value="1">Set</button>
          </span>
        </details>
      </form>
    `);
  }

  if (failedPlatforms.length > 0 && state === STATES.PUBLISHED) {
    const failNames = failedPlatforms.map(({ label }) => label).join(", ");
    actions.push(`
      <form method="POST" action="/retry-failed">
        <input type="hidden" name="folderName" value="${folderNameEscaped}">
        <button class="btn btn-danger" type="submit" title="Retry: ${escapeHtml(failNames)}">↺ Retry Failed (${failedPlatforms.length})</button>
      </form>
    `);
  }

  if (state === STATES.PUBLISHED && log?.can_republish && failedTargets.length === 0) {
    // Republishing everything is offered only when every target succeeded.
    actions.push(`
      <form method="POST" action="/republish" data-confirm="Republish this piece to every target platform again?">
        <input type="hidden" name="folderName" value="${folderNameEscaped}">
        <button class="btn btn-republish" type="submit">↺ Republish</button>
      </form>
    `);
  }

  if (state === STATES.FAILED) {
    actions.push(`
      <form method="POST" action="/retry">
        <input type="hidden" name="folderName" value="${folderNameEscaped}">
        <button class="btn btn-approve" type="submit">↺ Retry</button>
      </form>
    `);
  }

  // Remove takes a piece out of the queue without destroying it. IN_PROGRESS can still
  // have live jobs and PUBLISHED is the record of real posts, so neither offers it.
  if (state === STATES.PENDING || state === STATES.FAILED) {
    actions.push(`
      <form method="POST" action="/delete" data-confirm="Remove &quot;${escapeHtml(title.slice(0, 70))}&quot; from the queue? It moves to Deleted and can be restored.">
        <input type="hidden" name="folderName" value="${folderNameEscaped}">
        <button class="btn btn-ghost btn-remove" type="submit" title="Move to Deleted — reversible">🗑 Remove</button>
      </form>
    `);
  }

  if (state === DELETED_STATE) {
    actions.push(`
      <form method="POST" action="/restore">
        <input type="hidden" name="folderName" value="${folderNameEscaped}">
        <button class="btn btn-approve" type="submit" title="Move back to Pending Approval">↩ Restore</button>
      </form>
      <form method="POST" action="/delete-permanent" class="purge-form">
        <input type="hidden" name="folderName" value="${folderNameEscaped}">
        <input type="hidden" name="confirm" value="DELETE">
        <button class="btn btn-danger" type="submit" title="Erase the rendered files from disk — cannot be undone">✕ Delete permanently</button>
      </form>
    `);
  }

  // State reason — why the piece is where it is.
  const stateHistory = log?.state_history || [];
  const lastTransition = stateHistory.length > 0 ? stateHistory[stateHistory.length - 1] : null;
  const stateReasonHtml = lastTransition
    ? `<div class="state-reason" title="Full history: ${stateHistory.map((h) => escapeHtml(h.reason)).join(" → ")}">
        <span class="state-reason-label">Why here:</span>
        <span class="state-reason-text">${escapeHtml(lastTransition.reason)}</span>
        <span class="state-reason-time">${fmtIST(lastTransition.at)}</span>
      </div>`
    : "";

  const canPostSelective = state === STATES.PUBLISHED;
  const selectiveBtnHtml = canPostSelective
    ? `
    <button type="button"
      class="btn btn-selective-toggle"
      data-action="choose-platforms"
      title="Choose exactly which platforms and groups to post to">
      🎯 Post Selective
    </button>`
    : "";

  let groupBlock = "";
  if (groupAssignments.length > 0) {
    const rows = groupAssignments
      .map((a) => {
        const icon = a.status === "posted" ? "✓" : a.status === "failed" ? "✗" : "⏳";
        const cls = a.status === "posted" ? "g-done" : a.status === "failed" ? "g-fail" : "g-sched";
        const dateStr = new Date(a.posted_at || a.scheduled_at).toLocaleDateString("en-IN", {
          timeZone: "Asia/Kolkata",
          day: "numeric",
          month: "short",
        });
        return `<div class="group-row"><span style="color:var(--text-2)">${icon} ${escapeHtml(a.group_name)}</span><span class="${cls}">${dateStr}</span></div>`;
      })
      .join("");
    groupBlock = `<div class="groups-block"><div class="log-row" style="margin-bottom:5px">FB GROUPS</div>${rows}</div>`;
  }

  const publishedAt = log?.published?.instagram_reel?.posted_at
    ? `<div class="log-row">Published: <span>${new Date(log.published.instagram_reel.posted_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}</span></div>`
    : "";

  const scheduledFor =
    log?.scheduled_for && !log?.published?.instagram_reel?.posted_at
      ? `<div class="log-row">⏰ Scheduled: <span>${new Date(log.scheduled_for).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST</span></div>`
      : state === STATES.PENDING && preparedPostTarget
        ? `<div class="log-row">🕒 Intended post: <span>${escapeHtml(preparedPostTarget.label)} IST</span></div>`
        : "";

  // resolveMedia/getImagePaths decide what a piece contains; see shared/.
  let mediaKind = "video";
  let imageCount = 0;
  try {
    mediaKind = resolveMedia(item.folderPath, metadata).kind;
    if (mediaKind === "image" || mediaKind === "carousel") {
      imageCount = getImagePaths(item.folderPath, metadata).length;
    }
  } catch (_) {}

  const format = formatOf(metadata);
  const fmtLabel = FORMAT_LABEL[format] || format;
  const fmtIcon = FORMAT_ICON[format] || "•";

  const createdMs = (() => {
    const t = Date.parse(metadata?.createdAt || "");
    return Number.isFinite(t) ? t : item.mtimeMs || 0;
  })();
  const age = ageLabel(createdMs);

  // Two separate controls for two intents: ▶ plays the reel in place, ⤢ opens the full
  // preview. The stage is a <div> because buttons cannot be nested.
  const canPlayInline = mediaKind === "video";
  const mediaStage = `
    <div class="card-media"
      data-folder="${folderNameEscaped}"
      data-kind="${escapeHtml(mediaKind)}"
      data-imagecount="${imageCount}"
      data-thumbnail="${log?.has_thumbnail ? "1" : "0"}"
      data-platforms="${escapeHtml(previewPlatformsFor(metadata).join(","))}">
      <span class="media-holder">${
        mediaKind === "none"
          ? `<span class="media-empty"><span class="me-ico">📝</span><span>Text / link post</span></span>`
          : `<span class="media-empty"><span class="me-ico">${fmtIcon}</span><span>${escapeHtml(fmtLabel)}</span></span>`
      }</span>
      <span class="media-scrim"></span>
      <span class="fmt-chip f-${escapeHtml(format)}">${fmtIcon} ${escapeHtml(fmtLabel)}</span>
      ${imageCount > 1 ? `<span class="media-count">${imageCount} cards</span>` : ""}
      ${age ? `<span class="media-age">${escapeHtml(age)}</span>` : ""}
      <span class="media-actions">
        ${
          canPlayInline
            ? `<button type="button" class="media-play" aria-label="Play: ${escapeHtml(title.slice(0, 80))}"><span class="mp-icon" aria-hidden="true">▶</span></button>`
            : ""
        }
        <button type="button" class="media-expand" aria-label="Open full preview: ${escapeHtml(title.slice(0, 80))}" title="Full preview (side-by-side captions)">⤢</button>
      </span>
    </div>`;

  const autoTag = log?.auto_scheduled
    ? `<span class="badge progress" title="Scheduled by the auto-scheduler">🤖 Auto</span>`
    : "";

  const checkboxHtml =
    state === STATES.PENDING
      ? `<input type="checkbox" class="card-checkbox" data-folder="${folderNameEscaped}" aria-label="Select for bulk schedule" title="Select for bulk schedule">`
      : "";

  // The caption editor starts empty and loads its text when opened. Inlining the
  // captions of every card would read hundreds of files on each render.
  const canEditCaptions = state === STATES.PENDING || state === STATES.IN_PROGRESS;
  const capField = (name, label, rows) => `
      <div class="cap-field">
        <div class="cap-field-head"><label for="cap-${name}-${folderNameEscaped}">${label}</label><span class="cap-count"></span></div>
        <textarea id="cap-${name}-${folderNameEscaped}" name="${name}" rows="${rows}" placeholder="loading…"></textarea>
      </div>`;
  const capEditorHtml = canEditCaptions
    ? `
    <button class="cap-edit-toggle" type="button">✏ Edit captions</button>
    <div class="cap-editor">
      ${capField("instagram", "Instagram", 3)}
      ${capField("facebook", "Facebook", 3)}
      ${capField("linkedin", "LinkedIn", 3)}
      ${capField("youtube_title", "YouTube title", 1)}
      ${capField("youtube_description", "YouTube description", 4)}
      <div class="save-row">
        <button class="btn btn-save-cap" type="button">💾 Save captions</button>
        <span class="cap-draft-msg"></span>
      </div>
    </div>`
    : "";

  // What the search box matches against.
  const searchIndex = [title, folder, folderName, brand, format, fmtLabel, pillar]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  return `
    <article class="card ${state.toLowerCase().replace("_", "-")}"
      data-folder="${folderNameEscaped}"
      data-format="${escapeHtml(format)}"
      data-brand="${escapeHtml(brand)}"
      data-brandname="${escapeHtml(brand === DEFAULT_BRAND ? "Default brand" : brand)}"
      data-title="${escapeHtml(title)}"
      data-badge="${escapeHtml(badgeLabel)}"
      data-badgeclass="${badgeClass}"
      data-created="${createdMs}"
      data-search="${escapeHtml(searchIndex)}">
      ${checkboxHtml}
      ${mediaStage}
      <div class="card-body">
        <button type="button" class="card-head" aria-expanded="false">
          <span class="card-meta">
            ${brandBadge}<span class="badge ${badgeClass}">${badgeLabel}</span>
            ${autoTag}
            ${isRepublish ? `<span class="badge republish">Republish #${log.republish_count}</span>` : ""}
            ${pillar ? `<span class="badge pending">${escapeHtml(pillar)}</span>` : ""}
            <span class="card-expand-icon" aria-hidden="true">▸</span>
          </span>
          <span class="title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
        </button>
        <div class="platforms">${platformTags(log, metadata)}</div>
        ${scheduledFor}
        <div class="actions">
          ${actions.join("")}
        </div>
        <div class="card-detail">
          ${stateReasonHtml}
          ${renderStatusTimeline(log, state, metadata)}
          ${publishedAt}
          ${groupBlock}
          ${capEditorHtml}
          ${selectiveBtnHtml ? `<div class="actions" style="margin-top:var(--s2)">${selectiveBtnHtml}</div>` : ""}
          ${canPostSelective ? renderSelectivePanel() : ""}
        </div>
      </div>
    </article>
  `;
}

module.exports = { renderCard };
