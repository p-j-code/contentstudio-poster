// What the browser remembers between page loads: how the dashboard is shown, and captions that
// were typed but not saved.

const VIEW_KEY = "poster.view";
const DRAFTS_KEY = "poster.drafts";
const DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const VIEW_DEFAULTS = {
  query: "",
  format: "all",
  brand: "all",
  sort: "new",
  density: "grid",
  pageSize: 12, // 0 shows everything
  refreshPaused: false,
  pages: {}, // section → page number
  sections: {}, // section → open or closed
  panels: {}, // panel → open or closed
  cards: {}, // folder → true when open
};

export function recall(storage, key) {
  try {
    return JSON.parse(storage.getItem(key)) || {};
  } catch {
    return {};
  }
}

export function remember(storage, key, value) {
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage is full or switched off. The dashboard works without it.
  }
}

export const view = { ...VIEW_DEFAULTS, ...recall(localStorage, VIEW_KEY) };
export const saveView = () => remember(localStorage, VIEW_KEY, view);

export const draftFor = (folder) => recall(localStorage, DRAFTS_KEY)[folder] || null;
export const hasDrafts = () => Object.keys(recall(localStorage, DRAFTS_KEY)).length > 0;

export function saveDraft(folder, captions) {
  const drafts = recall(localStorage, DRAFTS_KEY);
  remember(localStorage, DRAFTS_KEY, { ...drafts, [folder]: { ...captions, at: Date.now() } });
}

export function clearDraft(folder) {
  const drafts = recall(localStorage, DRAFTS_KEY);
  delete drafts[folder];
  remember(localStorage, DRAFTS_KEY, drafts);
}

// Drops what belongs to pieces that no longer exist, and drafts older than a month.
export function forgetOldPieces(folders) {
  const existing = new Set(folders);
  const cutoff = Date.now() - DRAFT_MAX_AGE_MS;
  const drafts = Object.entries(recall(localStorage, DRAFTS_KEY)).filter(
    ([folder, draft]) => existing.has(folder) && draft.at > cutoff,
  );
  remember(localStorage, DRAFTS_KEY, Object.fromEntries(drafts));
  view.cards = Object.fromEntries(
    Object.entries(view.cards).filter(([folder]) => existing.has(folder)),
  );
  saveView();
}
