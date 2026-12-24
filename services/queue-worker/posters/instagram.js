// Posts to Instagram: reels, stories, single images and carousels.
//
// Instagram publishes in two steps: create a media container, then publish it. The id of the
// published post is saved the moment it is known, before anything else that could fail. A job
// that runs again finds that id and returns it instead of posting twice.

const fs = require("fs");
const { safePlatformErrorMessage } = require("@contentstudio/shared/redact");
const {
  BASE,
  POLL_TIMEOUT_MS,
  transport,
  destinationId,
  metaApiError,
  graph,
  uploadVideo,
  waitForContainer,
} = require("./meta-api");
const { uploadImage: defaultUploadImage, deleteImage: defaultDeleteImage } = require("./r2");

const instagramUser = (deps) => destinationId(deps, "igUserId", "META_IG_USER_ID");

// Instagram sometimes answers an upload with ProcessingFailedError although the container is still
// being processed. A new container usually works, so this one error may be retried even when the
// response says otherwise. Errors from other steps keep their meaning.
function videoUploadError(label, body) {
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Not JSON: the start of the body goes into the message below.
  }
  if (parsed?.debug_info?.type === "ProcessingFailedError") {
    const error = new Error(
      `${label}: Meta processing was unresolved; retry with a fresh container`,
    );
    error.name = "MetaUploadProcessingError";
    error.retriable = true;
    return error;
  }
  return new Error(`${label}: ${body.slice(0, 200)}`);
}

// Creates a container for a video and uploads the file into it. Returns the container id.
async function createVideoContainer(igId, videoPath, params, label, { fetchImpl, getToken }) {
  fs.accessSync(videoPath);
  const container = await graph(`${igId}/media`, { ...params, upload_type: "resumable" }, "POST", {
    fetchImpl,
    getToken,
  });
  if (!container.uri) {
    throw new Error(`${label} upload init failed — no uri returned: ${JSON.stringify(container)}`);
  }
  const res = await uploadVideo(container.uri, videoPath, { fetchImpl, token: await getToken() });
  if (!res.ok) throw videoUploadError(`${label} video upload failed`, await res.text());
  return container.id;
}

// Creates a container for an image. Unlike videos, images cannot be uploaded directly: Meta
// fetches them from a public URL. The file therefore goes to R2 first, and the caller deletes it
// once the post is live.
async function createImageContainer(igId, imagePath, params, { fetchImpl, token, uploadImage }) {
  const imageUrl = await uploadImage(imagePath);
  const res = await fetchImpl(`${BASE}/${igId}/media`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      media_type: "IMAGE",
      image_url: imageUrl,
      ...params,
      access_token: token,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "(unreadable)");
    throw new Error(`IG image container init failed (HTTP ${res.status}): ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  if (data.error) throw metaApiError(data.error);
  if (!data.id) {
    throw new Error(`IG image container create failed — no id: ${JSON.stringify(data)}`);
  }
  return data.id;
}

async function publishContainer(igId, containerId, label, { fetchImpl, getToken, checkpoint }) {
  const published = await graph(`${igId}/media_publish`, { creation_id: containerId }, "POST", {
    fetchImpl,
    getToken,
  });
  checkpoint.savePublishedId(published.id);
  console.log(`[instagram] ✓ ${label} published: ${published.id}`);
  return published.id;
}

// The post is live by now, so a missing link is only worth a warning.
async function fetchPermalink(mediaId, { fetchImpl, getToken }) {
  try {
    const data = await graph(mediaId, { fields: "permalink" }, "GET", { fetchImpl, getToken });
    return data.permalink || null;
  } catch (error) {
    console.warn("[instagram] Could not fetch the post link:", safePlatformErrorMessage(error));
    return null;
  }
}

function alreadyPublished(checkpoint, label) {
  const publishedId = (checkpoint.load() || {}).publishedId;
  if (publishedId) console.log(`[instagram] ${label} is already live (${publishedId})`);
  return publishedId || null;
}

async function attachCover(igId, containerId, thumbnailPath, { fetchImpl, token, uploadImage }) {
  const coverId = await createImageContainer(
    igId,
    thumbnailPath,
    {},
    { fetchImpl, token, uploadImage },
  );
  const res = await fetchImpl(`${BASE}/${containerId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cover_id: coverId, access_token: token }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "(unreadable)");
    throw new Error(`IG cover attach failed (HTTP ${res.status}): ${body.slice(0, 200)}`);
  }
}

