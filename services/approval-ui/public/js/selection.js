// Selecting several pieces, to schedule or remove them together.

import { $, $$, onClick, submitValues, toast } from "./dom.js";
import { holdRefresh, showRefreshState } from "./refresh.js";
import { recall, remember } from "./store.js";

const KEY = "poster.selection";
const selected = new Set();

function select(checkbox, checked) {
  checkbox.checked = checked;
  checkbox.closest(".card").classList.toggle("bulk-selected", checked);
  if (checked) selected.add(checkbox.dataset.folder);
  else selected.delete(checkbox.dataset.folder);
}

function showSelection() {
  $("#bulkCount").textContent = selected.size;
  $("#bulkBar").classList.toggle("show", selected.size > 0);
  remember(sessionStorage, KEY, { folders: [...selected] });
  showRefreshState();
}

function clear() {
  for (const checkbox of $$(".card-checkbox")) select(checkbox, false);
  showSelection();
}

function send(form) {
  const folders = [...selected];
  clear();
  submitValues(form, "folderNames[]", folders);
}

function schedule() {
  const date = $("#bulkDate").value;
  const time = $("#bulkTime").value;
  if (!date || !time) return toast("Pick a start date and time first.", "err");
  $("#bulkFormDate").value = date;
  $("#bulkFormTime").value = time;
  if (!confirm(`Schedule ${selected.size} piece(s), one per day, starting ${date} at ${time} IST?`))
    return;
  send($("#bulkForm"));
}

function removeSelected() {
  const question = `Remove ${selected.size} piece(s) from the queue?\n\nThey move to Deleted and can be restored.`;
  if (confirm(question)) send($("#bulkRemoveForm"));
}

export function initSelection() {
  const checkboxes = $$(".card-checkbox");
  if (checkboxes.length === 0) return;
  // Pieces that have left PENDING since then have no checkbox any more and are dropped.
  const saved = new Set(recall(sessionStorage, KEY).folders);
  for (const checkbox of checkboxes) {
    if (saved.has(checkbox.dataset.folder)) select(checkbox, true);
    checkbox.addEventListener("change", () => {
      select(checkbox, checkbox.checked);
      showSelection();
    });
  }
  holdRefresh(() => selected.size > 0 && "selection held");
  onClick('[data-action="schedule-selected"]', schedule);
  onClick('[data-action="remove-selected"]', removeSelected);
  onClick('[data-action="clear-selection"]', clear);
  showSelection();
}
