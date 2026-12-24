// The main screen: pieces grouped by state, then the panels that control generation
// and posting.

const { DEFAULT_BRAND, STATES, parsePieceKey } = require("@contentstudio/shared");
const { escapeHtml } = require("@contentstudio/shared/html");
const { DELETED_STATE, listFolders } = require("../lib/pieces");
const { renderCard } = require("./card");
const {
  renderGeneratePanel,
  renderGenerationSchedulePanel,
  renderInProductionPanel,
} = require("./factory-panels");
const { FORMAT_ICON, FORMAT_LABEL, formatOf } = require("./labels");
const { renderPage } = require("./page");
const {
  renderAutoApprovePanel,
  renderAutoPanel,
  renderFlash,
  renderStatsBar,
} = require("./panels");

const SECTIONS = [
  { state: STATES.PENDING, label: "Pending Approval", open: true },
  { state: STATES.IN_PROGRESS, label: "In Progress", open: true },
  { state: STATES.FAILED, label: "Failed", open: false },
  { state: STATES.PUBLISHED, label: "Published", open: false },
  { state: DELETED_STATE, label: "Deleted", open: false },
];

function renderCommandBar(allItems) {
  const formatCounts = new Map();
  const brandCounts = new Map();
  for (const item of allItems) {
    const f = formatOf(item.metadata);
    formatCounts.set(f, (formatCounts.get(f) || 0) + 1);
    const pieceBrand = parsePieceKey(item.folderName).brand;
    brandCounts.set(pieceBrand, (brandCounts.get(pieceBrand) || 0) + 1);
  }

  const formatChips = [
    `<button class="chip" data-format="all" aria-pressed="true">All<span class="chip-n">${allItems.length}</span></button>`,
    ...[...formatCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(
        ([f, n]) =>
          `<button class="chip" data-format="${escapeHtml(f)}" aria-pressed="false">${FORMAT_ICON[f] || "•"} ${escapeHtml(FORMAT_LABEL[f] || f)}<span class="chip-n">${n}</span></button>`,
      ),
  ].join("");
  const brandOptions = [
    `<option value="all">All brands (${allItems.length})</option>`,
    ...[...brandCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(
        ([brand, count]) =>
          `<option value="${escapeHtml(brand)}">${escapeHtml(brand === DEFAULT_BRAND ? "Default brand" : brand)} (${count})</option>`,
      ),
  ].join("");

  return `
  <div class="cmd-bar" role="search">
    <div class="cmd-search" id="cmdSearchWrap">
      <span class="cs-ico" aria-hidden="true">🔎</span>
      <input type="search" id="cmdSearch" placeholder="Search title, id or format…  (press /)" aria-label="Search pieces" autocomplete="off">
      <button class="cs-clear" id="cmdSearchClear" type="button" aria-label="Clear search">×</button>
    </div>
    <div class="chip-group" role="group" aria-label="Filter by format">${formatChips}</div>
    <div class="cmd-right">
      <label class="cmd-label" for="cmdBrand">Brand</label>
      <select id="cmdBrand" aria-label="Filter approval content by brand">${brandOptions}</select>
      <span class="result-note" id="resultNote"></span>
      <span class="cmd-sep"></span>
      <label class="cmd-label" for="cmdSort">Sort</label>
      <select id="cmdSort" aria-label="Sort order">
        <option value="new">Newest</option>
        <option value="old">Oldest</option>
        <option value="title">Title A–Z</option>
      </select>
      <label class="cmd-label" for="cmdPageSize">Per page</label>
      <select id="cmdPageSize" aria-label="Pieces per page">
        <option value="12">12</option>
        <option value="24">24</option>
        <option value="48">48</option>
        <option value="0">All</option>
      </select>
      <div class="seg" id="cmdDensity" role="group" aria-label="Layout density">
        <button type="button" data-density="grid">▦ Grid</button>
        <button type="button" data-density="list">☰ List</button>
      </div>
      <button class="expand-btn" type="button" id="pauseAll" title="Stop every reel playing on this page">⏸ Pause all</button>
      <button class="expand-btn" type="button" data-action="collapse-cards">Collapse cards</button>
    </div>
  </div>
  <div class="empty" id="noResults" hidden>
    <span>Nothing matches this search, brand, or format filter. Clear the search box, or pick <b>All</b>.</span>
  </div>`;
}

function renderSection({ state, label, open }, items) {
  const cards = items.map(renderCard).join("");
  const failCount = items.filter((i) =>
    Object.values(i.log?.published || {}).some((e) => e?.permanent),
  ).length;
  const retryCount = items.filter((i) =>
    Object.values(i.log?.published || {}).some((e) => e?.retrying),
  ).length;
  const summaryTags = [
    failCount > 0 ? `<span class="s-tag has-fail">${failCount} failed</span>` : "",
    retryCount > 0 ? `<span class="s-tag has-retry">${retryCount} retrying</span>` : "",
  ]
    .filter(Boolean)
    .join("");

  return `<section class="section" data-section="${escapeHtml(state)}">
      <details class="section-details" data-section="${escapeHtml(state)}"${open ? " open" : ""}>
        <summary class="section-summary">
          <h2>${label}</h2>
          <span class="section-count">${items.length}</span>
          <div class="section-summary-tags">${summaryTags}</div>
        </summary>
        <div class="cards">${cards}</div>
        ${items.length ? "" : `<div class="empty">No pieces here.</div>`}
      </details>
    </section>`;
}

const heading = (text) =>
  `<div class="group-heading"><span class="gh-text">${text}</span><span class="gh-rule"></span></div>`;

function renderDashboard(query) {
  const sections = SECTIONS.map((section) => ({ section, items: listFolders(section.state) }));
  const content = [
    renderFlash(query),
    renderStatsBar(),
    heading("🗂 Content — review &amp; post"),
    renderCommandBar(sections.flatMap(({ items }) => items)),
    ...sections.map(({ section, items }) => renderSection(section, items)),
    heading("⚙ Content generation — what &amp; when to make"),
    renderGeneratePanel(),
    renderInProductionPanel(),
    renderGenerationSchedulePanel(),
    heading("📤 Posting — what &amp; when to post"),
    renderAutoPanel(),
    renderAutoApprovePanel(),
  ].join("");
  return renderPage(content, { nav: "dashboard" });
}

module.exports = { renderDashboard };
