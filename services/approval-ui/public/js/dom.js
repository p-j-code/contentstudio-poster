// Small helpers that every script uses.

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

// Everything that goes into innerHTML and comes from a file or a server passes through this.
export const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ENTITIES[c]);

// Handles clicks on every element that matches, including ones that are added later.
export function onClick(selector, handler) {
  document.addEventListener("click", (event) => {
    const element = event.target.closest(selector);
    if (element) handler(element, event);
  });
}

// fetch() that resolves to the JSON body, or rejects with a readable message.
export async function request(path, init) {
  const response = await fetch(path, init);
  const text = await response.text();
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`The server returned an unreadable response (HTTP ${response.status}).`);
  }
  if (!response.ok) throw new Error(body.error || `Request failed (HTTP ${response.status}).`);
  return body;
}

export function postJson(path, body = {}, headers = {}) {
  return request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

export function toast(message, kind = "", durationMs = 3200) {
  const element = document.createElement("div");
  element.className = `toast ${kind}`;
  element.textContent = message;
  $("#toastHost").append(element);
  setTimeout(() => element.remove(), durationMs);
}

// Fills a hidden form with one input per value and sends it.
export function submitValues(form, name, values) {
  const inputs = values.map((value) => {
    const input = document.createElement("input");
    Object.assign(input, { type: "hidden", name, value });
    return input;
  });
  $("[data-values]", form).replaceChildren(...inputs);
  form.requestSubmit();
}
