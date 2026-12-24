// Panels that drive the content factory. Their data is loaded by the browser from the
// /factory/* routes, so the dashboard still renders when the factory is down.

const crypto = require("node:crypto");

function renderGeneratePanel() {
  const quickRequestId = crypto.randomUUID();
  const customRequestId = crypto.randomUUID();
  return `
  <div class="auto-panel gen-panel">
    <h3>Generate</h3>
    <form method="POST" action="/factory/generate" class="factory-generate-form" aria-describedby="factory-generate-status" style="display:flex;gap:8px;align-items:center">
      <input type="hidden" name="format" value="REEL">
      <input type="hidden" name="count" value="1">
      <input type="hidden" name="autonomy" value="SILENT">
      <input type="hidden" name="requestId" value="${quickRequestId}">
      <select name="brandId" data-factory-brands aria-label="Brand for quick generation"><option value="">Default brand</option></select>
      <button type="submit" class="btn btn-auto-save" title="Queue one reel now (topic picked from the content pillars). The content factory makes it in the background; it appears in Pending in a few minutes.">⚡ Generate REEL ×1</button>
    </form>
    <details class="panel-toggle" data-panel="genCustom" style="flex-basis:100%">
      <summary class="cmd-label" style="cursor:pointer">Custom…</summary>
      <form method="POST" action="/factory/generate" class="factory-generate-form" aria-describedby="factory-generate-status" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px">
        <input type="hidden" name="requestId" value="${customRequestId}">
        <select name="brandId" data-factory-brands aria-label="Brand for generation"><option value="">Default brand</option></select>
        <input name="topic" maxlength="300" aria-label="Generation topic" placeholder="Topic (blank = auto from pillars)" style="flex:1;min-width:220px">
        <select name="format" aria-label="Content format">
          <option value="REEL">Reel</option><option value="CAROUSEL">Carousel</option><option value="STORY">Story</option>
        </select>
        <input name="count" type="number" min="1" max="10" step="1" value="1" aria-label="Number of pieces" title="How many pieces" style="width:70px">
        <select name="autonomy" aria-label="Generation autonomy" title="SILENT = produce and deliver here · REVIEW = hold inside the content factory for approval · DRAFT = render but do not deliver">
          <option value="SILENT" selected>SILENT (auto)</option><option value="REVIEW">REVIEW in the factory</option><option value="DRAFT">DRAFT</option>
        </select>
        <button type="submit" class="btn btn-auto-save">Generate</button>
      </form>
    </details>
    <span id="factory-generate-status" role="status" aria-live="polite" style="font-size:11px;color:#94a3b8;flex-basis:100%"></span>
  </div>`;
}

// What the factory is working on right now.
function renderInProductionPanel() {
  return `
  <details class="auto-panel in-prod-panel panel-toggle" data-panel="inProd" id="inProdPanel" open>
    <summary>
      <h3 style="margin:0">In Production</h3>
      <span id="factory-prod-count" style="font-size:12px;color:#64748b"></span>
      <select id="factory-prod-brand-filter" data-factory-brands aria-label="Filter in-production pieces by brand" style="margin-left:auto"><option value="">All brands</option></select>
      <span style="font-size:11px;color:#475569">↻ live</span>
    </summary>
    <div class="in-prod-body">
      <div style="font-size:11px;color:#475569;line-height:1.6">brief → script → media → voice → thumb → caption → QA → render → ship</div>
      <div id="factory-prod-list" style="margin-top:6px;font-size:12px;color:#64748b"><div class="state-msg"><span class="spinner"></span>Loading pipeline…</div></div>
      <div id="factory-prod-pager" class="card-pager" style="padding:10px 0 0"></div>
      <div id="factory-prod-notice" class="factory-note" role="status" aria-live="polite"></div>
    </div>
  </details>`;
}

// Series: what to generate, how often, and when it should be posted.
function renderGenerationSchedulePanel() {
  const seriesRequestId = crypto.randomUUID();
  return `
  <div class="auto-panel gen-sched-panel" style="flex-direction:column;align-items:stretch">
    <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap"><h3 style="margin:0">Generation Schedule</h3>
      <span style="font-size:12px;color:#64748b">Series are produced ahead of time and keep their posting slot</span>
      <select id="factory-series-brand-filter" data-factory-brands aria-label="Filter series by brand" style="margin-left:auto"><option value="">All brands</option></select></div>
    <div id="factory-series-list" style="font-size:12px;color:#64748b;margin-top:6px"><div class="state-msg"><span class="spinner"></span>Loading series…</div></div>
    <div id="factory-series-status" class="factory-note" role="status" aria-live="polite"></div>
    <details class="panel-toggle" data-panel="seriesNew" style="margin-top:8px">
      <summary class="cmd-label" style="cursor:pointer">+ New series</summary>
      <form id="factory-series-create" method="POST" action="/factory/series" aria-describedby="factory-series-status" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px">
        <input type="hidden" name="requestId" value="${seriesRequestId}">
        <select name="brandId" id="factory-series-brand" data-factory-brands aria-label="Series brand"><option value="">Default brand</option></select>
        <input name="name" maxlength="100" aria-label="Series name" placeholder="Series name" required>
        <select name="pillar" id="factory-pillar-select" aria-label="Content pillar" required><option value="">pillar…</option></select>
        <select name="cadence" aria-label="Generation cadence"><option value="daily">daily</option><option value="weekdays">weekdays</option><option value="weekly">weekly</option></select>
        <label><input type="checkbox" name="formatPlan" value="REEL" checked> Reel</label>
        <label><input type="checkbox" name="formatPlan" value="CAROUSEL"> Carousel</label>
        <label><input type="checkbox" name="formatPlan" value="STORY"> Story</label>
        <select name="autonomy" aria-label="Series autonomy"><option value="SILENT">SILENT</option><option value="REVIEW">REVIEW</option><option value="DRAFT">DRAFT</option></select>
        <label>Post at <input name="postHourIST" type="number" min="0" max="23" placeholder="9" aria-label="Post hour IST (0-23)" style="width:58px"> :00 IST</label>
        <label>Generate <input name="generationLeadMinutes" type="number" min="0" max="1439" value="60" aria-label="Generation lead minutes" style="width:72px"> min before</label>
        <div style="flex-basis:100%;height:0"></div>
        <select name="topicSource" id="factory-topic-source" aria-label="Topic source">
          <option value="pillar-auto">topics: pick a fresh one each time</option>
          <option value="list">topics: fixed list</option>
        </select>
        <textarea name="topicList" id="factory-topic-list" rows="3" placeholder="One topic per line — e.g. How to price a sourdough loaf" aria-label="Topic list, one per line" style="flex-basis:100%" hidden></textarea>
        <div id="factory-series-hint" style="flex-basis:100%;font-size:11px;color:#64748b"></div>
        <button type="submit" class="btn btn-auto-save">Create</button>
      </form>
    </details>
  </div>`;
}

module.exports = {
  renderGeneratePanel,
  renderGenerationSchedulePanel,
  renderInProductionPanel,
};
