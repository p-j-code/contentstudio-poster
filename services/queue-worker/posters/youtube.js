// Uploads videos to YouTube, as Shorts or as regular videos.
//
// The video id is saved as soon as the upload ends. A job that runs again then skips the upload
// and only finishes what is left: the playlist entry and the thumbnail.

const fs = require("fs");
const { safePlatformErrorMessage } = require("@contentstudio/shared/redact");

const API = "https://www.googleapis.com/youtube/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/youtube/v3";

// One chunk is held in memory at a time. YouTube accepts multiples of 256 KB.
const CHUNK_SIZE = 2 * 1024 * 1024;

const MAX_TITLE = 100;
const MAX_DESCRIPTION = 5000;
const MAX_TAGS = 30;
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;

const NO_CHECKPOINT = {
  load: () => ({ publishedId: null, postActions: {} }),
  savePublishedId: () => {},
  savePostAction: () => {},
};

let cachedToken = null;
let tokenExpiresAt = 0;

async function getAccessToken() {
  if (cachedToken && Date.now() < tokenExpiresAt - 60000) return cachedToken;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: process.env.YOUTUBE_CLIENT_ID || "",
      client_secret: process.env.YOUTUBE_CLIENT_SECRET || "",
      refresh_token: process.env.YOUTUBE_REFRESH_TOKEN || "",
      grant_type: "refresh_token",
    }),
  });
  const data = await res.json();
  if (!data.access_token) {
    throw new Error(`YouTube token refresh failed: ${JSON.stringify(data)}`);
  }
  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + data.expires_in * 1000;
  return cachedToken;
}

// Tests replace `fetchImpl` and `getToken`, so nothing is sent.
function transport(deps) {
  return {
    fetchImpl: deps.fetchImpl || fetch,
    getToken: deps.getToken || getAccessToken,
    checkpoint: deps.checkpoint || NO_CHECKPOINT,
  };
}

// ── Upload ────────────────────────────────────────────────────────────────────

// Letters and digits of any script count, including the vowel signs that Indian scripts need, so
// #ताज़ीरोटी stays one tag.
function extractHashtags(text) {
  return (text.match(/#[\p{L}\p{N}\p{M}_]+/gu) || []).map((tag) => tag.slice(1)).slice(0, MAX_TAGS);
}

function videoResource(title, description) {
  const language = process.env.YOUTUBE_LANGUAGE || "en";
  return {
    snippet: {
      title: (title || "").slice(0, MAX_TITLE),
      description: (description || "").slice(0, MAX_DESCRIPTION),
      tags: extractHashtags(description || ""),
      categoryId: "22", // People & Blogs
      defaultLanguage: language,
      defaultAudioLanguage: language,
    },
    status: { privacyStatus: "public", selfDeclaredMadeForKids: false },
  };
}

async function startUpload(resource, fileSize, { fetchImpl, token }) {
  const res = await fetchImpl(`${UPLOAD_API}/videos?uploadType=resumable&part=snippet,status`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-Upload-Content-Type": "video/mp4",
      "X-Upload-Content-Length": String(fileSize),
    },
    body: JSON.stringify(resource),
  });
  if (!res.ok) throw new Error(`YouTube init failed: ${await res.text()}`);
  return res.headers.get("location");
}

async function uploadVideo(videoPath, resource, { fetchImpl, token, checkpoint }) {
  const fileSize = fs.statSync(videoPath).size;
  const uploadUrl = await startUpload(resource, fileSize, { fetchImpl, token });
  const file = fs.openSync(videoPath, "r");
  try {
    for (let offset = 0; offset < fileSize; offset += CHUNK_SIZE) {
      const chunk = Buffer.alloc(Math.min(CHUNK_SIZE, fileSize - offset));
      fs.readSync(file, chunk, 0, chunk.length, offset);
      const end = offset + chunk.length - 1;
      const res = await fetchImpl(uploadUrl, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "video/mp4",
          "Content-Range": `bytes ${offset}-${end}/${fileSize}`,
          "Content-Length": String(chunk.length),
        },
        body: chunk,
      });

      if (end < fileSize - 1) {
        // 308 means "send the next chunk".
        if (res.status !== 308) {
          const body = (await res.text()).slice(0, 200);
          throw new Error(`YouTube chunk upload unexpected status ${res.status}: ${body}`);
        }
        continue;
      }

      if (!res.ok) {
        throw new Error(`YouTube final chunk failed: ${(await res.text()).slice(0, 300)}`);
      }
      const video = await res.json();
      if (!video.id) {
        throw new Error(`YouTube returned no video id: ${JSON.stringify(video)}`);
      }
      checkpoint.savePublishedId(video.id);
      return video.id;
    }
  } finally {
    fs.closeSync(file);
  }
  throw new Error(`Video file is empty: ${videoPath}`);
}

