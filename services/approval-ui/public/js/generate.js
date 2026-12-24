// Asking the content factory for new pieces, and the brand pickers on the page.

import { $, $$, request } from "./dom.js";

async function fillBrandPickers() {
  const pickers = $$("[data-factory-brands]");
  let brands;
  try {
    ({ brands = [] } = await request("/factory/brands"));
  } catch {
    return; // The factory is optional. Without it the default choice stays.
  }
  for (const picker of pickers) {
    for (const { id, name } of brands) {
      picker.append(new Option(name ? `${name} (${id})` : id, id));
    }
  }
}

export function initGenerate() {
  const forms = $$(".factory-generate-form");
  if (forms.length === 0) return;
  fillBrandPickers();

  const buttons = forms.map((form) => $('[type="submit"]', form));
  for (const form of forms) {
    // The factory can take minutes to accept the request.
    form.addEventListener("submit", () => {
      const button = $('[type="submit"]', form);
      button.dataset.label = button.textContent;
      button.textContent = "Generating…";
      button.disabled = true;
      $("#factory-generate-status").textContent =
        "The content factory is preparing the requested content. Please keep this page open.";
    });
  }
  // The browser may show this page again when someone goes back.
  window.addEventListener("pageshow", () => {
    for (const button of buttons) {
      button.disabled = false;
      if (button.dataset.label) button.textContent = button.dataset.label;
    }
  });
}
