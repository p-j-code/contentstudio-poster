// Posts to a Facebook page: reels, stories, single images, albums and (switched off) groups.
//
// As on Instagram, the id of a published post is saved straight away, and a job that runs again
// returns it instead of posting twice.

const fs = require("fs");
const { safePlatformErrorMessage } = require("@contentstudio/shared/redact");
const {
  metaGraphVersion,
  facebookGroupPostingEnabled,
} = require("@contentstudio/shared/platform-config");
const {
  BASE,
  POLL_TIMEOUT_MS,
  transport,
  destinationId,
  metaApiError,
  graph,
  uploadVideo,
  waitForFBVideo,
} = require("./meta-api");

const facebookPage = (deps) => destinationId(deps, "fbPageId", "META_FB_PAGE_ID");

async function defaultLoadForm() {
  const { FormData } = await import("formdata-node");
  const { fileFromPath } = await import("formdata-node/file-from-path");
  return { FormData, fileFromPath };
}

async function responseText(res, limit = 300) {
  const body = await res.text().catch(() => "(unreadable)");
  return `(HTTP ${res.status}): ${body.slice(0, limit)}`;
}

// ── Reels and stories ─────────────────────────────────────────────────────────

// Reels and stories use the same three calls: start, upload, finish. The finish call publishes the
// video, so its id is saved right after it. Returns { videoId, encoded, fresh }, where `encoded`
// says whether Facebook finished processing in time. If not, the post is live anyway.
async function publishVideo(edge, label, videoPath, finishParams, deps) {
  const { fetchImpl, getToken, checkpoint } = transport(deps);
  const api = { fetchImpl, getToken };
  const maxWaitMs = deps.maxWaitMs ?? POLL_TIMEOUT_MS;

  let videoId = (checkpoint.load() || {}).publishedId;
  const fresh = !videoId;
  if (fresh) {
    fs.accessSync(videoPath);
    const pageId = facebookPage(deps);
    const start = await graph(`${pageId}/${edge}`, { upload_phase: "start" }, "POST", api);
    if (!start.upload_url) {
      throw new Error(`${label} upload init failed — no upload_url: ${JSON.stringify(start)}`);
    }
    videoId = start.video_id;

    const res = await uploadVideo(start.upload_url, videoPath, {
      fetchImpl,
      token: await getToken(),
    });
    if (!res.ok) throw new Error(`${label} video upload failed ${await responseText(res)}`);

    await graph(
      `${pageId}/${edge}`,
      { upload_phase: "finish", video_id: videoId, video_state: "PUBLISHED", ...finishParams },
      "POST",
      api,
    );
    checkpoint.savePublishedId(videoId);
  }

  const encoded = await waitForFBVideo(videoId, maxWaitMs, api);
  if (encoded) {
    console.log(`[facebook] ✓ ${label} published: ${videoId}`);
  } else {
    console.warn(
      `[facebook] ${label} is live but still being processed: ${deps.folderName || ""} ${videoId}`,
    );
  }
  return { videoId, encoded, fresh };
}

async function setReelThumbnail(videoId, thumbnailPath, { fetchImpl, token, loadForm }) {
  const { FormData, fileFromPath } = await loadForm();
  const form = new FormData();
  form.set("access_token", token);
  form.set("source", await fileFromPath(thumbnailPath));
  const res = await fetchImpl(`${BASE}/${videoId}/thumbnails`, { method: "POST", body: form });
  const data = await res.json();
  if (!data.success && !data.id) throw new Error(JSON.stringify(data));
}

async function postFBReel(videoPath, caption, thumbnailPath = null, deps = {}) {
  const { videoId, encoded, fresh } = await publishVideo(
    "video_reels",
    "FB reel",
    videoPath,
    { description: caption, title: caption.split("\n")[0].slice(0, 100) },
    deps,
  );

  if (fresh && encoded && thumbnailPath && fs.existsSync(thumbnailPath)) {
    const { fetchImpl, getToken } = transport(deps);
    try {
      await setReelThumbnail(videoId, thumbnailPath, {
        fetchImpl,
        token: await getToken(),
        loadForm: deps.loadForm || defaultLoadForm,
      });
      console.log("[facebook] ✓ Reel thumbnail uploaded");
    } catch (error) {
      console.warn("[facebook] Reel thumbnail failed:", safePlatformErrorMessage(error));
    }
  }
  return { post_id: videoId, url: `https://www.facebook.com/reel/${videoId}` };
}

async function postFBStory(videoPath, deps = {}) {
  const { videoId } = await publishVideo("video_stories", "FB story", videoPath, {}, deps);
  return { story_id: videoId, url: `https://www.facebook.com/stories/${videoId}` };
}

// ── Images and albums ─────────────────────────────────────────────────────────

