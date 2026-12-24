// Series: content the factory makes on a schedule. Lists, creates, runs, pauses and deletes them.

import { $, $$, escapeHtml, onClick, postJson, request } from "./dom.js";
import { setBusy } from "./refresh.js";

const ACTIONS = {
  run: { path: "run", busy: "Generating the next piece…", done: "The next piece was queued." },
  pause: { path: "pause", body: { paused: true }, busy: "Pausing…", done: "Series paused." },
  resume: { path: "pause", body: { paused: false }, busy: "Resuming…", done: "Series resumed." },
  delete: { path: "delete", busy: "Deleting…", done: "Series deleted." },
};
const TOPIC_HINTS = {
  "pillar-auto": "A fresh topic is picked for each run, avoiding ones already used.",
  list: "Each topic is used once, then the series pauses.",
};

let series = [];

const formatTime = (date) =>
  new Date(date).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

export function renderSeries(item) {
  const details = [
    item.brandId,
    item.pillar,
    item.cadence,
    Number.isInteger(item.postHourIST) &&
      `post ${String(item.postHourIST).padStart(2, "0")}:00 IST`,
    `generate ${item.generationLeadMinutes || 0}m before`,
    (item.formatPlan || []).join("/"),
    item.nextRunAt && `next ${formatTime(item.nextRunAt)}`,
    item.paused && "paused",
  ].filter(Boolean);
  const button = (action, label) =>
    `<button type="button" class="expand-btn" data-series-action="${action}">${label}</button>`;
  return `
    <div class="factory-row factory-series" role="group" aria-label="Series ${escapeHtml(item.name)}" data-series="${escapeHtml(item.id)}">
      <b>${escapeHtml(item.name)}</b>
      <span class="factory-topic">${escapeHtml(details.join(" · "))}</span>
      ${button("run", "Run now")}
      ${item.paused ? button("resume", "Resume") : button("pause", "Pause")}
      ${button("delete", "Delete")}
    </div>`;
}

function draw() {
  const brand = $("#factory-series-brand-filter").value;
  const shown = brand ? series.filter((item) => item.brandId === brand) : series;
  $("#factory-series-list").innerHTML =
    shown.map(renderSeries).join("") ||
    '<div class="state-msg muted">No series yet. Add one below.</div>';
}

function note(text, isError = false) {
  const element = $("#factory-series-status");
  element.textContent = text;
  element.classList.toggle("err", isError);
}

async function load() {
  try {
    ({ series = [] } = await request("/factory/series"));
    draw();
  } catch (error) {
    $("#factory-series-list").innerHTML =
      `<div class="state-msg err">⚠ ${escapeHtml(error.message)}</div>`;
  }
}

async function runAction(button) {
  const name = button.dataset.seriesAction;
  const { path, body = {}, busy, done } = ACTIONS[name];
  const { series: id } = button.closest("[data-series]").dataset;
  if (name === "delete" && !confirm("Delete this series?")) return;

  // The factory makes only one piece per key, even if the request arrives twice.
  const requestId = crypto.randomUUID?.() || `series-${Date.now()}`;
  const isRun = name === "run";
  button.disabled = true;
  setBusy(true);
  note(busy);
  try {
    await postJson(
      `/factory/series/${encodeURIComponent(id)}/${path}`,
      isRun ? { requestId } : body,
      isRun ? { "Idempotency-Key": requestId } : {},
    );
    note(done);
    await load();
  } catch (error) {
    button.disabled = false;
    note(error.message, true);
  } finally {
    setBusy(false);
  }
}

// Each brand has its own pillars.
async function loadPillars() {
  const select = $("#factory-pillar-select");
  const brand = $("#factory-series-brand").value;
  try {
    const query = brand ? `?${new URLSearchParams({ brandId: brand })}` : "";
    const { pillars = [] } = await request(`/factory/pillars${query}`);
    select.replaceChildren(
      new Option("pillar…", ""),
      ...pillars.map(({ id, label }) => new Option(label, id)),
    );
  } catch {
    note("Pillars could not be loaded.", true);
  }
}

function initCreateForm() {
  const form = $("#factory-series-create");
  const source = $("#factory-topic-source");
  const topics = $("#factory-topic-list");
  const showTopicFields = () => {
    topics.hidden = source.value !== "list";
    topics.required = source.value === "list";
    $("#factory-series-hint").textContent = TOPIC_HINTS[source.value];
  };
  source.addEventListener("change", showTopicFields);
  showTopicFields();
  $("#factory-series-brand").addEventListener("change", loadPillars);
  loadPillars();
  form.addEventListener("submit", () => {
    $$("button", form).forEach((button) => (button.disabled = true));
    note("Creating series…");
  });
}

export function initSeries() {
  if (!$("#factory-series-list")) return;
  onClick("[data-series-action]", runAction);
  $("#factory-series-brand-filter").addEventListener("change", draw);
  initCreateForm();
  load();
}
