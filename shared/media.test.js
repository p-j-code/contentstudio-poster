const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  getCaptions,
  getImagePaths,
  mediaPresent,
  readIntegrationFields,
  resolveMedia,
} = require("./index");

function pieceWith(t, ...files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poster-media-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), "x");
  }
  return dir;
}

const carousel = (...images) => ({ format: "CAROUSEL", media: { images } });

test("video formats use video.mp4", (t) => {
  const dir = pieceWith(t, "video.mp4");
  const expected = { kind: "video", video: path.join(dir, "video.mp4"), images: [] };
  for (const format of ["REEL", "STORY", "YOUTUBE_LONG", undefined]) {
    assert.deepEqual(resolveMedia(dir, { format }), expected);
    assert.equal(mediaPresent(dir, { format }), true);
  }
});

test("a video format without a video is not ready", (t) => {
  const dir = pieceWith(t);
  assert.equal(resolveMedia(dir, {}).video, null);
  assert.equal(mediaPresent(dir, {}), false);
});

test("a carousel keeps the order of its images and needs all of them", (t) => {
  const dir = pieceWith(t, "b.jpg", "slides/a.jpg");
  const images = [path.join(dir, "b.jpg"), path.join(dir, "slides", "a.jpg")];
  const metadata = carousel("b.jpg", "slides/a.jpg");
  assert.deepEqual(resolveMedia(dir, metadata), { kind: "carousel", video: null, images });
  assert.equal(mediaPresent(dir, metadata), true);
  assert.equal(mediaPresent(dir, carousel("b.jpg", "missing.jpg")), false);
});

test("a single image uses the first image only", (t) => {
  const dir = pieceWith(t, "one.jpg");
  const metadata = { format: "SINGLE_IMAGE", media: { images: ["one.jpg", "two.jpg"] } };
  assert.deepEqual(resolveMedia(dir, metadata), {
    kind: "image",
    video: null,
    images: [path.join(dir, "one.jpg")],
  });
  assert.equal(mediaPresent(dir, metadata), true);
});

test("text and link posts need no files", (t) => {
  const dir = pieceWith(t);
  for (const format of ["LINKEDIN_TEXT", "LINKEDIN_ARTICLE"]) {
    assert.deepEqual(resolveMedia(dir, { format }), { kind: "none", video: null, images: [] });
    assert.equal(mediaPresent(dir, { format }), true);
  }
});

test("a missing or unusable image list means that the piece is not ready", (t) => {
  const dir = pieceWith(t);
  for (const media of [undefined, {}, { images: [] }, { images: "a.jpg" }]) {
    assert.deepEqual(getImagePaths(dir, { format: "CAROUSEL", media }), []);
    assert.equal(mediaPresent(dir, { format: "CAROUSEL", media }), false);
  }
  assert.deepEqual(getImagePaths(dir, carousel("", null, 42, "a.jpg")), [path.join(dir, "a.jpg")]);
});

test("image names cannot point outside the piece folder", (t) => {
  t.mock.method(console, "warn", () => {});
  const dir = pieceWith(t);
  assert.deepEqual(getImagePaths(dir, carousel("../../etc/passwd", "../other/a.jpg")), []);
});

test("captions come from the metadata first and from the captions folder second", (t) => {
  const dir = pieceWith(t);
  fs.mkdirSync(path.join(dir, "captions"));
  fs.writeFileSync(path.join(dir, "captions", "instagram.txt"), "from the file\n");
  fs.writeFileSync(path.join(dir, "captions", "linkedin.txt"), "for LinkedIn\n");
  const captions = getCaptions(dir, { captions: { instagram: "from the metadata" } });
  assert.equal(captions.instagram, "from the metadata");
  assert.equal(captions.linkedin, "for LinkedIn");
  assert.equal(captions.facebook, "from the metadata", "Facebook borrows the Instagram caption");
  assert.equal(captions.youtube_title, "");
});

test("the fields for the publish log are copied as they are, or null", () => {
  const nothing = {
    content_id: null,
    cta_token: null,
    format: null,
    auto_post_policy: null,
    account_key: null,
    target_platforms: null,
  };
  for (const metadata of [undefined, null, {}, { id: "p1", title: "Bread" }]) {
    assert.deepEqual(readIntegrationFields(metadata), nothing);
  }
  const fields = {
    content_id: "2026-01-15-bread-storage",
    cta_token: "bread_storage_01",
    format: "CAROUSEL",
    auto_post_policy: "review",
    account_key: "acme-recipes",
    target_platforms: ["ig", "fb"],
  };
  assert.deepEqual(readIntegrationFields({ id: "p1", ...fields }), fields);
});
