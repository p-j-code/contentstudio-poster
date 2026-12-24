// The parts of the browser code that can run without a browser.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const load = (name) =>
  import(pathToFileURL(path.join(__dirname, "..", "public", "js", `${name}.js`)).href);

const ATTACK = `"><img src=x onerror=attack()>`;

test.before(() => {
  const storage = { getItem: () => null, setItem: () => {} };
  Object.assign(globalThis, {
    localStorage: storage,
    sessionStorage: storage,
    IntersectionObserver: class {},
  });
});

test("factory data cannot add HTML to the production panel", async () => {
  const { renderPiece } = await load("production");
  const html = renderPiece({
    id: ATTACK,
    topic: ATTACK,
    format: ATTACK,
    brandId: ATTACK,
    status: "error",
    current_step: ATTACK,
    error: ATTACK,
    updated_at: ATTACK,
  });
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /data-retry-piece="&quot;&gt;&lt;img/);
});

test("factory data cannot add HTML to the series list", async () => {
  const { renderSeries } = await load("series");
  const html = renderSeries({
    id: ATTACK,
    name: ATTACK,
    pillar: ATTACK,
    cadence: ATTACK,
    brandId: ATTACK,
    formatPlan: [ATTACK],
  });
  assert.doesNotMatch(html, /<img/);
});

test("a series shows its schedule and the action that fits its state", async () => {
  const { renderSeries } = await load("series");
  const item = {
    id: "1",
    name: "Bread tips",
    pillar: "Storage",
    cadence: "weekly",
    postHourIST: 9,
    generationLeadMinutes: 60,
    formatPlan: ["REEL", "STORY"],
  };
  assert.match(renderSeries(item), /weekly · post 09:00 IST · generate 60m before · REEL\/STORY/);
  assert.match(renderSeries(item), /data-series-action="pause"/);
  assert.match(renderSeries({ ...item, paused: true }), /data-series-action="resume"/);
});

test("the progress of a piece is shown step by step", async () => {
  const { renderPiece, timeAgo } = await load("production");
  const steps = (piece) => [...renderPiece(piece).matchAll(/class="step (\w*)"/g)].map((m) => m[1]);
  assert.deepEqual(steps({ status: "running", current_step: "assets" }).slice(0, 4), [
    "ready",
    "ready",
    "running",
    "",
  ]);
  assert.ok(steps({ status: "posted" }).every((state) => state === "ready"));
  assert.equal(timeAgo("2026-01-15T10:00:00Z", Date.parse("2026-01-15T10:05:30Z")), "5m ago");
});

test("long lists get a short pager", async () => {
  const { pageNumbers } = await load("cards");
  assert.deepEqual(pageNumbers(2, 3), [1, 2, 3]);
  assert.deepEqual(pageNumbers(6, 12), [1, null, 5, 6, 7, null, 12]);
  assert.deepEqual(pageNumbers(1, 12), [1, 2, null, 12]);
});
