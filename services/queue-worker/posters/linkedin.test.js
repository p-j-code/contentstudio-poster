const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const {
  linkedinAuthor,
  postLinkedInVideo,
  postLinkedInText,
  postLinkedInImage,
  postLinkedInCarousel,
  postLinkedInArticle,
} = require("./linkedin");
const { checkedParts, waitForVideo } = require("./linkedin-video");
const { isPermanentError } = require("../permanent-error");
const { memCheckpoint, crashAfterCommitCheckpoint, makeImages, makeTempVideo } = require("./fakes");

const ORGANIZATION = "urn:li:organization:99";
const PERSON = "urn:li:person:abc";
const POSTED = {
  urn: "urn:li:share:123",
  url: "https://www.linkedin.com/feed/update/urn:li:share:123",
};

test.beforeEach(() => {
  process.env.LINKEDIN_PERSON_URN = ORGANIZATION;
});
test.after(() => {
  delete process.env.LINKEDIN_PERSON_URN;
});

// Answers like LinkedIn and records what was sent. Every image gets its own id.
function makeFake({ postResponse = { id: POSTED.urn }, videoStatuses = ["AVAILABLE"] } = {}) {
  const calls = [];
  const uploads = [];
  let images = 0;

  const request = async (url, body = null, method = null, headers = {}) => {
    calls.push({ url, body, method, headers });
    if (url.endsWith("/rest/images?action=initializeUpload")) {
      images += 1;
      return {
        value: {
          uploadUrl: `https://upload.example.com/image/${images}`,
          image: `urn:li:image:${images}`,
        },
      };
    }
    if (url.endsWith("/rest/videos?action=initializeUpload")) {
      const lastPart = { firstByte: 8, lastByte: 4194303 };
      return {
        value: {
          video: "urn:li:video:1",
          uploadToken: "upload-session",
          thumbnailUploadUrl: "https://upload.example.com/thumbnail",
          uploadInstructions: [{ firstByte: 0, lastByte: 7 }, lastPart].map((part, i) => ({
            ...part,
            uploadUrl: `https://upload.example.com/part/${i + 1}`,
          })),
        },
      };
    }
    if (url.endsWith("/rest/videos?action=finalizeUpload")) return {};
    if (url.endsWith("/rest/videos/urn%3Ali%3Avideo%3A1")) {
      return { status: videoStatuses.length > 1 ? videoStatuses.shift() : videoStatuses[0] };
    }
    if (url.endsWith("/rest/posts")) return postResponse;
    throw new Error(`unexpected request to ${url}`);
  };
  const upload = async (url, filePath, options = {}) => {
    uploads.push({ url, options, content: fs.readFileSync(filePath, "utf8") });
    return { etag: `etag-${uploads.length}` };
  };
  return {
    request,
    upload,
    calls,
    uploads,
    post: () => calls.find((call) => call.url.endsWith("/rest/posts"))?.body,
  };
}

const mustNotRun = async () => {
  throw new Error("the post is already live, nothing may be sent");
};

function withImages(t, count) {
  const { dir, paths } = makeImages(count);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return paths;
}

function withVideo(t) {
  const { dir, videoPath } = makeTempVideo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return videoPath;
}

// ── Text, links and images ────────────────────────────────────────────────────

test("text posts work for organisations and people", async () => {
  for (const author of [ORGANIZATION, PERSON]) {
    process.env.LINKEDIN_PERSON_URN = author;
    const fake = makeFake();
    assert.deepEqual(await postLinkedInText("Fresh bread", fake), POSTED);
    assert.equal(fake.post().author, author);
    assert.equal(fake.post().commentary, "Fresh bread");
    assert.equal(fake.post().content, undefined);
    assert.equal(fake.calls[0].headers["LinkedIn-Version"], "202604");
  }
});

test("the author must be a person or an organisation", () => {
  assert.equal(linkedinAuthor({ LINKEDIN_PERSON_URN: PERSON }), PERSON);
  for (const value of [undefined, "", "abc", "urn:li:share:1"]) {
    assert.throws(() => linkedinAuthor({ LINKEDIN_PERSON_URN: value }), isPermanentError);
  }
});

test("an article post carries the link and uploads nothing", async () => {
  const fake = makeFake();
  const link = "https://blog.example.com/bread-storage";
  await postLinkedInArticle(link, "How to store bread\nThree simple rules", fake);
  assert.deepEqual(fake.post().content.article, {
    source: link,
    title: "How to store bread",
    description: "How to store bread\nThree simple rules",
  });
  assert.equal(fake.uploads.length, 0);
});

test("an image is uploaded and attached", async (t) => {
  const [image] = withImages(t, 1);
  const fake = makeFake();
  assert.deepEqual(await postLinkedInImage(image, "Fresh bread", fake), POSTED);
  assert.deepEqual(fake.calls[0].body, { initializeUploadRequest: { owner: ORGANIZATION } });
  assert.equal(fake.uploads.length, 1);
  assert.deepEqual(fake.post().content.media, { id: "urn:li:image:1", altText: "Fresh bread" });
});

test("a carousel becomes a gallery with the images in order", async (t) => {
  const images = withImages(t, 3);
  const fake = makeFake();
  await postLinkedInCarousel(images, "Three breads", fake);
  assert.deepEqual(
    fake.uploads.map((upload) => upload.content),
    ["fake-image-1", "fake-image-2", "fake-image-3"],
  );
  assert.deepEqual(fake.post().content.multiImage.images, [
    { id: "urn:li:image:1", altText: "Three breads" },
    { id: "urn:li:image:2", altText: "Three breads" },
    { id: "urn:li:image:3", altText: "Three breads" },
  ]);
});

