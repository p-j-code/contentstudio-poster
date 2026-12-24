// Runs before the page is painted. Without it, the list layout would first flash as a grid, and
// all pieces would show for a moment before the pages are applied.
(() => {
  try {
    const view = JSON.parse(localStorage.getItem("poster.view"));
    if (view.density === "list") document.body.dataset.density = "list";
  } catch {
    // Nothing is saved yet.
  }
  document.body.classList.add("loading");
  // If the other scripts cannot be loaded, the pieces must still appear.
  setTimeout(() => document.body.classList.remove("loading"), 2000);
})();
