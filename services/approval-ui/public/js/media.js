// The picture or video on a card. It is loaded when the card comes near the screen, and a video
// can be played right there.

import { $, $$, onClick } from "./dom.js";
import { showRefreshState } from "./refresh.js";

const observer = new IntersectionObserver(
  (entries) => {
    for (const { isIntersecting, target } of entries) {
      if (!isIntersecting) continue;
      loadMedia(target);
      observer.unobserve(target);
    }
  },
  { rootMargin: "500px 0px" },
);

export function observeMedia() {
  for (const media of $$(".card:not(.page-hidden) .card-media")) {
    if (!media.dataset.loaded) observer.observe(media);
  }
}

export const mediaUrl = (folder, file) => `/preview/${encodeURIComponent(folder)}/${file}`;

function loadMedia(media) {
  const { kind, folder, loaded } = media.dataset;
  if (loaded || kind === "none") return;
  media.dataset.loaded = "1";
  let element;
  if (kind === "video") {
    element = document.createElement("video");
    // Jumping to 0.1 s makes the browser show a frame instead of a black box.
    Object.assign(element, { muted: true, playsInline: true, preload: "metadata", tabIndex: -1 });
    element.src = mediaUrl(folder, "video#t=0.1");
    if (media.dataset.thumbnail === "1") element.poster = mediaUrl(folder, "thumb");
  } else {
    element = document.createElement("img");
    element.alt = "";
    element.src = mediaUrl(folder, "image/0");
  }
  element.addEventListener("error", () => element.remove()); // the placeholder shows again
  $(".media-holder", media).append(element);
}

function showPlaying(media, playing) {
  media.classList.toggle("is-playing", playing);
  const button = $(".media-play", media);
  $(".mp-icon", button).textContent = playing ? "⏸" : "▶";
  button.ariaLabel = `${playing ? "Pause" : "Play"}: ${media.closest(".card").dataset.title}`;
  document.body.classList.toggle("poster-playing", Boolean($(".card-media.is-playing")));
  showRefreshState();
}

export function stopVideos() {
  for (const video of $$(".card-media.is-playing video")) {
    video.pause();
    video.muted = true;
    video.controls = false;
  }
}

async function togglePlay(media, openPreview) {
  // In the list layout the picture is too small to watch anything.
  if (document.body.dataset.density === "list") return openPreview(media, { play: true });
  loadMedia(media);
  const video = $("video", media);
  if (!video) return openPreview(media);
  if (!video.paused) return video.pause();
  stopVideos();
  video.muted = false;
  video.controls = true;
  try {
    await video.play();
  } catch {
    openPreview(media); // the browser refused to play it here
  }
}

export function initMedia(openPreview) {
  onClick(".media-play", (button) => togglePlay(button.closest(".card-media"), openPreview));
  onClick("#pauseAll", stopVideos);
  // These events do not bubble, so they are caught on the way down.
  for (const name of ["play", "pause", "ended"]) {
    document.addEventListener(
      name,
      ({ target }) => {
        const media = target.closest?.(".card-media");
        if (media) showPlaying(media, name === "play");
      },
      true,
    );
  }
}
