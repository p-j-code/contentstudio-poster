const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

process.env.META_IG_USER_ID = "IG123";

const { postIGReel, postIGStory, postIGImage, postIGCarousel } = require("./instagram");
const { isPermanentError } = require("../permanent-error");
const {
  resp,
  failedResp,
  drain,
  makeFake,
  makeIGVideoFake,
  makeFakeR2,
  getToken,
  fakeUpload,
  memCheckpoint,
  crashAfterCommitCheckpoint,
  makeImages,
  makeTempVideo,
} = require("./fakes");

const VIDEO_POSTERS = [
  { mediaType: "REELS", post: (video, deps) => postIGReel(video, "caption", null, deps) },
  { mediaType: "STORIES", post: (video, deps) => postIGStory(video, deps) },
];

const mustNotRun = async () => {
  throw new Error("the post is already live, nothing may be sent");
};

// ── Single images ─────────────────────────────────────────────────────────────

test("an image is hosted on R2, published and then removed from R2", async () => {
  const { dir, paths } = makeImages(1);
  try {
    const { fetchImpl, calls } = makeFake();
    const r2 = makeFakeR2();
    const result = await postIGImage(paths[0], "single caption", {
      fetchImpl,
      getToken,
      uploadImage: r2.uploadImage,
      deleteImage: r2.deleteImage,
    });

    const create = calls.find(
      (c) => c.method === "POST" && /\/media(\?|$)/.test(c.url) && c.json?.media_type === "IMAGE",
    );
    assert.ok(create, "IMAGE container created");
    assert.equal(create.json.caption, "single caption", "caption on the container");
    assert.notEqual(create.json.is_carousel_item, true);
    assert.ok(create.json.image_url, "container references a public image_url");

    assert.equal(r2.uploads.length, 1, "image uploaded to R2 for its public URL");
    assert.deepEqual(r2.deletes, [paths[0]], "image cleaned up from R2 after publish");
    assert.ok(
      calls.some((c) => /\/media_publish/.test(c.url)),
      "published",
    );

    assert.deepEqual(result, {
      media_id: "IG_PUB_1",
      url: "https://instagram.com/p/PUB",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a scoped Instagram account is used instead of the default one", async () => {
  const { dir, paths } = makeImages(1);
  try {
    const { fetchImpl, calls } = makeFake();
    const r2 = makeFakeR2();
    await postIGImage(paths[0], "scoped", {
      fetchImpl,
      getToken,
      igUserId: "SCOPED_IG_789",
      uploadImage: r2.uploadImage,
      deleteImage: r2.deleteImage,
    });
    assert.ok(calls.some((call) => call.url.includes("/SCOPED_IG_789/media")));
    assert.equal(
      calls.some((call) => call.url.includes("/IG123/")),
      false,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an image that was published before a crash is not published again", async () => {
  const { dir, paths } = makeImages(1);
  try {
    const checkpoint = crashAfterCommitCheckpoint();
    const { fetchImpl, calls } = makeFake();
    const r2 = makeFakeR2();
    await assert.rejects(
      postIGImage(paths[0], "caption", {
        fetchImpl,
        getToken,
        uploadImage: r2.uploadImage,
        deleteImage: r2.deleteImage,
        checkpoint,
      }),
      /SIMULATED_CRASH_AFTER_REMOTE_COMMIT/,
    );
    assert.equal(checkpoint.state.publishedId, "IG_PUB_1");
    assert.equal(calls.filter((call) => /\/media_publish/.test(call.url)).length, 1);

    const result = await postIGImage(paths[0], "caption", {
      fetchImpl: mustNotRun,
      getToken: mustNotRun,
      checkpoint,
    });
    assert.deepEqual(result, { media_id: "IG_PUB_1", url: null });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── Carousels ─────────────────────────────────────────────────────────────────

test("a carousel creates one container per image and one parent, then publishes", async () => {
  const { dir, paths } = makeImages(3);
  try {
    const { fetchImpl, calls } = makeFake();
    const r2 = makeFakeR2();
    const result = await postIGCarousel(paths, "carousel caption", {
      fetchImpl,
      getToken,
      uploadImage: r2.uploadImage,
      deleteImage: r2.deleteImage,
    });

    const children = calls.filter(
      (c) => c.method === "POST" && /\/media(\?|$)/.test(c.url) && c.json?.media_type === "IMAGE",
    );
    assert.equal(children.length, 3);
    children.forEach((c) => {
      assert.equal(c.json.is_carousel_item, true);
      assert.equal(c.json.caption, undefined, "children carry no caption");
      assert.ok(c.json.image_url, "child references a public image_url");
    });

    assert.equal(r2.uploads.length, 3);
    assert.equal(
      calls.filter((c) => c.url.startsWith("https://rupload")).length,
      0,
      "no resumable byte upload — IG images use image_url",
    );

    const parent = calls.find((c) => c.json?.media_type === "CAROUSEL");
    assert.ok(parent, "parent CAROUSEL container created");
    assert.deepEqual(parent.json.children, ["CHILD_1", "CHILD_2", "CHILD_3"]);
    assert.equal(parent.json.caption, "carousel caption");

    assert.ok(
      calls.some((c) => c.method === "GET" && /[?&]fields=status_code/.test(c.url)),
      "waited for parent container",
    );
    assert.ok(
      calls.some((c) => /\/media_publish/.test(c.url)),
      "published",
    );

    assert.deepEqual(r2.deletes, paths, "all cards cleaned up from R2 after publish");

    assert.deepEqual(result, {
      media_id: "IG_PUB_1",
      url: "https://instagram.com/p/PUB",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an image that Instagram refuses fails for good", async () => {
  const { dir, paths } = makeImages(3);
  try {
    let childCreates = 0;
    const fetchImpl = async (url, opts = {}) => {
      const method = opts.method || "GET";
      const json = typeof opts.body === "string" ? JSON.parse(opts.body) : null;
      if (url.startsWith("https://rupload.test/")) return resp({});
      if (method === "POST" && /\/media(\?|$)/.test(url) && json?.media_type === "IMAGE") {
        childCreates++;
        if (childCreates === 2) return { ok: false, status: 400, text: async () => "bad request" };
        return resp({ id: `CHILD_${childCreates}`, uri: "https://rupload.test/x" });
      }
      throw new Error(`unexpected ${method} ${url}`);
    };

    await assert.rejects(
      () => postIGCarousel(paths, "c", { fetchImpl, getToken, uploadImage: fakeUpload }),
      (err) => {
        assert.match(err.message, /carousel child container/i);
        assert.equal(isPermanentError(err), true, "recognized as permanent");
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a rate limit while creating a carousel can be retried", async () => {
  const { dir, paths } = makeImages(3);
  try {
    let childCreates = 0;
    const fetchImpl = async (url, opts = {}) => {
      const method = opts.method || "GET";
      const json = typeof opts.body === "string" ? JSON.parse(opts.body) : null;
      if (url.startsWith("https://rupload.test/")) return resp({});
      if (method === "POST" && /\/media(\?|$)/.test(url) && json?.media_type === "IMAGE") {
        childCreates++;
        if (childCreates === 2) return { ok: false, status: 429, text: async () => "rate limited" };
        return resp({ id: `CHILD_${childCreates}`, uri: "https://rupload.test/x" });
      }
      throw new Error(`unexpected ${method} ${url}`);
    };

    await assert.rejects(
      () => postIGCarousel(paths, "c", { fetchImpl, getToken, uploadImage: fakeUpload }),
      (err) => {
        assert.doesNotMatch(err.message, /carousel child container/i);
        assert.equal(isPermanentError(err), false);
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a network error while hosting an image can be retried", async () => {
  const { dir, paths } = makeImages(3);
  try {
    const { fetchImpl } = makeFake();
    let uploadCount = 0;
    const uploadImage = async (p) => {
      uploadCount++;
      if (uploadCount === 2) throw new Error("ECONNRESET: read ECONNRESET");
      return `https://r2.test/${path.basename(p)}`;
    };

    await assert.rejects(
      () => postIGCarousel(paths, "c", { fetchImpl, getToken, uploadImage }),
      (err) => {
        assert.doesNotMatch(err.message, /carousel child container/i);
        assert.equal(isPermanentError(err), false);
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("every id of a carousel is saved along the way", async () => {
  const { dir, paths } = makeImages(3);
  try {
    const { fetchImpl } = makeFake();
    const checkpoint = memCheckpoint();

    const result = await postIGCarousel(paths, "caption", {
      fetchImpl,
      getToken,
      checkpoint,
      uploadImage: fakeUpload,
    });

    assert.deepEqual(checkpoint.state.childIds, ["CHILD_1", "CHILD_2", "CHILD_3"]);
    assert.equal(checkpoint.state.parentId, "PARENT_1");
    assert.equal(checkpoint.state.publishedId, "IG_PUB_1");
    assert.equal(result.media_id, "IG_PUB_1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a carousel that stopped halfway creates only the missing container", async () => {
  const { dir, paths } = makeImages(3);
  try {
    const { fetchImpl, calls } = makeFake();
    const checkpoint = memCheckpoint({ childIds: ["C_A", "C_B"] });

    const result = await postIGCarousel(paths, "carousel caption", {
      fetchImpl,
      getToken,
      checkpoint,
      uploadImage: fakeUpload,
    });

    const childCreates = calls.filter(
      (c) => c.method === "POST" && /\/media(\?|$)/.test(c.url) && c.json?.media_type === "IMAGE",
    );
    assert.equal(childCreates.length, 1, "only the missing child is created");

    const parent = calls.find((c) => c.json?.media_type === "CAROUSEL");
    assert.deepEqual(parent.json.children, ["C_A", "C_B", "CHILD_1"]);

    assert.equal(
      calls.filter((c) => /\/media_publish/.test(c.url)).length,
      1,
      "published exactly once",
    );
    assert.deepEqual(checkpoint.state.childIds, ["C_A", "C_B", "CHILD_1"]);
    assert.equal(checkpoint.state.parentId, "PARENT_1");
    assert.equal(checkpoint.state.publishedId, "IG_PUB_1");
    assert.equal(result.media_id, "IG_PUB_1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a carousel that is already live is not sent again", async () => {
  const { dir, paths } = makeImages(3);
  try {
    const checkpoint = memCheckpoint({
      childIds: ["C_A", "C_B", "C_C"],
      parentId: "PARENT_1",
      publishedId: "ALREADY_LIVE",
    });

    const result = await postIGCarousel(paths, "c", {
      fetchImpl: mustNotRun,
      getToken: mustNotRun,
      checkpoint,
    });

    assert.deepEqual(result, { media_id: "ALREADY_LIVE", url: null });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── Reels and stories ─────────────────────────────────────────────────────────

test("a ProcessingFailedError during the upload can be retried", async () => {
  const { dir, videoPath } = makeTempVideo();
  try {
    for (const { mediaType, post } of VIDEO_POSTERS) {
      const uploadUrl = `https://ig-upload.test/${mediaType.toLowerCase()}`;
      const fetchImpl = async (url, opts = {}) => {
        if (url === uploadUrl) {
          await drain(opts.body);
          return failedResp({
            debug_info: {
              retriable: false,
              type: "ProcessingFailedError",
              message: "Request processing failed",
            },
          });
        }
        if ((opts.method || "GET") === "POST" && /\/IG123\/media$/.test(url)) {
          return resp({ id: `${mediaType}_CONTAINER`, uri: uploadUrl });
        }
        throw new Error(`IG processing fake: unrouted ${opts.method || "GET"} ${url}`);
      };

      let caught = null;
      try {
        await post(videoPath, { fetchImpl, getToken });
      } catch (error) {
        caught = error;
      }
      assert.ok(caught, `${mediaType} should surface the upload failure`);
      assert.equal(caught.retriable, true);
      assert.equal(isPermanentError(caught), false);
      assert.match(caught.message, /retry with a fresh container/);
      assert.doesNotMatch(caught.message, /retriable["']?\s*:\s*false/i);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a reel or story that was published before a crash is not published again", async () => {
  const { dir, videoPath } = makeTempVideo();
  try {
    for (const { mediaType, post } of VIDEO_POSTERS) {
      const expected = `${mediaType}_PUBLISHED`;
      const checkpoint = crashAfterCommitCheckpoint();
      const first = makeIGVideoFake(mediaType);
      await assert.rejects(
        post(videoPath, { fetchImpl: first.fetchImpl, getToken, checkpoint }),
        /SIMULATED_CRASH_AFTER_REMOTE_COMMIT/,
      );
      assert.equal(checkpoint.state.publishedId, expected);
      assert.equal(first.calls.filter((call) => /\/media_publish$/.test(call.url)).length, 1);

      const result = await post("/missing/video.mp4", {
        fetchImpl: mustNotRun,
        getToken: mustNotRun,
        checkpoint,
      });
      assert.equal(result.media_id, expected);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
