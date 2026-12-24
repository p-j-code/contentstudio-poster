const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "contentstudio-watcher-"));
process.env.CONTENT_ROOT = root;

const sharp = require("sharp");
const {
  MAX_ID_LENGTH,
  findIdOwner,
  mediaComplete,
  metadataIdProblem,
  truncatePreview,
  validatePiece,
} = require("./validate-piece");
const { waitUntilStable } = require("./wait-until-stable");

const STATES = ["PENDING", "IN_PROGRESS", "PUBLISHED", "FAILED"];

test.beforeEach(() => {
  for (const state of STATES) {
    fs.rmSync(path.join(root, state), { recursive: true, force: true });
    fs.mkdirSync(path.join(root, state));
  }
});
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function addPiece(name, metadata = {}, { state = "PENDING", files = { "video.mp4": "x" } } = {}) {
  const folder = path.join(root, state, name);
  fs.mkdirSync(folder);
  fs.writeFileSync(
    path.join(folder, "_metadata.json"),
    JSON.stringify({ id: name, title: "Storing bread", format: "REEL", ...metadata }),
  );
  for (const [file, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(folder, file), content);
  }
  return folder;
}

const readLog = (state, name) =>
  JSON.parse(fs.readFileSync(path.join(root, state, name, "publish_log.json"), "utf8"));

// ── Checking a piece ──────────────────────────────────────────────────────────

test("a complete piece stays in PENDING and gets its publish log", async () => {
  const folder = addPiece("acme__bread", { captions: { instagram: "Keep it dry" } });
  assert.equal(await validatePiece(folder), true);
  const log = readLog("PENDING", "acme__bread");
  assert.equal(log.status, "pending_approval");
  assert.equal(log.piece_id, "acme__bread");
  assert.equal(log.captions_preview.instagram, "Keep it dry");
  assert.deepEqual(log.published, {});
});

test("checking a piece again keeps its publish log", async () => {
  const folder = addPiece("acme__bread");
  await validatePiece(folder);
  const before = readLog("PENDING", "acme__bread");
  await validatePiece(folder);
  assert.deepEqual(readLog("PENDING", "acme__bread"), before);
});

for (const [problem, metadata, files, reason] of [
  ["without its video", {}, {}, /media not found or empty for format REEL/],
  ["with an empty video", {}, { "video.mp4": "" }, /media not found or empty/],
  ["without an id", { id: "" }, undefined, /"id" must be a non-empty string/],
]) {
  test(`a piece ${problem} moves to FAILED with the reason`, async () => {
    const folder = addPiece("acme__bread", metadata, files && { files });
    assert.equal(await validatePiece(folder), false);
    assert.equal(fs.existsSync(folder), false);
    const log = readLog("FAILED", "acme__bread");
    assert.equal(log.status, "ingest_failed");
    assert.match(log.validation_error, reason);
    assert.match(log.errors[0].error, reason);
  });
}

test("a folder with unreadable metadata moves to FAILED under its own name", async () => {
  const folder = path.join(root, "PENDING", "acme__broken");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "_metadata.json"), "{");
  assert.equal(await validatePiece(folder), false);
  const log = readLog("FAILED", "acme__broken");
  assert.equal(log.title, "acme__broken");
  assert.match(log.validation_error, /unreadable _metadata\.json/);
});

test("images are checked, here a real one that is too wide", async () => {
  const image = (width) =>
    sharp({ create: { width, height: 600, channels: 3, background: "#d9a066" } })
      .jpeg()
      .toBuffer();
  const metadata = { format: "SINGLE_IMAGE", media: { images: ["photo.jpg"] } };

  const good = addPiece("acme__good", metadata, { files: { "photo.jpg": await image(600) } });
  assert.equal(await validatePiece(good), true);

  const wide = addPiece("acme__wide", metadata, { files: { "photo.jpg": await image(1800) } });
  assert.equal(await validatePiece(wide), false);
  assert.match(readLog("FAILED", "acme__wide").validation_error, /photo\.jpg: aspect ratio 3\.00/);
});

// ── Details ───────────────────────────────────────────────────────────────────

test("a metadata id is a short text without spaces around it", () => {
  assert.equal(metadataIdProblem("bread_storage_01"), null);
  assert.equal(metadataIdProblem("x".repeat(MAX_ID_LENGTH)), null);
  for (const id of [undefined, 42, {}, "", "  ", " id", "id\n", "a\u0000b"]) {
    assert.ok(metadataIdProblem(id), JSON.stringify(id));
  }
  assert.match(metadataIdProblem("x".repeat(MAX_ID_LENGTH + 1)), /at most/);
});

test("two pieces of one brand cannot share an id, and exactly one of them is refused", () => {
  const first = addPiece("acme__a", { id: "same" });
  const second = addPiece("acme__b", { id: "same" });
  addPiece("globex__a", { id: "same" });
  assert.equal(findIdOwner(first, "same"), null);
  assert.deepEqual(findIdOwner(second, "same"), { folderName: "acme__a", state: "PENDING" });

  const published = addPiece("acme__z", { id: "same" }, { state: "PUBLISHED" });
  assert.deepEqual(findIdOwner(first, "same"), { folderName: "acme__z", state: "PUBLISHED" });
  fs.rmSync(published, { recursive: true });
});

test("a piece that was refused does not keep its id", () => {
  const first = addPiece("acme__a", { id: "same" });
  const refused = addPiece("acme__b", { id: "same" }, { state: "FAILED" });
  assert.equal(findIdOwner(first, "same").state, "FAILED");
  fs.writeFileSync(
    path.join(refused, "publish_log.json"),
    JSON.stringify({ status: "ingest_failed" }),
  );
  assert.equal(findIdOwner(first, "same"), null);
});

test("only formats with media need files", () => {
  const folder = addPiece("acme__text", {}, { files: {} });
  assert.equal(mediaComplete(folder, { format: "REEL" }), false);
  assert.equal(mediaComplete(folder, { format: "LINKEDIN_TEXT" }), true);
});

test("a preview is never cut in the middle of an emoji", () => {
  const text = `${"a".repeat(99)}👩‍🍳tail`;
  assert.equal(truncatePreview(text), `${"a".repeat(99)}👩‍🍳…`);
  assert.equal(truncatePreview("short"), "short");
});

// ── Waiting for a copy to finish ──────────────────────────────────────────────

const FAST = { stabilityMs: 20, graceMs: 1500, pollMs: 5 };

test("a folder is not ready before its files have arrived", async () => {
  const folder = path.join(root, "PENDING", "acme__copying");
  fs.mkdirSync(folder);
  let result = null;
  const waiting = waitUntilStable(folder, FAST).then((value) => (result = value));

  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(result, null, "quiet for a while, but still empty");

  fs.writeFileSync(path.join(folder, "_metadata.json"), '{"id":"1","format":"REEL"}');
  fs.writeFileSync(path.join(folder, "video.mp4"), "x");
  assert.equal(await waiting, "ready");
});

test("a folder that stays incomplete or disappears is reported as such", async () => {
  const folder = path.join(root, "PENDING", "acme__empty");
  fs.mkdirSync(folder);
  assert.equal(await waitUntilStable(folder, { ...FAST, graceMs: 40 }), "incomplete");
  fs.rmdirSync(folder);
  assert.equal(await waitUntilStable(folder, FAST), "gone");
});
