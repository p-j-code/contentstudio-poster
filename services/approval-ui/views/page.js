// The page shell every screen shares: header, dialogs, preview window and scripts.
// Styles and browser code live in ../public and are served from /assets.

function renderPage(content, opts = {}) {
  const activeNav = opts.nav || "dashboard";
  const navLink = (href, label, key) =>
    `<a class="nav-link${activeNav === key ? " active" : ""}" href="${href}"${activeNav === key ? ' aria-current="page"' : ""}>${label}</a>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ContentStudio Social Poster</title>
<link rel="stylesheet" href="/assets/styles.css">
</head>
<body data-density="grid">
<script src="/assets/js/early.js"></script>
<a class="skip-link" href="#work">Skip to content</a>
<header class="app-header">
  <div class="shell app-header-inner">
    <span class="brand"><span class="dot"></span><span>ContentStudio Social Poster</span></span>
    <nav class="app-nav" aria-label="Primary">
      ${navLink("/", "Dashboard", "dashboard")}
      ${navLink("/queue", "Queue", "queue")}
    </nav>
    <span class="header-spacer"></span>
    <div class="refresh-ctl" id="refreshCtl" title="This page reloads itself. It never reloads while you are typing, previewing, or have unsaved work.">
      <span id="refreshLabel">auto ·&nbsp;30s</span>
      <button class="refresh-btn" id="refreshToggle" type="button" aria-label="Pause auto-refresh">⏸</button>
      <button class="refresh-btn" id="refreshNow" type="button" aria-label="Refresh now">⟳</button>
    </div>
  </div>
</header>
<main class="shell" id="work">
${content}
</main>
<button class="to-top" id="toTop" title="Back to top" aria-label="Back to top">&#8593;</button>
<div id="toastHost" aria-live="polite" aria-atomic="false"></div>

<div class="confirm-overlay" id="actionConfirm" aria-hidden="true">
  <section class="confirm-shell" role="dialog" aria-modal="true" aria-labelledby="actionConfirmTitle" aria-describedby="actionConfirmMessage">
    <div class="confirm-kicker">Final check</div>
    <h2 class="confirm-title" id="actionConfirmTitle">Confirm this action</h2>
    <p class="confirm-message" id="actionConfirmMessage"></p>
    <div class="confirm-actions">
      <button class="btn btn-ghost" id="actionConfirmCancel" type="button">Cancel</button>
      <button class="btn btn-approve" id="actionConfirmProceed" type="button">Confirm &amp; continue</button>
    </div>
  </section>
</div>

<div class="bulk-bar" id="bulkBar" role="region" aria-label="Bulk schedule">
  <span class="bulk-bar-count"><b id="bulkCount">0</b> selected</span>
  <input type="date" id="bulkDate" aria-label="Bulk start date">
  <input type="time" id="bulkTime" value="10:00" aria-label="Bulk start time">
  <span style="font-size:var(--fz-xs);color:var(--text-3)">IST · +1 day each</span>
  <button class="btn btn-bulk" type="button" data-action="schedule-selected">📅 Schedule All</button>
  <button class="btn btn-ghost btn-remove" type="button" data-action="remove-selected">🗑 Remove</button>
  <button class="btn btn-bulk-cancel" type="button" data-action="clear-selection">✕ Clear</button>
</div>
<form id="bulkForm" method="POST" action="/bulk-schedule" hidden>
  <input type="hidden" name="startDate" id="bulkFormDate">
  <input type="hidden" name="startTime" id="bulkFormTime">
  <div data-values></div>
</form>
<form id="bulkRemoveForm" method="POST" action="/delete-bulk" hidden>
  <div data-values></div>
</form>

<div class="pm-overlay" id="previewModal" role="dialog" aria-modal="true" aria-label="Content preview">
  <div class="pm-shell">
    <div class="pm-header">
      <span class="pm-title" id="pmTitle"></span>
      <div class="pm-badges" id="pmBadges"></div>
      <div class="pm-nav">
        <button id="pmPrev" type="button" title="Previous piece (←)">&#8592;</button>
        <span id="pmCounter"></span>
        <button id="pmNext" type="button" title="Next piece (→)">&#8594;</button>
      </div>
      <button class="pm-close" id="pmClose" type="button" title="Close (Esc)">&#x2715;</button>
    </div>
    <div class="pm-body">
      <div class="pm-stage">
        <div class="pm-phone">
          <video id="pmVideo" controls playsinline preload="none"></video>
          <!-- One of these three is shown, depending on what the piece contains. -->
          <div class="pm-slides" id="pmSlides"><div class="pm-slides-track" id="pmSlidesTrack"></div></div>
          <div class="pm-nomedia" id="pmNoMedia"></div>
        </div>
        <div class="pm-dots" id="pmDots"></div>
        <div class="pm-stage-hint" id="pmHint">Reel / Short</div>
      </div>
      <div class="pm-right">
        <div class="pm-plat-tabs" role="tablist">
          <div class="pm-plat-tab active" data-plat="instagram" role="tab" tabindex="0" title="1">📸 Instagram</div>
          <div class="pm-plat-tab" data-plat="facebook"  role="tab" tabindex="0" title="2">👍 Facebook</div>
          <div class="pm-plat-tab" data-plat="linkedin"  role="tab" tabindex="0" title="3">💼 LinkedIn</div>
          <div class="pm-plat-tab" data-plat="youtube"   role="tab" tabindex="0" title="4">▶️ YouTube</div>
        </div>
        <div class="pm-plat-panel active" id="pp-instagram" role="tabpanel">
          <div class="mock-ig">
            <div class="mock-ig-header">
              <div class="mock-ig-avatar mock-initial"></div>
              <span class="mock-ig-user mock-name"></span>
              <span class="mock-ig-follow">Follow</span>
            </div>
            <div class="mock-ig-actions">❤️ 💬 ✈️</div>
            <div class="mock-ig-likes">Liked by <b>customers</b> and others</div>
            <div class="mock-ig-caption"><span class="ig-user mock-name"></span><span id="pp-ig-cap"></span></div>
          </div>
        </div>
        <div class="pm-plat-panel" id="pp-facebook" role="tabpanel">
          <div class="mock-fb">
            <div class="mock-fb-header">
              <div class="mock-fb-avatar mock-initial"></div>
              <div class="mock-fb-meta">
                <div class="mock-fb-name mock-name"></div>
                <div class="mock-fb-time">Just now · 🌐</div>
              </div>
            </div>
            <div class="mock-fb-caption" id="pp-fb-cap"></div>
            <div class="mock-fb-actions">
              <div class="mock-fb-act">👍 Like</div><div class="mock-fb-act">💬 Comment</div><div class="mock-fb-act">↗️ Share</div>
            </div>
          </div>
        </div>
        <div class="pm-plat-panel" id="pp-linkedin" role="tabpanel">
          <div class="mock-li">
            <div class="mock-li-header">
              <div class="mock-li-avatar mock-initial"></div>
              <div class="mock-li-meta">
                <div class="mock-li-name mock-name"></div>
                <div class="mock-li-time">Just now · 🌐</div>
              </div>
            </div>
            <div class="mock-li-caption" id="pp-li-cap"></div>
            <div class="mock-li-stats">🔥 reactions · 💬 comments</div>
            <div class="mock-li-actions">
              <div class="mock-li-act">👍 Like</div><div class="mock-li-act">💬 Comment</div>
              <div class="mock-li-act">↗️ Repost</div><div class="mock-li-act">✉️ Send</div>
            </div>
          </div>
        </div>
        <div class="pm-plat-panel" id="pp-youtube" role="tabpanel">
          <div class="mock-yt">
            <div class="mock-yt-thumb" id="pp-yt-thumb"><div class="yt-play">▶</div></div>
            <div class="mock-yt-meta">
              <div class="mock-yt-title" id="pp-yt-title"></div>
              <div class="mock-yt-sub">0 views · Just now · #Shorts</div>
            </div>
            <div class="mock-yt-channel">
              <div class="mock-yt-avatar mock-initial"></div>
              <span class="mock-yt-cname mock-name"></span>
            </div>
            <div class="mock-yt-desc" id="pp-yt-desc"></div>
          </div>
        </div>
        <div class="pm-caplen" id="pmCapLen"></div>
      </div>
    </div>
  </div>
</div>

<script type="module" src="/assets/js/main.js"></script>
</body></html>`;
}

module.exports = { renderPage };
