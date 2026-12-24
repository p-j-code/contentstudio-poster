// Stand-ins for the network, R2 and the checkpoint store, used by the poster tests.

const fs = require("fs");
const os = require("os");
const path = require("path");

function resp(json) {
  return {
    ok: true,
    status: 200,
    json: async () => json,
    text: async () => JSON.stringify(json),
  };
}

function failedResp(json, status = 400) {
  return {
    ok: false,
    status,
    json: async () => json,
    text: async () => JSON.stringify(json),
  };
}

// Reads an upload to the end, as a real request would.
async function drain(body) {
  if (typeof body?.on !== "function") return;
  await new Promise((resolve) => {
    body.on("end", resolve);
    body.on("error", resolve);
    body.resume();
  });
}

// Answers Graph API calls by method, address and body, and records every call.
function makeFake() {
  const calls = [];
  let childSeq = 0;
  let photoSeq = 0;

  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method || "GET";
    const body = opts.body;
    let json = null;
    if (typeof body === "string") {
      try {
        json = JSON.parse(body);
      } catch {
        json = null;
      }
    }
    const form = body && typeof body.get === "function" ? body : null;
    calls.push({ url, method, json, form });

    if (method === "GET" && /[?&]fields=status_code/.test(url))
      return resp({ status_code: "FINISHED" });
    if (method === "GET" && /[?&]fields=permalink/.test(url))
      return resp({ permalink: "https://instagram.com/p/PUB" });
    // Checked before /media, which it contains.
    if (/\/media_publish/.test(url)) return resp({ id: "IG_PUB_1" });
    if (method === "POST" && /\/media(\?|$)/.test(url) && json) {
      if (json.media_type === "IMAGE") {
        const id = json.is_carousel_item ? `CHILD_${++childSeq}` : "IMG_C_1";
        return resp({ id });
      }
      if (json.media_type === "CAROUSEL") return resp({ id: "PARENT_1" });
    }
    if (method === "POST" && /\/photos(\?|$)/.test(url) && form) {
      const id = `PHOTO_${++photoSeq}`;
      return form.get("published") === "true" ? resp({ id, post_id: `PAGE_${id}` }) : resp({ id });
    }
    if (method === "POST" && /\/feed(\?|$)/.test(url)) return resp({ id: "FEED_1" });

    throw new Error(`fake fetch: unrouted ${method} ${url}`);
  };

  return { fetchImpl, calls };
}

// The same for an Instagram reel or story, including the video upload.
function makeIGVideoFake(mediaType) {
  const calls = [];
  const uploadUrl = `https://ig-upload.test/${mediaType.toLowerCase()}`;
  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method || "GET";
    let body = null;
    if (typeof opts.body === "string") {
      body = JSON.parse(opts.body);
    }
    calls.push({ url, method, body });

    if (url === uploadUrl) {
      await drain(opts.body);
      return resp({ success: true });
    }
    if (method === "POST" && /\/IG123\/media$/.test(url)) {
      if (body.media_type !== mediaType) throw new Error(`expected ${mediaType}`);
      return resp({ id: `${mediaType}_CONTAINER`, uri: uploadUrl });
    }
    if (method === "GET" && /fields=status_code/.test(url)) {
      return resp({ status_code: "FINISHED" });
    }
    if (method === "POST" && /\/media_publish$/.test(url)) {
      return resp({ id: `${mediaType}_PUBLISHED` });
    }
    if (method === "GET" && /fields=permalink/.test(url)) {
      return resp({ permalink: "https://instagram.test/post" });
    }
    throw new Error(`IG fake: unrouted ${method} ${url}`);
  };
  return { calls, fetchImpl };
}

