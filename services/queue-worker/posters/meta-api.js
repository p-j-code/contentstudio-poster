// What the Instagram and Facebook posters share: Graph API calls, video upload and polling.

const fs = require("fs");
const { getMetaToken } = require("@contentstudio/shared/tokens");
const { metaGraphBase } = require("@contentstudio/shared/platform-config");

// node-fetch is used instead of the built-in fetch because it accepts a Node stream as the body,
// so a video never has to fit in memory. It only comes as an ES module, hence the import().
const defaultFetch = (...args) => import("node-fetch").then(({ default: f }) => f(...args));

const BASE = metaGraphBase();
const POLL_INTERVAL_MS = 10000;
const POLL_TIMEOUT_MS = 180000;

// Used when a poster is called without a checkpoint store: nothing saved, nothing to save.
const NO_CHECKPOINT = {
  load: () => ({ childIds: [], parentId: null, publishedId: null }),
  saveChildIds: () => {},
  saveParentId: () => {},
  savePublishedId: () => {},
};

// Every poster takes an optional `deps` object. The worker passes the account and the checkpoint
// store in it; tests also replace the network calls.
function transport(deps) {
  return {
    fetchImpl: deps.fetchImpl || defaultFetch,
    getToken: deps.getToken || getMetaToken,
    checkpoint: deps.checkpoint || NO_CHECKPOINT,
  };
}

// The Instagram user or Facebook page to post to. When the caller passes the key at all, its value
// is used even if it is empty: a missing account must fail, not post to the default one.
function destinationId(deps, key, envName) {
  return Object.prototype.hasOwnProperty.call(deps, key) ? deps[key] : process.env[envName];
}

function toBoolean(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.toLowerCase() === "true") return true;
    if (value.toLowerCase() === "false") return false;
  }
  return null;
}

// Keeps Meta's own "can this be retried?" answer on the error, so that isPermanentError does not
// have to guess from the message.
function metaApiError(apiError = {}) {
  const errorData =
    apiError.error_data && typeof apiError.error_data === "object"
      ? { ...apiError.error_data }
      : null;
  const retriable = toBoolean(
    errorData?.retriable !== undefined ? errorData.retriable : apiError.retriable,
  );
  const error = new Error(
    `Meta API error: ${apiError.message || "Unknown Graph error"} (code ${apiError.code ?? "unknown"})`,
  );
  error.name = "MetaApiError";
  error.code = apiError.code ?? null;
  error.metaError = {
    code: apiError.code ?? null,
    errorSubcode: apiError.error_subcode ?? null,
    type: apiError.type ?? null,
    isTransient: toBoolean(apiError.is_transient),
    retriable,
    errorData,
  };
  error.retriable = retriable;
  return error;
}

// Calls the Graph API. The access token is added here, so callers must not pass it.
async function graph(
  endpoint,
  params = {},
  method = "GET",
  { fetchImpl = defaultFetch, getToken = getMetaToken } = {},
) {
  const token = await getToken();
  const url = new URL(`${BASE}/${endpoint}`);
  const options = { method };
  if (method === "GET") {
    for (const [key, value] of Object.entries({ ...params, access_token: token })) {
      url.searchParams.set(key, value);
    }
  } else {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify({ ...params, access_token: token });
  }

  const res = await fetchImpl(url.toString(), options);
  const data = await res.json();
  if (data.error) throw metaApiError(data.error);
  return data;
}

// Sends a video to a resumable upload address. The length headers are required because the
// request body is a stream. The stream is always closed: failed uploads would otherwise leave
// files open and slowly use up the worker's memory.
async function uploadVideo(uploadUrl, videoPath, { fetchImpl, token }) {
  const size = String(fs.statSync(videoPath).size);
  const stream = fs.createReadStream(videoPath);
  try {
    return await fetchImpl(uploadUrl, {
      method: "POST",
      headers: {
        Authorization: `OAuth ${token}`,
        offset: "0",
        file_size: size,
        "Content-Length": size,
        "Content-Type": "application/octet-stream",
        "X-Entity-Length": size,
        "X-Entity-Name": "video.mp4",
      },
      body: stream,
    });
  } finally {
    stream.destroy();
  }
}

// Waits until Instagram has processed a media container. Video usually takes 30 seconds to
// 3 minutes.
async function waitForContainer(containerId, maxWaitMs = POLL_TIMEOUT_MS, deps = {}) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const status = await graph(containerId, { fields: "status_code" }, "GET", deps);
    if (status.status_code === "FINISHED") return true;
    if (status.status_code === "ERROR") {
      throw new Error(`Container encoding failed: ${containerId}`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  throw new Error(`Container timed out after ${maxWaitMs / 1000}s`);
}

// Waits until Facebook has processed a video. Returns false on a timeout instead of throwing,
// because the video is already published at this point: an error would make the queue retry, and
// the retry would post it a second time.
async function waitForFBVideo(videoId, maxWaitMs = POLL_TIMEOUT_MS, deps = {}) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const data = await graph(videoId, { fields: "status" }, "GET", deps);
    const videoStatus = data.status && data.status.video_status;
    if (videoStatus === "ready") return true;
    if (videoStatus === "error") {
      // isPermanentError looks for this text.
      throw new Error(`FB video encoding error: ${videoId}`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return false;
}

module.exports = {
  BASE,
  POLL_TIMEOUT_MS,
  transport,
  destinationId,
  metaApiError,
  graph,
  uploadVideo,
  waitForContainer,
  waitForFBVideo,
};