async function postIGReel(videoPath, caption, thumbnailPath = null, deps = {}) {
  const { fetchImpl, getToken, checkpoint } = transport(deps);
  const { uploadImage = defaultUploadImage, deleteImage = defaultDeleteImage } = deps;
  const publishedId = alreadyPublished(checkpoint, "Reel");
  if (publishedId) return { media_id: publishedId, container_id: null, url: null };

  const igId = instagramUser(deps);
  const containerId = await createVideoContainer(
    igId,
    videoPath,
    // The first frame is the cover unless a thumbnail replaces it below.
    { media_type: "REELS", caption, cover_timestamp_ms: 0 },
    "IG",
    { fetchImpl, getToken },
  );

  const hasCover = thumbnailPath && fs.existsSync(thumbnailPath);
  if (hasCover) {
    try {
      const token = await getToken();
      await attachCover(igId, containerId, thumbnailPath, { fetchImpl, token, uploadImage });
      console.log("[instagram] ✓ Cover image attached");
    } catch (error) {
      console.warn(
        "[instagram] Cover image failed, posting without it:",
        safePlatformErrorMessage(error),
      );
    }
  }

  await waitForContainer(containerId, POLL_TIMEOUT_MS, { fetchImpl, getToken });
  const mediaId = await publishContainer(igId, containerId, "Reel", {
    fetchImpl,
    getToken,
    checkpoint,
  });
  if (hasCover) await deleteImage(thumbnailPath);
  return {
    media_id: mediaId,
    container_id: containerId,
    url: await fetchPermalink(mediaId, { fetchImpl, getToken }),
  };
}

async function postIGStory(videoPath, deps = {}) {
  const { fetchImpl, getToken, checkpoint } = transport(deps);
  const publishedId = alreadyPublished(checkpoint, "Story");
  if (publishedId) return { media_id: publishedId, url: null };

  const igId = instagramUser(deps);
  const containerId = await createVideoContainer(
    igId,
    videoPath,
    { media_type: "STORIES" },
    "IG story",
    { fetchImpl, getToken },
  );
  await waitForContainer(containerId, POLL_TIMEOUT_MS, { fetchImpl, getToken });
  const mediaId = await publishContainer(igId, containerId, "Story", {
    fetchImpl,
    getToken,
    checkpoint,
  });
  return { media_id: mediaId, url: await fetchPermalink(mediaId, { fetchImpl, getToken }) };
}

async function postIGImage(imagePath, caption, deps = {}) {
  const { fetchImpl, getToken, checkpoint } = transport(deps);
  const { uploadImage = defaultUploadImage, deleteImage = defaultDeleteImage } = deps;
  const publishedId = alreadyPublished(checkpoint, "Image");
  if (publishedId) return { media_id: publishedId, url: null };

  const igId = instagramUser(deps);
  const containerId = await createImageContainer(
    igId,
    imagePath,
    { caption },
    { fetchImpl, token: await getToken(), uploadImage },
  );
  const mediaId = await publishContainer(igId, containerId, "Image", {
    fetchImpl,
    getToken,
    checkpoint,
  });
  await deleteImage(imagePath);
  return { media_id: mediaId, url: await fetchPermalink(mediaId, { fetchImpl, getToken }) };
}

// A carousel is one container per image, a parent container that lists them, and one publish call.
// Each id is saved as soon as it exists, so a job that runs again carries on where it stopped.
async function postIGCarousel(imagePaths, caption, deps = {}) {
  const { fetchImpl, getToken, checkpoint } = transport(deps);
  const { uploadImage = defaultUploadImage, deleteImage = defaultDeleteImage } = deps;
  const publishedId = alreadyPublished(checkpoint, "Carousel");
  if (publishedId) return { media_id: publishedId, url: null };

  const igId = instagramUser(deps);
  const token = await getToken();
  const saved = checkpoint.load() || {};
  const childIds = Array.isArray(saved.childIds) ? [...saved.childIds] : [];
  for (let i = childIds.length; i < imagePaths.length; i++) {
    try {
      const childId = await createImageContainer(
        igId,
        imagePaths[i],
        { is_carousel_item: true },
        { fetchImpl, token, uploadImage },
      );
      childIds.push(childId);
      checkpoint.saveChildIds(childIds);
    } catch (error) {
      // 400 and 422 mean the image itself was refused, and sending it again will not help.
      // isPermanentError looks for this text. Other errors may pass, so the queue retries them.
      if (/HTTP (400|422)/.test(error.message)) {
        throw new Error(
          `IG carousel child container creation failed (image ${i + 1}/${imagePaths.length}): ${error.message}`,
        );
      }
      throw error;
    }
  }

  let parentId = saved.parentId;
  if (!parentId) {
    const parent = await graph(
      `${igId}/media`,
      { media_type: "CAROUSEL", caption, children: childIds },
      "POST",
      { fetchImpl, getToken },
    );
    parentId = parent.id;
    checkpoint.saveParentId(parentId);
  }

  await waitForContainer(parentId, POLL_TIMEOUT_MS, { fetchImpl, getToken });
  const mediaId = await publishContainer(igId, parentId, "Carousel", {
    fetchImpl,
    getToken,
    checkpoint,
  });
  for (const imagePath of imagePaths) await deleteImage(imagePath);
  return { media_id: mediaId, url: await fetchPermalink(mediaId, { fetchImpl, getToken }) };
}

module.exports = { postIGReel, postIGStory, postIGImage, postIGCarousel };
