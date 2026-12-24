const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { LIMITS, preflightImages } = require("./image-preflight");

function makeImage(t, bytes = 64) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contentstudio-preflight-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "photo.jpg");
  fs.writeFileSync(file, Buffer.alloc(bytes, 1));
  return file;
}

// Stands in for sharp and reports the given size for every image.
const sized = (width, height) => ({
  loadSharp: () => () => ({ metadata: async () => ({ width, height }) }),
});

test("images inside the limits pass", async (t) => {
  const image = makeImage(t);
  for (const [width, height] of [
    [1080, 1080],
    [1080, 1350],
    [1080, 566],
  ]) {
    assert.equal(await preflightImages([image], sized(width, height)), null);
  }
});

test("the first bad image is named together with its problem", async (t) => {
  const image = makeImage(t);
  const check = (width, height) => preflightImages([image], sized(width, height));
  assert.match(await check(2000, 500), /^photo\.jpg: aspect ratio 4\.00/);
  assert.match(await check(500, 1000), /^photo\.jpg: aspect ratio 0\.50/);
  assert.match(await check(300, 300), /^photo\.jpg: 300x300 below minimum 320px/);
  assert.match(await check(0, 0), /^photo\.jpg: unreadable/);
});

test("a file that is too large is refused", async (t) => {
  const image = makeImage(t, 4096);
  const limits = { ...LIMITS, maxBytes: 1024 };
  assert.match(
    await preflightImages([image], { ...sized(1080, 1080), limits }),
    /^photo\.jpg: file size/,
  );
});

test("files that are missing or not images are refused", async (t) => {
  assert.match(await preflightImages(["/missing/photo.jpg"]), /^photo\.jpg: unreadable/);
  assert.match(await preflightImages([makeImage(t)]), /^photo\.jpg: unreadable/);
});

test("without sharp images are let through, and without images sharp is not loaded", async (t) => {
  const loadSharp = () => {
    throw new Error("no binary for this machine");
  };
  t.mock.method(console, "warn", () => {});
  assert.equal(await preflightImages([makeImage(t)], { loadSharp }), null);
  assert.equal(console.warn.mock.callCount(), 1);
  assert.equal(await preflightImages([], { loadSharp }), null);
  assert.equal(console.warn.mock.callCount(), 1);
});
