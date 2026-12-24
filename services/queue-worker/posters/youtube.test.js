const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const { postYouTubeShort, postYouTubeLong } = require("./youtube");
const {
  crashAfterCommitCheckpoint,
  makeImages,
  makeTempVideo,
  memCheckpoint,
  getToken,
} = require("./fakes");

const UPLOAD_URL = "https://upload.example.com/session";

test.beforeEach(() => {
  delete process.env.YOUTUBE_LONG_PLAYLIST_ID;
  delete process.env.YOUTUBE_LANGUAGE;
});

// Answers like YouTube and records every call. `override` can replace single answers.
function makeFake(override = () => null) {
  const calls = [];
  const answer = (body, status = 200, headers = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name] },
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  const fetchImpl = async (url, { method = "GET", headers = {}, body } = {}) => {
    const json = typeof body === "string" ? JSON.parse(body) : null;
    calls.push({ url, method, headers, json });
    const replaced = override({ url, method, answer });
    if (replaced) return replaced;
    if (url.includes("/videos?uploadType=resumable")) {
      return answer({}, 200, { location: UPLOAD_URL });
    }
    if (url === UPLOAD_URL) {
      const [, end, size] = headers["Content-Range"].match(/-(\d+)\/(\d+)$/);
      return Number(end) === size - 1 ? answer({ id: "VIDEO_1" }) : answer({}, 308);
    }
    if (url.includes("/playlistItems")) return answer(method === "GET" ? { items: [] } : {});
    if (url.includes("/thumbnails/set")) return answer({});
    throw new Error(`unexpected request to ${url}`);
  };
  return {
    fetchImpl,
    getToken,
    calls,
    start: () => calls.find((call) => call.url.includes("uploadType=resumable")),
    to: (part) => calls.filter((call) => call.url.includes(part)),
  };
}

const mustNotRun = async () => {
  throw new Error("the video is already live, nothing may be sent");
};

function withVideo(t, content) {
  const { dir, videoPath } = makeTempVideo();
  if (content) fs.writeFileSync(videoPath, content);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return videoPath;
}

function withThumbnail(t) {
  const { dir, paths } = makeImages(1);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return paths[0];
}

test("a Short and a long video are uploaded the same way and linked differently", async (t) => {
  const video = withVideo(t);
  const short = makeFake();
  assert.deepEqual(await postYouTubeShort(video, "Storing bread", "Tips #bread", null, short), {
    video_id: "VIDEO_1",
    url: "https://youtube.com/shorts/VIDEO_1",
  });
  const long = makeFake();
  assert.deepEqual(await postYouTubeLong(video, "Storing bread", "Tips #bread", null, long), {
    video_id: "VIDEO_1",
    url: "https://www.youtube.com/watch?v=VIDEO_1",
  });
  assert.deepEqual(short.start().json, long.start().json);
  assert.deepEqual(short.start().json, {
    snippet: {
      title: "Storing bread",
      description: "Tips #bread",
      tags: ["bread"],
      categoryId: "22",
      defaultLanguage: "en",
      defaultAudioLanguage: "en",
    },
    status: { privacyStatus: "public", selfDeclaredMadeForKids: false },
  });
});

test("a large file is sent in 2 MB chunks", async (t) => {
  const size = 5 * 1024 * 1024;
  const fake = makeFake();
  await postYouTubeShort(withVideo(t, Buffer.alloc(size)), "Baking day", "", null, fake);
  assert.deepEqual(
    fake.to(UPLOAD_URL).map((call) => call.headers["Content-Range"]),
    [`bytes 0-2097151/${size}`, `bytes 2097152-4194303/${size}`, `bytes 4194304-5242879/${size}`],
  );
});

test("an empty title is refused before anything is sent", async (t) => {
  const video = withVideo(t);
  for (const post of [postYouTubeShort, postYouTubeLong]) {
    for (const title of ["", "   ", undefined]) {
      const fake = makeFake();
      await assert.rejects(post(video, title, "Tips", null, fake), /title is empty/);
      assert.equal(fake.calls.length, 0);
    }
  }
});

