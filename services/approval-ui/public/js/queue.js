// Selecting and removing jobs on the Queue page.

import { $, $$, onClick, submitValues } from "./dom.js";
import { holdRefresh } from "./refresh.js";

const selectedJobs = () => $$(".q-cb[data-job-id]:checked");

function showSelection() {
  const { length } = selectedJobs();
  $("#qBulkCount").textContent = length;
  $("#qBulkBar").classList.toggle("show", length > 0);
}

function check(checkboxes, checked) {
  for (const checkbox of checkboxes) checkbox.checked = checked;
  showSelection();
}

export function initQueue() {
  if (!$("#qBulkBar")) return;
  holdRefresh(() => selectedJobs().length > 0 && "selection held");
  document.addEventListener("change", ({ target }) => {
    if (target.matches("[data-select-all]")) {
      check($$(".q-cb", target.closest("table")), target.checked);
    } else if (target.matches(".q-cb")) {
      showSelection();
    }
  });
  onClick('[data-action="clear-jobs"]', () => check($$(".q-cb"), false));
  onClick('[data-action="remove-jobs"]', () => {
    const jobs = selectedJobs();
    if (!confirm(`Remove ${jobs.length} job(s) from the queue?`)) return;
    submitValues(
      $("#qBulkForm"),
      "jobIds[]",
      jobs.map((job) => job.dataset.jobId),
    );
  });
}
