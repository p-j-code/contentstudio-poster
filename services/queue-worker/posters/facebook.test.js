const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");

process.env.META_FB_PAGE_ID = "FB456";

const { postFBReel, postFBStory, postFBImage, postFBAlbum, postToFBGroup } = require("./facebook");
const { isPermanentError } = require("../permanent-error");
const {
  resp,
  drain,
  makeFake,
  makeFBVideoFake,
  fakeLoadForm,
  getToken,
  memCheckpoint,
  crashAfterCommitCheckpoint,
  makeImages,
  makeTempVideo,
} = require("./fakes");

const VIDEO_POSTERS = [
  {
    endpoint: "video_reels",
    idKey: "post_id",
    page: "reel",
    post: (video, deps) => postFBReel(video, "caption", null, deps),
  },
  {
    endpoint: "video_stories",
    idKey: "story_id",
    page: "stories",
    post: (video, deps) => postFBStory(video, deps),
  },
];

const mustNotRun = async () => {
  throw new Error("the post is already live, nothing may be sent");
};

// ── Images and albums ─────────────────────────────────────────────────────────

test("an image is posted with its caption", async () => {
  const { dir, paths } = makeImages(1);
  try {
    const { fetchImpl, calls } = makeFake();
    const result = await postFBImage(paths[0], "fb single", {
      fetchImpl,
      getToken,
      loadForm: fakeLoadForm,
    });

    const photos = calls.filter((c) => /\/photos(\?|$)/.test(c.url));
    assert.equal(photos.length, 1);
    assert.equal(photos[0].form.get("published"), "true");
    assert.equal(photos[0].form.get("message"), "fb single");

    assert.deepEqual(result, {
      post_id: "PAGE_PHOTO_1",
      url: "https://www.facebook.com/PAGE_PHOTO_1",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a scoped Facebook page is used instead of the default one", async () => {
  const { dir, paths } = makeImages(1);
  try {
    const { fetchImpl, calls } = makeFake();
    await postFBImage(paths[0], "scoped", {
      fetchImpl,
      getToken,
      fbPageId: "SCOPED_FB_987",
      loadForm: fakeLoadForm,
    });
    assert.ok(calls.some((call) => call.url.includes("/SCOPED_FB_987/photos")));
    assert.equal(
      calls.some((call) => call.url.includes("/FB456/")),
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
    await assert.rejects(
      postFBImage(paths[0], "caption", {
        fetchImpl,
        getToken,
        loadForm: fakeLoadForm,
        checkpoint,
      }),
      /SIMULATED_CRASH_AFTER_REMOTE_COMMIT/,
    );
    assert.equal(checkpoint.state.publishedId, "PAGE_PHOTO_1");
    assert.equal(calls.filter((call) => /\/photos/.test(call.url)).length, 1);

    const result = await postFBImage(paths[0], "caption", {
      fetchImpl: mustNotRun,
      getToken: mustNotRun,
      checkpoint,
    });
    assert.deepEqual(result, {
      post_id: "PAGE_PHOTO_1",
      url: "https://www.facebook.com/PAGE_PHOTO_1",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an album uploads hidden photos, then publishes one post with all of them", async () => {
  const { dir, paths } = makeImages(2);
  try {
    const { fetchImpl, calls } = makeFake();
    const result = await postFBAlbum(paths, "album caption", {
      fetchImpl,
      getToken,
      loadForm: fakeLoadForm,
    });

    const photos = calls.filter((c) => /\/photos(\?|$)/.test(c.url));
    assert.equal(photos.length, 2);
    photos.forEach((c) => {
      assert.equal(c.form.get("published"), "false", "photos stay hidden");
    });

    const feed = calls.find((c) => /\/feed(\?|$)/.test(c.url));
    assert.ok(feed, "feed post created");
    assert.equal(feed.json.message, "album caption");
    assert.deepEqual(feed.json.attached_media, [
      { media_fbid: "PHOTO_1" },
      { media_fbid: "PHOTO_2" },
    ]);

    assert.deepEqual(result, {
      post_id: "FEED_1",
      url: "https://www.facebook.com/FEED_1",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an album that stopped halfway uploads only the missing photo", async () => {
  const { dir, paths } = makeImages(2);
  try {
    const { fetchImpl, calls } = makeFake();
    const checkpoint = memCheckpoint({ childIds: ["FB_A"] });

    const result = await postFBAlbum(paths, "album caption", {
      fetchImpl,
      getToken,
      loadForm: fakeLoadForm,
      checkpoint,
    });

    const photos = calls.filter((c) => /\/photos(\?|$)/.test(c.url));
    assert.equal(photos.length, 1, "only the missing photo is uploaded");

    const feed = calls.find((c) => /\/feed(\?|$)/.test(c.url));
    assert.deepEqual(feed.json.attached_media, [{ media_fbid: "FB_A" }, { media_fbid: "PHOTO_1" }]);
    assert.equal(checkpoint.state.publishedId, "FEED_1");
    assert.equal(result.post_id, "FEED_1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an album that is already live is not sent again", async () => {
  const { dir, paths } = makeImages(2);
  try {
    const checkpoint = memCheckpoint({
      childIds: ["FB_A", "FB_B"],
      publishedId: "LIVE_FEED",
    });

    const result = await postFBAlbum(paths, "c", {
      fetchImpl: mustNotRun,
      getToken: mustNotRun,
      loadForm: fakeLoadForm,
      checkpoint,
    });

    assert.deepEqual(result, {
      post_id: "LIVE_FEED",
      url: "https://www.facebook.com/LIVE_FEED",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── Reels and stories ─────────────────────────────────────────────────────────

for (const { endpoint, idKey, page, post } of VIDEO_POSTERS) {
  test(`${endpoint}: slow processing after publishing counts as posted, not as a failure`, async () => {
    const { dir, videoPath } = makeTempVideo();
    try {
      const { fetchImpl, calls } = makeFBVideoFake({
        endpoint,
        statusSequence: [{ video_status: "processing" }],
      });
      const result = await post(videoPath, { fetchImpl, getToken, maxWaitMs: 0 });
      assert.deepEqual(result, {
        [idKey]: "VID_1",
        url: `https://www.facebook.com/${page}/VID_1`,
      });
      const phases = calls.map((call) => call.body?.upload_phase).filter(Boolean);
      assert.deepEqual(phases, ["start", "finish"], "published once");
      assert.equal(calls.filter((call) => call.url.includes("fb-video-upload")).length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`${endpoint}: a video that Facebook cannot process fails for good`, async () => {
    const { dir, videoPath } = makeTempVideo();
    try {
      const { fetchImpl } = makeFBVideoFake({
        endpoint,
        statusSequence: [{ video_status: "error" }],
      });
      await assert.rejects(post(videoPath, { fetchImpl, getToken, maxWaitMs: 30000 }), (error) => {
        assert.match(error.message, /FB video encoding error:/);
        assert.equal(isPermanentError(error), true);
        return true;
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`${endpoint}: after a crash the published video is checked, not sent again`, async () => {
    const { dir, videoPath } = makeTempVideo();
    try {
      const checkpoint = crashAfterCommitCheckpoint();
      const { fetchImpl, calls } = makeFBVideoFake({
        endpoint,
        statusSequence: [{ video_status: "ready" }],
      });
      const deps = { fetchImpl, getToken, checkpoint, maxWaitMs: 1000 };
      await assert.rejects(post(videoPath, deps), /SIMULATED_CRASH_AFTER_REMOTE_COMMIT/);

      const result = await post("/missing/video.mp4", deps);
      assert.equal(result[idKey], "VID_1");
      const phases = calls.map((call) => call.body?.upload_phase).filter(Boolean);
      assert.deepEqual(phases, ["start", "finish"]);
      assert.equal(calls.filter((call) => /fields=status/.test(call.url)).length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

// ── Groups ────────────────────────────────────────────────────────────────────

test("posting to a group is refused for good unless it is switched on", async () => {
  await assert.rejects(
    postToFBGroup("GROUP_1", "Test Group", "/missing/video.mp4", "caption", {
      fetchImpl: mustNotRun,
      getToken: mustNotRun,
    }),
    (error) => isPermanentError(error),
  );
});

test("a group post that was published before a crash is not published again", async () => {
  const { dir, videoPath } = makeTempVideo();
  const previous = process.env.FB_GROUP_POSTING_ENABLED;
  process.env.FB_GROUP_POSTING_ENABLED = "true";
  try {
    const checkpoint = crashAfterCommitCheckpoint();
    const calls = [];
    const fetchImpl = async (url, opts = {}) => {
      const method = opts.method || "GET";
      calls.push({ url, method });
      if (/\/GROUP_1\/videos$/.test(url) && url.startsWith("https://rupload")) {
        return resp({ upload_session_id: "SESSION_1", video_id: "VIDEO_1" });
      }
      if (/\/SESSION_1$/.test(url)) {
        await drain(opts.body);
        return resp({ success: true });
      }
      if (/\/GROUP_1\/videos$/.test(url)) return resp({ id: "GROUP_POST_1" });
      throw new Error(`FB Group fake: unrouted ${method} ${url}`);
    };

    await assert.rejects(
      () =>
        postToFBGroup("GROUP_1", "Test Group", videoPath, "caption", {
          fetchImpl,
          getToken,
          checkpoint,
        }),
      /SIMULATED_CRASH_AFTER_REMOTE_COMMIT/,
    );
    assert.equal(checkpoint.state.publishedId, "GROUP_POST_1");

    const result = await postToFBGroup("GROUP_1", "Test Group", "/missing/video.mp4", "caption", {
      fetchImpl: mustNotRun,
      getToken: mustNotRun,
      checkpoint,
    });
    assert.equal(result.post_id, "GROUP_POST_1");
    assert.equal(
      calls.filter((call) => /\/GROUP_1\/videos$/.test(call.url)).length,
      2,
      "one upload start and one publish",
    );
  } finally {
    if (previous === undefined) delete process.env.FB_GROUP_POSTING_ENABLED;
    else process.env.FB_GROUP_POSTING_ENABLED = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
