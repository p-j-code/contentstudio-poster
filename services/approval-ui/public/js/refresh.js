// The page reloads itself every 30 seconds, because the pieces change in the background. It waits
// while a reload would destroy something, and shows the reason.

import { $, $$ } from "./dom.js";
import { hasDrafts, recall, remember, saveView, view } from "./store.js";

const INTERVAL_SECONDS = 30;
const SCROLL_KEY = "poster.scroll";

let busy = false;
let remaining = INTERVAL_SECONDS;

// Each check returns a short reason to wait, or something falsy.
const holds = [
  () => view.refreshPaused && "paused",
  () => busy && "working…",
  () => $$("video").some((video) => !video.paused && !video.ended) && "playing",
  () => isTyping() && "typing",
  () => hasDrafts() && "unsaved edits",
  () => isFormStarted() && "form in progress",
];

export const holdRefresh = (check) => holds.push(check);

// Set while a request is on its way, so that a reload cannot cut it off.
export function setBusy(value) {
  busy = value;
  showRefreshState();
}

export function isTyping() {
  return Boolean(document.activeElement?.closest("input, textarea, select"));
}

function isFormStarted() {
  return $$("#factory-series-create, .factory-generate-form")
    .flatMap((form) => [...form.elements])
    .some(
      (field) => /^(text|textarea|number)$/.test(field.type) && field.value !== field.defaultValue,
    );
}

function holdReason() {
  for (const check of holds) {
    const reason = check();
    if (reason) return reason;
  }
  return null;
}

export function showRefreshState() {
  const reason = holdReason();
  const control = $("#refreshCtl");
  control.classList.toggle("paused", view.refreshPaused);
  control.classList.toggle("held", Boolean(reason) && !view.refreshPaused);
  $("#refreshLabel").textContent = reason || `auto · ${remaining}s`;
  const toggle = $("#refreshToggle");
  toggle.textContent = view.refreshPaused ? "▶" : "⏸";
  toggle.ariaLabel = view.refreshPaused ? "Resume auto-refresh" : "Pause auto-refresh";
}

function tick() {
  if (holdReason() || document.hidden) remaining = INTERVAL_SECONDS;
  else remaining -= 1;
  if (remaining <= 0) location.reload();
  showRefreshState();
}

export function restoreScroll() {
  window.scrollTo(0, recall(sessionStorage, SCROLL_KEY).y || 0);
}

export function initRefresh() {
  $("#refreshNow").addEventListener("click", () => location.reload());
  $("#refreshToggle").addEventListener("click", () => {
    view.refreshPaused = !view.refreshPaused;
    remaining = INTERVAL_SECONDS;
    saveView();
    showRefreshState();
  });
  window.addEventListener("pagehide", () => {
    remember(sessionStorage, SCROLL_KEY, { y: Math.round(window.scrollY) });
  });
  // The page can come back from the browser's cache with the old state.
  window.addEventListener("pageshow", () => setBusy(false));
  setInterval(tick, 1000);
  showRefreshState();
}
