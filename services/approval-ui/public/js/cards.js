// The list of pieces: searching, filtering, sorting, paging, and which cards are open.

import { $, $$, onClick } from "./dom.js";
import { openEditor } from "./captions.js";
import { observeMedia } from "./media.js";
import { restoreScroll } from "./refresh.js";
import { draftFor, forgetOldPieces, saveView, view } from "./store.js";

const SEARCH_DELAY_MS = 160;
const HIGHLIGHT_MS = 2600;

// ── Which cards are shown ─────────────────────────────────────────────────────

function matches({ dataset }) {
  if (view.format !== "all" && dataset.format !== view.format) return false;
  if (view.brand !== "all" && dataset.brand !== view.brand) return false;
  return view.query.split(/\s+/).every((word) => dataset.search.includes(word));
}

const ORDER = {
  new: (a, b) => b.dataset.created - a.dataset.created,
  old: (a, b) => a.dataset.created - b.dataset.created,
  title: (a, b) => a.dataset.title.localeCompare(b.dataset.title),
};

const matchingCards = (section) => $$(".card", section).filter(matches).sort(ORDER[view.sort]);
const pageSize = () => view.pageSize || Infinity;

// 1 … 4 [5] 6 … 12
export function pageNumbers(page, pages) {
  const shown = new Set([1, pages, page - 1, page, page + 1]);
  const numbers = [];
  for (let n = 1; n <= pages; n++) {
    if (pages <= 7 || shown.has(n)) numbers.push(n);
    else if (numbers.at(-1) !== null) numbers.push(null);
  }
  return numbers;
}

function drawPager(section, page, total) {
  const pages = Math.ceil(total / pageSize());
  $(".card-pager", section)?.remove();
  if (pages <= 1) return;

  const button = (n, label, name = "") => {
    const current = n === page && label === n ? ' aria-current="page"' : "";
    const disabled = n < 1 || n > pages ? " disabled" : "";
    const style = current ? "pager-btn current" : "pager-btn";
    return `<button type="button" class="${style}" data-page="${n}"${current}${disabled}${name && ` aria-label="${name}"`}>${label}</button>`;
  };
  const first = (page - 1) * pageSize() + 1;
  const last = Math.min(page * pageSize(), total);
  const pager = document.createElement("nav");
  pager.className = "card-pager";
  pager.ariaLabel = "Pages";
  pager.innerHTML = [
    button(page - 1, "‹", "Previous page"),
    ...pageNumbers(page, pages).map((n) => (n ? button(n, n) : '<span class="pager-gap">…</span>')),
    button(page + 1, "›", "Next page"),
    `<span class="pager-info">${first}–${last} of ${total}</span>`,
  ].join("");
  $(".cards", section).after(pager);
}

function showSection(section) {
  const cards = $$(".card", section);
  const found = matchingCards(section);
  const key = section.dataset.section;
  const pages = Math.max(1, Math.ceil(found.length / pageSize()));
  const page = Math.min(Math.max(view.pages[key] || 1, 1), pages);
  view.pages[key] = page;

  const visible = new Set(found.slice((page - 1) * pageSize(), page * pageSize()));
  for (const card of cards) card.classList.toggle("page-hidden", !visible.has(card));
  // Moving a card reloads its video, so the order is only changed when it has to be.
  const current = cards.filter((card) => found.includes(card));
  if (current.some((card, i) => card !== found[i])) $(".cards", section).append(...found);

  drawPager(section, page, found.length);
  $(".section-count", section).textContent =
    found.length === cards.length ? cards.length : `${found.length} / ${cards.length}`;
  return { total: cards.length, found: found.length };
}

export function showCards({ fromFirstPage = false } = {}) {
  if (fromFirstPage) view.pages = {};
  const filtering = Boolean(view.query) || view.format !== "all" || view.brand !== "all";
  let total = 0;
  let found = 0;
  for (const section of $$(".section")) {
    const result = showSection(section);
    total += result.total;
    found += result.found;
    section.hidden = filtering && result.found === 0;
  }
  $("#resultNote").textContent = filtering ? `${found} of ${total} match` : `${total} pieces`;
  $("#noResults").hidden = !filtering || found > 0;
  saveView();
  observeMedia();
}

// ── Search, filters and layout ────────────────────────────────────────────────