// Uploads one photo to the page. With `published: false` it stays hidden until an album post
// refers to it.
async function uploadPhoto(pageId, imagePath, fields, { fetchImpl, token, loadForm }) {
  const { FormData, fileFromPath } = await loadForm();
  const form = new FormData();
  form.set("access_token", token);
  form.set("source", await fileFromPath(imagePath));
  for (const [key, value] of Object.entries(fields)) form.set(key, String(value));

  const res = await fetchImpl(`${BASE}/${pageId}/photos`, { method: "POST", body: form });
  if (!res.ok) throw new Error(`FB photo upload failed ${await responseText(res, 200)}`);
  const data = await res.json();
  if (data.error) throw metaApiError(data.error);
  return data;
}

function pagePost(postId) {
  return { post_id: postId, url: `https://www.facebook.com/${postId}` };
}

async function postFBImage(imagePath, caption, deps = {}) {
  const { fetchImpl, getToken, checkpoint } = transport(deps);
  const { publishedId } = checkpoint.load() || {};
  if (publishedId) return pagePost(publishedId);

  const data = await uploadPhoto(
    facebookPage(deps),
    imagePath,
    { message: caption, published: true },
    { fetchImpl, token: await getToken(), loadForm: deps.loadForm || defaultLoadForm },
  );
  // `post_id` is the post in the feed, `id` only the photo.
  const postId = data.post_id || data.id;
  checkpoint.savePublishedId(postId);
  console.log(`[facebook] ✓ Image published: ${postId}`);
  return pagePost(postId);
}

// Uploads the photos hidden, then publishes one feed post that shows them all.
async function postFBAlbum(imagePaths, caption, deps = {}) {
  const { fetchImpl, getToken, checkpoint } = transport(deps);
  const saved = checkpoint.load() || {};
  if (saved.publishedId) return pagePost(saved.publishedId);

  const pageId = facebookPage(deps);
  const token = await getToken();
  const photoIds = Array.isArray(saved.childIds) ? [...saved.childIds] : [];
  for (let i = photoIds.length; i < imagePaths.length; i++) {
    const photo = await uploadPhoto(
      pageId,
      imagePaths[i],
      { published: false },
      { fetchImpl, token, loadForm: deps.loadForm || defaultLoadForm },
    );
    photoIds.push(photo.id);
    checkpoint.saveChildIds(photoIds);
  }

  const post = await graph(
    `${pageId}/feed`,
    { message: caption, attached_media: photoIds.map((id) => ({ media_fbid: id })) },
    "POST",
    { fetchImpl, getToken },
  );
  checkpoint.savePublishedId(post.id);
  console.log(`[facebook] ✓ Album published: ${post.id}`);
  return pagePost(post.id);
}

// ── Groups ────────────────────────────────────────────────────────────────────

// Meta has withdrawn the API for posting to groups. The code is kept for apps that still have
// access, and does nothing unless FB_GROUP_POSTING_ENABLED is set.
async function postToFBGroup(groupId, groupName, videoPath, caption, deps = {}) {
  const { fetchImpl, getToken, checkpoint } = transport(deps);
  const groupPost = (postId) => ({
    post_id: postId,
    group_id: groupId,
    group_name: groupName,
    url: `https://www.facebook.com/groups/${groupId}/posts/${postId}`,
  });
  const { publishedId } = checkpoint.load() || {};
  if (publishedId) return groupPost(publishedId);

  if (!facebookGroupPostingEnabled()) {
    // isPermanentError looks for the text in brackets.
    throw new Error(
      "Posting to Facebook groups is off, because Meta has withdrawn the Groups publishing API. [facebook groups disabled]",
    );
  }

  const size = String(fs.statSync(videoPath).size);
  const token = await getToken();
  const uploadBase = `https://rupload.facebook.com/video-upload/${metaGraphVersion()}`;
  const startRes = await fetchImpl(`${uploadBase}/${groupId}/videos`, {
    method: "POST",
    headers: {
      Authorization: `OAuth ${token}`,
      "X-FB-Video-File-Chunk-Size": size,
      "X-FB-Video-File-Size": size,
    },
  });
  if (!startRes.ok) {
    throw new Error(
      `FB group upload init failed for "${groupName}" ${await responseText(startRes)}`,
    );
  }
  const { upload_session_id: sessionId, video_id: videoId } = await startRes.json();
  if (!sessionId) {
    throw new Error(`FB group upload init failed for "${groupName}" — no upload_session_id`);
  }

  const uploadRes = await uploadVideo(`${uploadBase}/${sessionId}`, videoPath, {
    fetchImpl,
    token,
  });
  if (!uploadRes.ok) {
    throw new Error(
      `FB group video upload failed for "${groupName}" ${await responseText(uploadRes)}`,
    );
  }

  const post = await graph(
    `${groupId}/videos`,
    { video_id: videoId, description: caption },
    "POST",
    { fetchImpl, getToken },
  );
  const postId = post.id || videoId;
  checkpoint.savePublishedId(postId);
  console.log(`[facebook] ✓ Group post published to "${groupName}": ${postId}`);
  return groupPost(postId);
}

module.exports = {
  postFBReel,
  postFBStory,
  postFBImage,
  postFBAlbum,
  postToFBGroup,
};
