// Starts the browser code of both pages. Each part does nothing when its elements are missing.

import { $, $$, onClick } from "./dom.js";
import { initCaptions } from "./captions.js";
import { initCards } from "./cards.js";
import { initForms } from "./forms.js";
import { initGenerate } from "./generate.js";
import { initMedia } from "./media.js";
import { initPreview, openPreview } from "./preview.js";
import { initProduction } from "./production.js";
import { initQueue } from "./queue.js";
import { initRefresh, isTyping } from "./refresh.js";
import { initSelection } from "./selection.js";
import { initSeries } from "./series.js";

const BANNER_MS = 8000;

initRefresh();
initForms();
initCaptions();
initMedia(openPreview);
initPreview();
initSelection();
initCards();
initGenerate();
initProduction();
initSeries();
initQueue();
document.body.classList.remove("loading");

setTimeout(() => $$(".flash.ok").forEach((banner) => banner.remove()), BANNER_MS);

const toTop = $("#toTop");
const showToTop = () => toTop.classList.toggle("show", window.scrollY > 600);
window.addEventListener("scroll", showToTop, { passive: true });
onClick("#toTop", () => window.scrollTo({ top: 0, behavior: "smooth" }));

document.addEventListener("keydown", (event) => {
  if (isTyping() || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === "/") {
    event.preventDefault();
    $("#cmdSearch")?.focus();
  }
  if (event.key === "r") location.reload();
});