test("a carousel with one image is posted as a single image, one without images is refused", async (t) => {
  const fake = makeFake();
  await postLinkedInCarousel(withImages(t, 1), "One bread", fake);
  assert.equal(fake.post().content.multiImage, undefined);
  assert.equal(fake.post().content.media.id, "urn:li:image:1");
  await assert.rejects(postLinkedInCarousel([], "No bread", fake), isPermanentError);
});

test("a carousel that stopped halfway uploads only the missing image", async (t) => {
  const images = withImages(t, 3);
  const fake = makeFake();
  const checkpoint = memCheckpoint({ childIds: ["urn:li:image:a", "urn:li:image:b"] });
  await postLinkedInCarousel(images, "Three breads", { ...fake, checkpoint });
  assert.deepEqual(
    fake.uploads.map((upload) => upload.content),
    ["fake-image-3"],
  );
  assert.deepEqual(checkpoint.state.childIds, [
    "urn:li:image:a",
    "urn:li:image:b",
    "urn:li:image:1",
  ]);
});

// ── Videos ────────────────────────────────────────────────────────────────────

test("a video is uploaded in parts, finalized and posted", async (t) => {
  const fake = makeFake({ videoStatuses: ["PROCESSING", "AVAILABLE"] });
  const poll = { attempts: 3, wait: async () => {} };
  assert.deepEqual(
    await postLinkedInVideo(withVideo(t), "Baking day", null, { ...fake, poll }),
    POSTED,
  );
  assert.deepEqual(
    fake.uploads.map(({ content, options }) => ({ content, options })),
    [
      { content: "fake-vid", options: { withToken: false } },
      { content: "eo-bytes", options: { withToken: false } },
    ],
  );
  const finalize = fake.calls.find((call) => call.url.includes("finalizeUpload"));
  assert.deepEqual(finalize.body.finalizeUploadRequest, {
    video: "urn:li:video:1",
    uploadToken: "upload-session",
    uploadedPartIds: ["etag-1", "etag-2"],
  });
  assert.deepEqual(fake.post().content.media, { id: "urn:li:video:1", title: "Baking day" });
});

test("a thumbnail is uploaded with the video", async (t) => {
  const [thumbnail] = withImages(t, 1);
  const fake = makeFake();
  await postLinkedInVideo(withVideo(t), "Baking day", thumbnail, fake);
  assert.equal(fake.calls[0].body.initializeUploadRequest.uploadThumbnail, true);
  assert.deepEqual(fake.uploads.at(-1), {
    url: "https://upload.example.com/thumbnail",
    options: { withToken: false, extraHeaders: { "media-type-family": "STILLIMAGE" } },
    content: "fake-image-1",
  });
});

test("a video that was uploaded before a failure is not uploaded again", async () => {
  const fake = makeFake();
  const checkpoint = memCheckpoint({ childIds: ["urn:li:video:1"] });
  await postLinkedInVideo("/missing/video.mp4", "Baking day", null, { ...fake, checkpoint });
  assert.equal(fake.uploads.length, 0);
  assert.equal(checkpoint.state.publishedId, POSTED.urn);
});

test("video parts must cover the file without gaps", () => {
  const part = (firstByte, lastByte) => ({
    firstByte,
    lastByte,
    uploadUrl: "https://upload.example.com/part",
  });
  assert.deepEqual(checkedParts([part(0, 3), part(4, 99)], 10), [part(0, 3), part(4, 9)]);
  assert.throws(() => checkedParts([part(0, 3), part(5, 9)], 10), isPermanentError);
  assert.throws(() => checkedParts([part(0, 3)], 10), isPermanentError);
  assert.throws(() => checkedParts([], 10), isPermanentError);
});

test("only a failed video stops the post, a slow or unreadable status does not", async () => {
  const poll = (request) =>
    waitForVideo("urn:li:video:1", { request, attempts: 2, wait: async () => {} });
  await assert.rejects(
    poll(async () => ({ status: "PROCESSING_FAILED", processingFailureReason: "bad codec" })),
    (error) => /bad codec/.test(error.message) && isPermanentError(error),
  );
  assert.equal(await poll(async () => ({ status: "PROCESSING" })), "PROCESSING");
  assert.equal(await poll(async () => Promise.reject(new Error("timeout"))), "UNKNOWN");
});

// ── Posting only once ─────────────────────────────────────────────────────────

const POSTERS = {
  video: (deps, t) => postLinkedInVideo(withVideo(t), "Caption", null, deps),
  text: (deps) => postLinkedInText("Caption", deps),
  image: (deps, t) => postLinkedInImage(withImages(t, 1)[0], "Caption", deps),
  carousel: (deps, t) => postLinkedInCarousel(withImages(t, 2), "Caption", deps),
  article: (deps) => postLinkedInArticle("https://example.com/article", "Caption", deps),
};

for (const [name, post] of Object.entries(POSTERS)) {
  test(`${name}: a post that was published before a crash is not published again`, async (t) => {
    const checkpoint = crashAfterCommitCheckpoint();
    const fake = makeFake();
    await assert.rejects(post({ ...fake, checkpoint }, t), /SIMULATED_CRASH_AFTER_REMOTE_COMMIT/);
    const again = { request: mustNotRun, upload: mustNotRun, checkpoint };
    assert.deepEqual(await post(again, t), POSTED);
  });

  test(`${name}: a reply without a post id fails for good and saves nothing`, async (t) => {
    const checkpoint = memCheckpoint();
    const fake = makeFake({ postResponse: {} });
    await assert.rejects(post({ ...fake, checkpoint }, t), isPermanentError);
    assert.equal(checkpoint.state.publishedId, null);
  });
}
