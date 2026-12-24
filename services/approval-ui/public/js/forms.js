// What happens before a form is sent: the confirmation window, and small form helpers.

import { $, $$, onClick } from "./dom.js";
import { setBusy } from "./refresh.js";

// The page has its own confirmation window for actions that post something. Browsers built into
// other apps can suppress confirm(), and then the button seems to do nothing.
const dialog = $("#actionConfirm");
let pending = null; // { form, submitter } while the window is open

function showDialog(open) {
  dialog.classList.toggle("open", open);
  dialog.ariaHidden = String(!open);
}

function ask(form, submitter) {
  pending = { form, submitter };
  $("#actionConfirmMessage").textContent = form.dataset.confirm;
  showDialog(true);
  $("#actionConfirmProceed").focus();
}

function cancel() {
  const { submitter } = pending;
  pending = null;
  showDialog(false);
  submitter?.focus();
}

function proceed() {
  const { form, submitter } = pending;
  form.dataset.confirmed = "1";
  showDialog(false);
  form.requestSubmit(submitter);
  delete form.dataset.confirmed;
  pending = null;
}

function beforeSubmit(event) {
  const { target: form, submitter } = event;
  // Deleting cannot be undone, so it takes more than one more click.
  if (form.classList.contains("purge-form")) {
    const answer = prompt(
      "This erases the files from disk and cannot be undone.\n\nType DELETE to confirm:",
    );
    if (answer !== "DELETE") return event.preventDefault();
  }
  // Picking a date is already deliberate. Only posting right away asks again.
  const isScheduling = submitter?.name === "scheduled";
  if (form.dataset.confirm && !form.dataset.confirmed && !isScheduling) {
    event.preventDefault();
    return ask(form, submitter);
  }
  setBusy(true);
}

// ── Choosing single platforms for a piece ─────────────────────────────────────

const CHOICES = {
  all: () => true,
  none: () => false,
  failed: (row) => Boolean($(".sp-fail", row)),
};

export function initForms() {
  document.addEventListener("submit", beforeSubmit);
  onClick("#actionConfirmCancel", cancel);
  onClick("#actionConfirmProceed", proceed);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) cancel();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && pending) cancel();
  });

  document.addEventListener("change", ({ target }) => {
    if (target.matches("[data-submit-on-change]")) target.form.requestSubmit();
  });

  onClick('[data-action="choose-platforms"]', (button) => {
    const open = $(".sp-panel", button.closest(".card")).classList.toggle("open");
    button.classList.toggle("open", open);
    button.textContent = open ? "✕ Close" : "🎯 Post Selective";
  });
  onClick("[data-choose]", (button) => {
    for (const row of $$(".sp-row", button.closest(".sp-panel"))) {
      $("input", row).checked = CHOICES[button.dataset.choose](row);
    }
  });
  onClick(".flash-x", (button) => button.closest(".flash").remove());
}
