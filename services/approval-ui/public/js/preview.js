// The preview window: the media next to the captions as each platform would show them.

import { $, $$, escapeHtml, onClick } from "./dom.js";
import { CAPTION_LIMITS, fetchCaptions } from "./captions.js";
import { mediaUrl, stopVideos } from "./media.js";
import { holdRefresh, showRefreshState } from "./refresh.js";
import { draftFor } from "./store.js";

const TAB_KEYS = { 1: "instagram", 2: "facebook", 3: "linkedin", 4: "youtube" };

const windowElement = $("#previewModal");
const video = $("#pmVideo");
const slides = $("#pmSlides");

let current = null; // the .card-media that is shown
let captions = {};
let openedFrom = null;

const isOpen = () => windowElement.classList.contains("open");

// Only pieces on the current page can be reached with the arrows.
const visibleMedia = () => $$(".card:not(.page-hidden) .card-media");

// ── Captions ──────────────────────────────────────────────────────────────────

const withTags = (text, className) =>
  escapeHtml(text).replace(/(^|\s)([#@][^\s<]+)/g, `$1<span class="${className}">$2</span>`);

function showCaptions() {
  $("#pp-ig-cap").innerHTML = withTags(captions.instagram, "ig-hash");
  $("#pp-fb-cap").innerHTML = withTags(captions.facebook || captions.instagram, "mock-fb-hash");
  $("#pp-li-cap").innerHTML = withTags(captions.linkedin, "mock-li-hash");
  $("#pp-yt-title").textContent = captions.youtube_title || $("#pmTitle").textContent;
  $("#pp-yt-desc").innerHTML = withTags(captions.youtube_description, "mock-yt-hash");
}

function showLength(platform) {
  const fields = platform === "youtube" ? ["youtube_description", "youtube_title"] : [platform];
  const lengths = fields.map((name) => ({
    name,
    length: (captions[name] || "").length,
    limit: CAPTION_LIMITS[name],
  }));
  const tooLong = lengths.some(({ length, limit }) => length > limit);
  const note = $("#pmCapLen");
  note.textContent =
    lengths
      .map(
        ({ name, length, limit }) =>
          `${name === "youtube_title" ? "title " : ""}${length} / ${limit}`,
      )
      .join(" · ") + (tooLong ? "  ⚠ over the platform limit" : " characters");
  note.classList.toggle("over", tooLong);
}

function selectTab(platform) {
  for (const tab of $$(".pm-plat-tab")) {
    const active = tab.dataset.plat === platform;
    tab.classList.toggle("active", active);
    tab.ariaSelected = String(active);
  }
  for (const panel of $$(".pm-plat-panel")) {
    panel.classList.toggle("active", panel.id === `pp-${platform}`);
  }
  showLength(platform);
}

const selectedTab = () => $(".pm-plat-tab.active").dataset.plat;

async function loadCaptions(folder) {
  const media = current;
  captions = {};
  showCaptions();
  $("#pmCapLen").textContent = "loading captions…";
  try {
    const saved = await fetchCaptions(folder);
    if (media !== current) return; // another piece was opened in the meantime
    captions = { ...saved, ...draftFor(folder) };
    showCaptions();
    showLength(selectedTab());
  } catch {
    if (media === current) $("#pmCapLen").textContent = "captions unavailable";
  }
}

// ── Media ─────────────────────────────────────────────────────────────────────

function showSlideDots() {
  const count = $("#pmSlidesTrack").children.length;
  const active = Math.round(slides.scrollLeft / slides.clientWidth);
  $("#pmDots").innerHTML =
    count > 1
      ? Array.from(
          { length: count },
          (_, i) =>
            `<button type="button" class="pm-dot${i === active ? " active" : ""}" data-slide="${i}" aria-label="Slide ${i + 1}"></button>`,
        ).join("")
      : "";
}

function stopVideo() {
  video.pause();
  video.removeAttribute("src");
  video.load();
}

function showMedia({ folder, kind, imagecount }, format) {
  const isImage = kind === "image" || kind === "carousel";
  const count = Number(imagecount);
  stopVideo();
  video.hidden = kind !== "video";
  slides.hidden = !isImage;
  $("#pmNoMedia").hidden = kind !== "none";
  $(".pm-phone").dataset.shape = { video: "portrait916", none: "flat" }[kind] || "portrait45";
  $("#pmSlidesTrack").innerHTML = Array.from(
    { length: isImage ? count : 0 },
    (_, i) =>
      `<div class="pm-slide"><img loading="lazy" alt="Slide ${i + 1}" src="${escapeHtml(mediaUrl(folder, `image/${i}`))}"></div>`,
  ).join("");
  slides.scrollLeft = 0;
  showSlideDots();
  if (kind === "video") video.src = mediaUrl(folder, "video");
  $("#pmHint").textContent = {
    video: `${format === "STORY" ? "Story" : "Reel / Short"} · 9:16`,
    carousel: `Carousel · ${count} slides · ← → to page`,
    image: "Single image",
    none: "Text or link",
  }[kind];
}

function showYouTubeThumbnail({ folder, kind, thumbnail }) {
  const file =
    { 1: "thumb" }[thumbnail] || (kind === "video" || kind === "none" ? null : "image/0");
  $("#pp-yt-thumb").innerHTML =
    (file ? `<img alt="" src="${escapeHtml(mediaUrl(folder, file))}">` : "") +
    '<div class="yt-play">▶</div>';
}

// ── The window ────────────────────────────────────────────────────────────────

function show(media) {
  current = media;
  const card = media.closest(".card").dataset;
  const pieces = visibleMedia();
  const position = pieces.indexOf(media);

  $("#pmTitle").textContent = card.title;
  $("#pmBadges").innerHTML =
    `<span class="badge ${escapeHtml(card.badgeclass)}">${escapeHtml(card.badge)}</span>` +
    `<span class="badge progress">${escapeHtml(card.format)}</span>`;
  for (const name of $$(".mock-name")) name.textContent = card.brandname;
  for (const initial of $$(".mock-initial")) initial.textContent = card.brandname[0].toUpperCase();
  $("#pmCounter").textContent = `${position + 1} / ${pieces.length}`;
  $("#pmPrev").disabled = position <= 0;
  $("#pmNext").disabled = position >= pieces.length - 1;

  showMedia(media.dataset, card.format);
  showYouTubeThumbnail(media.dataset);
  const platforms = media.dataset.platforms.split(",");
  for (const tab of $$(".pm-plat-tab")) {
    tab.classList.toggle("off", !platforms.includes(tab.dataset.plat));
  }
  selectTab(platforms[0]);
  loadCaptions(media.dataset.folder);
}

function step(direction) {
  const pieces = visibleMedia();
  const next = pieces[pieces.indexOf(current) + direction];
  if (next) show(next);
}

// In a carousel the arrow keys turn the slides, elsewhere they go to the next piece.
function stepWithKey(direction) {
  if (slides.hidden) step(direction);
  else slides.scrollBy({ left: direction * slides.clientWidth, behavior: "smooth" });
}

export function openPreview(media, { play = false } = {}) {
  openedFrom = document.activeElement;
  stopVideos();
  windowElement.classList.add("open");
  document.body.style.overflow = "hidden";
  show(media);
  $("#pmClose").focus();
  if (play) video.play().catch(() => {}); // the controls are still there
  showRefreshState();
}

function close() {
  windowElement.classList.remove("open");
  document.body.style.overflow = "";
  stopVideo();
  showRefreshState();
  openedFrom?.focus();
}

export function initPreview() {
  holdRefresh(() => isOpen() && "previewing");
  onClick(".card-media", (media, event) => {
    if (event.target.closest(".media-play")) return;
    // A click on the player's own controls must not open the window.
    if (media.classList.contains("is-playing") && event.target.closest("video")) return;
    openPreview(media);
  });
  onClick(".pm-plat-tab", (tab) => selectTab(tab.dataset.plat));
  onClick("#pmPrev", () => step(-1));
  onClick("#pmNext", () => step(1));
  onClick("#pmClose", close);
  onClick("#pmDots [data-slide]", (dot) => {
    slides.scrollTo({ left: dot.dataset.slide * slides.clientWidth, behavior: "smooth" });
  });
  slides.addEventListener("scroll", showSlideDots, { passive: true });
  windowElement.addEventListener("click", (event) => {
    if (event.target === windowElement) close();
  });
  document.addEventListener("keydown", (event) => {
    if (!isOpen()) return;
    if (event.key === "Escape") close();
    else if (event.key === "ArrowLeft") stepWithKey(-1);
    else if (event.key === "ArrowRight") stepWithKey(1);
    else if (TAB_KEYS[event.key]) selectTab(TAB_KEYS[event.key]);
  });
}