// Uploads the video unless an earlier attempt already did. Returns the video id.
async function uploadOnce(videoPath, title, description, { fetchImpl, getToken, checkpoint }) {
  const { publishedId } = checkpoint.load() || {};
  if (publishedId) {
    console.log(`[youtube] Already uploaded (${publishedId})`);
    return publishedId;
  }
  // YouTube's own message for this is hard to understand.
  if (!String(title || "").trim()) {
    throw new Error(
      "YouTube upload aborted: the title is empty. Set captions.youtube_title or captions/youtube_title.txt.",
    );
  }
  const videoId = await uploadVideo(videoPath, videoResource(title, description), {
    fetchImpl,
    token: await getToken(),
    checkpoint,
  });
  console.log(`[youtube] ✓ Published: ${videoId}`);
  return videoId;
}

// ── After the upload ──────────────────────────────────────────────────────────

// Runs a follow-up step once. The video is live by now, so a failure is logged and not retried.
async function followUp(name, checkpoint, step) {
  if (checkpoint.load()?.postActions?.[name]) return;
  try {
    await step();
  } catch (error) {
    console.warn(`[youtube] ${name} failed: ${safePlatformErrorMessage(error).slice(0, 200)}`);
  }
  checkpoint.savePostAction?.(name);
}

async function addToPlaylist(videoId, playlistId, { fetchImpl, getToken }) {
  const headers = { Authorization: `Bearer ${await getToken()}` };

  // Adding a video twice creates two entries, so look first.
  const query = new URLSearchParams({ part: "id", playlistId, videoId, maxResults: "1" });
  const existing = await fetchImpl(`${API}/playlistItems?${query}`, { headers });
  if (!existing.ok) throw new Error(await existing.text());
  if ((await existing.json()).items?.length > 0) return;

  const res = await fetchImpl(`${API}/playlistItems?part=snippet`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      snippet: { playlistId, resourceId: { kind: "youtube#video", videoId } },
    }),
  });
  if (!res.ok) throw new Error(await res.text());
}

// YouTube refuses thumbnails over 2 MB, so larger ones are compressed first.
async function readThumbnail(thumbnailPath) {
  const original = fs.readFileSync(thumbnailPath);
  if (original.length <= MAX_THUMBNAIL_BYTES) return original;

  const sharp = require("sharp"); // only needed for large files
  for (let quality = 85; quality >= 40; quality -= 10) {
    const smaller = await sharp(thumbnailPath).jpeg({ quality }).toBuffer();
    if (smaller.length <= MAX_THUMBNAIL_BYTES) return smaller;
  }
  return sharp(thumbnailPath)
    .resize({ width: 1280, withoutEnlargement: true })
    .jpeg({ quality: 60 })
    .toBuffer();
}

async function setThumbnail(videoId, thumbnailPath, { fetchImpl, getToken }) {
  const image = await readThumbnail(thumbnailPath);
  const res = await fetchImpl(`${UPLOAD_API}/thumbnails/set?videoId=${videoId}&uploadType=media`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await getToken()}`,
      "Content-Type": "image/jpeg",
      "Content-Length": String(image.length),
    },
    body: image,
  });
  if (res.status === 403) {
    throw new Error(
      "the login may not set thumbnails. Run scripts/setup-youtube-oauth.js again and update YOUTUBE_REFRESH_TOKEN.",
    );
  }
  if (!res.ok) throw new Error(await res.text());
}

async function finishVideo(videoId, thumbnailPath, playlistId, { checkpoint, ...api }) {
  if (playlistId) {
    await followUp("playlist", checkpoint, () => addToPlaylist(videoId, playlistId, api));
  }
  if (thumbnailPath && fs.existsSync(thumbnailPath)) {
    await followUp("thumbnail", checkpoint, () => setThumbnail(videoId, thumbnailPath, api));
  }
}

// ── Posters ───────────────────────────────────────────────────────────────────

// YouTube decides by itself that a short vertical video is a Short; only the link differs.
async function postYouTubeShort(videoPath, title, description, thumbnailPath = null, deps = {}) {
  const api = transport(deps);
  const videoId = await uploadOnce(videoPath, title, description, api);
  await finishVideo(videoId, thumbnailPath, null, api);
  return { video_id: videoId, url: `https://youtube.com/shorts/${videoId}` };
}

async function postYouTubeLong(videoPath, title, description, thumbnailPath = null, deps = {}) {
  const api = transport(deps);
  const videoId = await uploadOnce(videoPath, title, description, api);
  await finishVideo(videoId, thumbnailPath, process.env.YOUTUBE_LONG_PLAYLIST_ID, api);
  return { video_id: videoId, url: `https://www.youtube.com/watch?v=${videoId}` };
}

module.exports = { postYouTubeShort, postYouTubeLong };