function initCommandBar() {
  const search = $("#cmdSearch");
  let timer;
  const setQuery = (value) => {
    search.value = value;
    view.query = value.trim().toLowerCase();
    $("#cmdSearchWrap").classList.toggle("has-value", Boolean(value));
    showCards({ fromFirstPage: true });
  };
  search.value = view.query;
  $("#cmdSearchWrap").classList.toggle("has-value", Boolean(view.query));
  search.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => setQuery(search.value), SEARCH_DELAY_MS);
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape") setQuery("");
  });
  $("#cmdSearchClear").addEventListener("click", () => {
    setQuery("");
    search.focus();
  });

  const showFormat = () => {
    for (const chip of $$(".chip[data-format]")) {
      const active = chip.dataset.format === view.format;
      chip.classList.toggle("active", active);
      chip.ariaPressed = String(active);
    }
  };
  onClick(".chip[data-format]", (chip) => {
    view.format = chip.dataset.format;
    showFormat();
    showCards({ fromFirstPage: true });
  });
  if (!$(`.chip[data-format="${CSS.escape(view.format)}"]`)) view.format = "all";
  showFormat();

  const connect = (selector, setting, fallback, parse = String) => {
    const select = $(selector);
    select.value = view[setting];
    if (select.selectedIndex < 0) select.value = view[setting] = fallback;
    select.addEventListener("change", () => {
      view[setting] = parse(select.value);
      showCards({ fromFirstPage: true });
    });
  };
  connect("#cmdBrand", "brand", "all");
  connect("#cmdSort", "sort", "new");
  connect("#cmdPageSize", "pageSize", 12, Number);

  const showDensity = () => {
    document.body.dataset.density = view.density;
    for (const button of $$("#cmdDensity button")) {
      button.classList.toggle("active", button.dataset.density === view.density);
    }
  };
  onClick("#cmdDensity button", (button) => {
    view.density = button.dataset.density;
    showDensity();
    saveView();
  });
  showDensity();
}

// ── Open and closed ───────────────────────────────────────────────────────────

function setCardOpen(card, open) {
  card.classList.toggle("card-open", open);
  $(".card-head", card).ariaExpanded = String(open);
  if (open) view.cards[card.dataset.folder] = true;
  else delete view.cards[card.dataset.folder];
  saveView();
}

function initOpenState() {
  for (const card of $$(".card")) {
    const hasDraft = Boolean(draftFor(card.dataset.folder));
    if (hasDraft || view.cards[card.dataset.folder]) setCardOpen(card, true);
    if (hasDraft) openEditor(card); // so that unsaved text is not forgotten
  }
  const remembered = [
    [".section-details", "section", view.sections],
    [".panel-toggle", "panel", view.panels],
  ];
  for (const [selector, name, saved] of remembered) {
    for (const details of $$(selector)) {
      const key = details.dataset[name];
      if (key in saved) details.open = saved[key];
      details.addEventListener("toggle", () => {
        saved[key] = details.open;
        saveView();
      });
    }
  }
  onClick(".card-head", (head) => {
    const card = head.closest(".card");
    setCardOpen(card, !card.classList.contains("card-open"));
  });
  onClick('[data-action="collapse-cards"]', () => {
    for (const card of $$(".card")) setCardOpen(card, false);
  });
}

// After an action, ?focus=<folder> names the piece it was about.
function showFocusedCard() {
  const folder = new URLSearchParams(location.search).get("focus");
  const card = folder && $(`.card[data-folder="${CSS.escape(folder)}"]`);
  // The result was shown once. Without its parameters, a reload does not show it again.
  if (location.search) history.replaceState(null, "", location.pathname);
  if (!card) return restoreScroll();

  const section = card.closest(".section");
  $(".section-details", section).open = true;
  const position = matchingCards(section).indexOf(card);
  if (position < 0) return restoreScroll();
  view.pages[section.dataset.section] = Math.floor(position / pageSize()) + 1;
  showCards();
  card.classList.add("focus-hit");
  card.scrollIntoView({ block: "center" });
  setTimeout(() => card.classList.remove("focus-hit"), HIGHLIGHT_MS);
}

export function initCards() {
  if (!$("#cmdSearch")) return; // the Queue page has no cards
  forgetOldPieces($$(".card").map((card) => card.dataset.folder));
  initCommandBar();
  initOpenState();
  onClick(".card-pager [data-page]", (button) => {
    const section = button.closest(".section");
    view.pages[section.dataset.section] = Number(button.dataset.page);
    showCards();
    if (section.getBoundingClientRect().top < 0) section.scrollIntoView();
  });
  showCards();
  showFocusedCard();
}
