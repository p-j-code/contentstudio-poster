// "In Production": what the content factory is working on, updated every few seconds.

import { $, escapeHtml, onClick, postJson, request } from "./dom.js";

const REFRESH_MS = 4000;
const PAGE_SIZE = 10;

const STEPS = {
  brief: "brief",
  derive: "script",
  assets: "media",
  audio: "voice",
  thumbnail: "thumb",
  captions: "caption",
  qa: "QA",
  render: "render",
  post: "ship",
};
const STEP_NAMES = Object.keys(STEPS);
const FORMATS = {
  REEL: "🎬 Reel",
  CAROUSEL: "🖼️ Carousel",
  STORY: "📖 Story",
};
const FINISHED = ["posted", "rendered"];
const NOT_ACTIVE = ["posted", "error", "cancelled"];

let pieces = [];
let page = 1;

export function timeAgo(date, now = Date.now()) {
  const seconds = Math.max(0, (now - new Date(date)) / 1000);
  if (Number.isNaN(seconds)) return "";
  if (seconds < 60) return `${Math.floor(seconds)}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}

function statusOf({ status, current_step: step }) {
  if (status === "error") return ["failed", "✗ error"];
  if (status === "qa_fail") return ["warning", "QA failed"];
  if (FINISHED.includes(status)) return ["ready", "✓ ready"];
  return ["running", `${STEPS[step] || step}…`];
}

function renderSteps(piece) {
  const current = FINISHED.includes(piece.status)
    ? STEP_NAMES.length
    : STEP_NAMES.indexOf(piece.current_step);
  return STEP_NAMES.map((name, i) => {
    const running = piece.status === "error" ? "failed" : "running";
    const state = i < current ? "ready" : i === current ? running : "";
    return `<span class="step ${state}" title="${name}"></span>`;
  }).join("");
}

export function renderPiece(piece) {
  const [state, label] = statusOf(piece);
  const failed = piece.status === "error";
  return `
    <div class="factory-piece">
      <div class="factory-row">
        <span class="fmt-tag f-${escapeHtml(piece.format)}">${escapeHtml(FORMATS[piece.format] || piece.format)}</span>
        ${piece.brandId ? `<span class="badge brand">${escapeHtml(piece.brandId)}</span>` : ""}
        <span class="factory-topic">${escapeHtml(piece.topic)}</span>
        <span class="factory-age">${timeAgo(piece.updated_at)}</span>
        <span class="factory-state ${state}">${escapeHtml(label)}</span>
      </div>
      <div class="factory-steps">${renderSteps(piece)}</div>
      ${
        failed
          ? `<div class="factory-row">
        <span class="factory-error">${escapeHtml(String(piece.error || "").slice(0, 180))}</span>
        <button type="button" class="expand-btn" data-retry-piece="${escapeHtml(piece.id)}">↻ Retry</button>
      </div>`
          : ""
      }
    </div>`;
}

function renderPager(total) {
  if (total <= PAGE_SIZE) return "";
  const first = (page - 1) * PAGE_SIZE + 1;
  const last = Math.min(page * PAGE_SIZE, total);
  return (
    `<button type="button" class="pager-btn" data-factory-page="${page - 1}"${first === 1 ? " disabled" : ""}>‹ Prev</button>` +
    `<span class="pager-info">${first}–${last} of ${total}</span>` +
    `<button type="button" class="pager-btn" data-factory-page="${page + 1}"${last === total ? " disabled" : ""}>Next ›</button>`
  );
}

function draw() {
  const brand = $("#factory-prod-brand-filter").value;
  const shown = brand ? pieces.filter((piece) => piece.brandId === brand) : pieces;
  const active = shown.filter((piece) => !NOT_ACTIVE.includes(piece.status)).length;
  page = Math.min(Math.max(page, 1), Math.ceil(shown.length / PAGE_SIZE) || 1);

  $("#factory-prod-count").textContent = `${active} in progress · ${shown.length} recent`;
  $("#factory-prod-list").innerHTML =
    shown
      .slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
      .map(renderPiece)
      .join("") ||
    '<div class="state-msg muted">No pieces yet. Click ⚡ Generate above to start one.</div>';
  $("#factory-prod-pager").innerHTML = renderPager(shown.length);
}

function note(text, isError = false) {
  const element = $("#factory-prod-notice");
  element.textContent = text;
  element.classList.toggle("err", isError);
}

async function load() {
  try {
    ({ pieces = [] } = await request("/factory/pieces"));
    draw();
  } catch (error) {
    pieces = [];
    draw();
    $("#factory-prod-list").innerHTML =
      `<div class="state-msg err">⚠ ${escapeHtml(error.message)}</div>`;
  }
}

async function retry(button) {
  button.disabled = true;
  note("Retrying…");
  try {
    await postJson(`/factory/pieces/${encodeURIComponent(button.dataset.retryPiece)}/retry`);
    note("The piece was queued again.");
    await load();
  } catch (error) {
    button.disabled = false;
    note(`Retry failed: ${error.message}`, true);
  }
}

export function initProduction() {
  if (!$("#factory-prod-list")) return;
  onClick("[data-retry-piece]", retry);
  onClick("[data-factory-page]", (button) => {
    page = Number(button.dataset.factoryPage);
    draw();
  });
  $("#factory-prod-brand-filter").addEventListener("change", () => {
    page = 1;
    draw();
  });
  const repeat = async () => {
    if (!document.hidden) await load();
    setTimeout(repeat, REFRESH_MS);
  };
  repeat();
}