test("hashtags work in any script, long texts are cut and the language can be set", async (t) => {
  process.env.YOUTUBE_LANGUAGE = "hi";
  const fake = makeFake();
  const description = `नमस्ते #ताज़ीरोटी #bread ${"x".repeat(6000)}`;
  await postYouTubeShort(withVideo(t), "t".repeat(150), description, null, fake);
  const { snippet } = fake.start().json;
  assert.deepEqual(snippet.tags, ["ताज़ीरोटी", "bread"]);
  assert.equal(snippet.title.length, 100);
  assert.equal(snippet.description.length, 5000);
  assert.equal(snippet.defaultLanguage, "hi");
});

test("a refused upload reports YouTube's reason", async (t) => {
  const fake = makeFake(({ url, answer }) =>
    url.includes("uploadType=resumable")
      ? answer({ error: { errors: [{ reason: "quotaExceeded" }] } }, 403)
      : null,
  );
  await assert.rejects(
    postYouTubeShort(withVideo(t), "Baking day", "", null, fake),
    /quotaExceeded/,
  );
});

test("only long videos are added to the playlist", async (t) => {
  const video = withVideo(t);
  const without = makeFake();
  await postYouTubeLong(video, "Baking day", "", null, without);
  assert.equal(without.to("/playlistItems").length, 0);

  process.env.YOUTUBE_LONG_PLAYLIST_ID = "PLAYLIST_1";
  const short = makeFake();
  await postYouTubeShort(video, "Baking day", "", null, short);
  assert.equal(short.to("/playlistItems").length, 0);

  const long = makeFake();
  await postYouTubeLong(video, "Baking day", "", null, long);
  assert.deepEqual(long.to("/playlistItems?part=snippet")[0].json, {
    snippet: {
      playlistId: "PLAYLIST_1",
      resourceId: { kind: "youtube#video", videoId: "VIDEO_1" },
    },
  });
});

test("a failed playlist entry or thumbnail does not fail the post", async (t) => {
  process.env.YOUTUBE_LONG_PLAYLIST_ID = "PLAYLIST_1";
  const fake = makeFake(({ url, answer }) =>
    /playlistItems|thumbnails/.test(url) ? answer({ error: "no access" }, 403) : null,
  );
  const result = await postYouTubeLong(withVideo(t), "Baking day", "", withThumbnail(t), fake);
  assert.equal(result.video_id, "VIDEO_1");
  assert.equal(fake.to("/thumbnails/set").length, 1);
});

for (const post of [postYouTubeShort, postYouTubeLong]) {
  test(`${post.name}: a video that was uploaded before a crash is not uploaded again`, async (t) => {
    const checkpoint = crashAfterCommitCheckpoint();
    await assert.rejects(
      post(withVideo(t), "Baking day", "", null, { ...makeFake(), checkpoint }),
      /SIMULATED_CRASH_AFTER_REMOTE_COMMIT/,
    );
    const result = await post("/missing/video.mp4", "Baking day", "", null, {
      fetchImpl: mustNotRun,
      getToken: mustNotRun,
      checkpoint,
    });
    assert.equal(result.video_id, "VIDEO_1");
  });
}

test("after a restart the remaining steps run once and never add a second playlist entry", async (t) => {
  process.env.YOUTUBE_LONG_PLAYLIST_ID = "PLAYLIST_1";
  const done = {};
  const checkpoint = {
    ...memCheckpoint(),
    load: () => ({ publishedId: "VIDEO_1", postActions: done }),
    savePostAction: (name) => {
      done[name] = true;
    },
  };
  const fake = makeFake(({ url, method, answer }) =>
    url.includes("/playlistItems") && method === "GET" ? answer({ items: [{ id: "1" }] }) : null,
  );
  const run = () =>
    postYouTubeLong("/missing/video.mp4", "Baking day", "", withThumbnail(t), {
      ...fake,
      checkpoint,
    });
  await run();
  await run();
  assert.deepEqual(
    fake.calls.map((call) => call.method),
    ["GET", "POST"],
    "one playlist check and one thumbnail",
  );
  assert.deepEqual(done, { playlist: true, thumbnail: true });
});
