// The caption editor on a card. Captions are loaded when they are needed, and everything typed is
// kept as a draft until it is saved.

import { $, $$, onClick, postJson, request, toast } from "./dom.js";
import { setBusy } from "./refresh.js";
import { clearDraft, draftFor, saveDraft } from "./store.js";

export const CAPTION_LIMITS = {
  instagram: 2200,
  facebook: 63206,
  linkedin: 3000,
  youtube_title: 100,
  youtube_description: 5000,
};

const loading = new Map();

// Loads the captions of a piece once per page. A failed request can be tried again.
export function fetchCaptions(folder) {
  if (!loading.has(folder)) {
    const captions = request(`/api/piece/${encodeURIComponent(folder)}/captions`).then(
      (body) => body.captions || {},
    );
    captions.catch(() => loading.delete(folder));
    loading.set(folder, captions);
  }
  return loading.get(folder);
}

const fieldsOf = (editor) => $$("textarea", editor);

function showLength(field) {
  const limit = CAPTION_LIMITS[field.name];
  const counter = $(".cap-count", field.closest(".cap-field"));
  counter.textContent = `${field.value.length} / ${limit}`;
  counter.classList.toggle("over", field.value.length > limit);
}

function showDraftNote(editor, text) {
  const note = $(".cap-draft-msg", editor);
  note.textContent = text;
  note.classList.toggle("show", Boolean(text));
}

const isChanged = (editor) =>
  fieldsOf(editor).some((field) => field.value !== (field.dataset.saved ?? ""));

const showUnsaved = (editor) =>
  showDraftNote(editor, isChanged(editor) ? "● unsaved draft (kept through refresh)" : "");

async function fillEditor(editor, folder) {
  if (editor.dataset.loaded) return;
  try {
    const saved = await fetchCaptions(folder);
    const draft = draftFor(folder) || {};
    for (const field of fieldsOf(editor)) {
      field.dataset.saved = saved[field.name] || "";
      field.value = draft[field.name] ?? field.dataset.saved;
      field.placeholder = "";
      showLength(field);
    }
    editor.dataset.loaded = "1";
    showUnsaved(editor);
  } catch {
    showDraftNote(editor, "could not load captions");
  }
}

export function openEditor(card, open = true) {
  const editor = $(".cap-editor", card);
  if (!editor) return;
  editor.classList.toggle("open", open);
  $(".cap-edit-toggle", card).textContent = open ? "✕ Close editor" : "✏ Edit captions";
  if (open) fillEditor(editor, card.dataset.folder);
}

async function save(button) {
  const editor = button.closest(".cap-editor");
  const { folder } = button.closest(".card").dataset;
  const captions = Object.fromEntries(fieldsOf(editor).map((field) => [field.name, field.value]));
  button.disabled = true;
  setBusy(true);
  try {
    await postJson("/edit-captions", { folderName: folder, ...captions });
    loading.delete(folder);
    clearDraft(folder);
    for (const field of fieldsOf(editor)) field.dataset.saved = captions[field.name];
    showUnsaved(editor);
    toast("Captions saved", "ok");
  } catch (error) {
    toast(`Save failed: ${error.message}`, "err", 6000);
  } finally {
    button.disabled = false;
    setBusy(false);
  }
}

export function initCaptions() {
  onClick(".cap-edit-toggle", (button) => {
    const card = button.closest(".card");
    openEditor(card, !$(".cap-editor", card).classList.contains("open"));
  });
  onClick(".btn-save-cap", save);
  document.addEventListener("input", ({ target }) => {
    const editor = target.closest(".cap-editor");
    if (!editor?.dataset.loaded) return;
    const { folder } = editor.closest(".card").dataset;
    showLength(target);
    if (isChanged(editor)) {
      saveDraft(folder, Object.fromEntries(fieldsOf(editor).map((f) => [f.name, f.value])));
    } else {
      clearDraft(folder);
    }
    showUnsaved(editor);
  });
}