// And for a Facebook reel or story. `statusSequence` is what the status check returns in turn.
function makeFBVideoFake({
  endpoint,
  statusSequence,
  videoId = "VID_1",
  uploadUrl = "https://fb-video-upload.test/",
}) {
  const calls = [];
  let statusIdx = 0;
  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method || "GET";
    let parsedBody = null;
    if (opts.body && typeof opts.body === "string") {
      parsedBody = JSON.parse(opts.body);
    }
    calls.push({ url, method, body: parsedBody });

    if (url === uploadUrl) {
      await drain(opts.body);
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
    }
    if (method === "POST" && url.includes(`/${endpoint}`)) {
      if (parsedBody && parsedBody.upload_phase === "start") {
        return resp({ video_id: videoId, upload_url: uploadUrl });
      }
      if (parsedBody && parsedBody.upload_phase === "finish") {
        return resp({});
      }
    }
    if (method === "GET" && /[?&]fields=status/.test(url)) {
      const status = statusSequence[Math.min(statusIdx++, statusSequence.length - 1)];
      return resp({ status });
    }
    throw new Error(`fake: unrouted ${method} ${url}`);
  };
  return { fetchImpl, calls };
}

// An image host that records which files were uploaded and deleted.
function makeFakeR2() {
  const uploads = [];
  const deletes = [];
  return {
    uploads,
    deletes,
    uploadImage: async (p) => {
      uploads.push(p);
      return `https://r2.test/${path.basename(p)}`;
    },
    deleteImage: async (p) => {
      deletes.push(p);
    },
  };
}

class FakeForm {
  constructor() {
    this._d = new Map();
  }
  set(k, v) {
    this._d.set(k, v);
  }
  get(k) {
    return this._d.has(k) ? this._d.get(k) : null;
  }
}

const fakeLoadForm = async () => ({
  FormData: FakeForm,
  fileFromPath: async (p) => ({ __file: p }),
});

const getToken = async () => "t";
const fakeUpload = async (p) => `https://r2.test/${path.basename(p)}`;

// A checkpoint store in memory. Pass `seed` to start with the progress of an earlier run.
function memCheckpoint(seed = {}) {
  const state = {
    childIds: Array.isArray(seed.childIds) ? seed.childIds.slice() : [],
    parentId: seed.parentId || null,
    publishedId: seed.publishedId || null,
  };
  return {
    state,
    load: () => ({
      childIds: state.childIds.slice(),
      parentId: state.parentId,
      publishedId: state.publishedId,
    }),
    saveChildIds: (ids) => {
      state.childIds = ids.slice();
    },
    saveParentId: (id) => {
      state.parentId = id;
    },
    savePublishedId: (id) => {
      state.publishedId = id;
    },
  };
}

// Saves the id of the published post and then fails, as if the worker had been stopped at that
// very moment.
function crashAfterCommitCheckpoint(seed = {}) {
  const checkpoint = memCheckpoint(seed);
  let crash = true;
  const persist = checkpoint.savePublishedId;
  checkpoint.savePublishedId = (id) => {
    persist(id);
    if (crash) {
      crash = false;
      throw new Error("SIMULATED_CRASH_AFTER_REMOTE_COMMIT");
    }
  };
  return checkpoint;
}

function makeImages(n) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poster-meta-"));
  const paths = [];
  for (let i = 0; i < n; i++) {
    const p = path.join(dir, `img${i + 1}.jpg`);
    fs.writeFileSync(p, Buffer.from(`fake-image-${i + 1}`));
    paths.push(p);
  }
  return { dir, paths };
}

function makeTempVideo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poster-fbvideo-"));
  const p = path.join(dir, "video.mp4");
  fs.writeFileSync(p, Buffer.from("fake-video-bytes"));
  return { dir, videoPath: p };
}

module.exports = {
  resp,
  failedResp,
  drain,
  makeFake,
  makeIGVideoFake,
  makeFBVideoFake,
  makeFakeR2,
  fakeLoadForm,
  getToken,
  fakeUpload,
  memCheckpoint,
  crashAfterCommitCheckpoint,
  makeImages,
  makeTempVideo,
};
