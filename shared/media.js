// Reads a piece folder: _metadata.json, captions, the video and the images.
//
// Services use these functions instead of reading metadata fields themselves, so a change in the
// content factory's format has to be handled in one place only. docs/folder-format.md describes
// the format.

const fs = require("fs");
const path = require("path");
const { FORMATS, getFormat } = require("./jobs");

function readMetadata(folderPath) {
  const metaPath = path.join(folderPath, "_metadata.json");
  if (!fs.existsSync(metaPath)) throw new Error(`No _metadata.json in ${folderPath}`);
  return JSON.parse(fs.readFileSync(metaPath, "utf8"));
}

// The metadata fields that are copied into publish_log.json. Missing fields become null and
// nothing is filled in here; getFormat decides what a missing format means.
function readIntegrationFields(metadata) {
  return {
    content_id: metadata?.content_id ?? null,
    cta_token: metadata?.cta_token ?? null,
    format: metadata?.format ?? null,
    auto_post_policy: metadata?.auto_post_policy ?? null,
    account_key: metadata?.account_key ?? null,
    target_platforms: metadata?.target_platforms ?? null,
  };
}

// Captions come from _metadata.json or, failing that, from the captions/ folder.
function getCaptions(folderPath, metadata) {
  const cap = metadata?.captions || {};

  function fallback(filename) {
    const p = path.join(folderPath, "captions", filename);
    return fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim() : "";
  }

  return {
    instagram: cap.instagram || fallback("instagram.txt"),
    // Facebook borrows the Instagram caption when it has none of its own. Instagram captions
    // often carry many hashtags, so a separate Facebook caption reads better.
    facebook:
      cap.facebook || fallback("facebook.txt") || cap.instagram || fallback("instagram.txt"),
    linkedin: cap.linkedin || fallback("linkedin.txt"),
    youtube_title: cap.youtube_title || fallback("youtube_title.txt"),
    youtube_description: cap.youtube_description || fallback("youtube_description.txt"),
  };
}

function getThumbnailPath(folderPath) {
  const p = path.join(folderPath, "thumbnail.png");
  return fs.existsSync(p) ? p : null;
}

function getVideoPath(folderPath) {
  const p = path.join(folderPath, "video.mp4");
  return fs.existsSync(p) ? p : null;
}

// Absolute image paths in the order the metadata lists them: all of them for CAROUSEL, the first
// for SINGLE_IMAGE, none for other formats. Names that point outside the piece folder are
// dropped. The files may not exist yet; mediaPresent checks that.
function getImagePaths(folderPath, metadata) {
  const format = getFormat(metadata);
  if (format !== FORMATS.CAROUSEL && format !== FORMATS.SINGLE_IMAGE) {
    return [];
  }
  const manifest =
    metadata && metadata.media && Array.isArray(metadata.media.images) ? metadata.media.images : [];
  const names = manifest.filter((name) => typeof name === "string" && name.length > 0);
  const ordered = format === FORMATS.SINGLE_IMAGE ? names.slice(0, 1) : names;
  const safeRoot = path.resolve(folderPath) + path.sep;
  return ordered.reduce((acc, name) => {
    const resolved = path.resolve(path.join(folderPath, name));
    if (!resolved.startsWith(safeRoot)) {
      console.warn(`[shared] getImagePaths: dropping traversal entry "${name}"`);
      return acc;
    }
    acc.push(resolved);
    return acc;
  }, []);
}

// What a piece needs to post: { kind, video, images }, where kind is "video", "image",
// "carousel" or "none" (text and link posts).
function resolveMedia(folderPath, metadata) {
  const format = getFormat(metadata);
  switch (format) {
    case FORMATS.CAROUSEL:
      return {
        kind: "carousel",
        video: null,
        images: getImagePaths(folderPath, metadata),
      };
    case FORMATS.SINGLE_IMAGE:
      return {
        kind: "image",
        video: null,
        images: getImagePaths(folderPath, metadata),
      };
    case FORMATS.LINKEDIN_ARTICLE:
    case FORMATS.LINKEDIN_TEXT:
      return { kind: "none", video: null, images: [] };
    case FORMATS.REEL:
    case FORMATS.STORY:
    case FORMATS.YOUTUBE_LONG:
    default:
      return { kind: "video", video: getVideoPath(folderPath), images: [] };
  }
}

// True when every file the piece needs is on disk. A piece that lists no images is not ready;
// text and link posts always are.
function mediaPresent(folderPath, metadata) {
  const media = resolveMedia(folderPath, metadata);
  if (media.kind === "video") return !!media.video;
  if (media.kind === "image" || media.kind === "carousel") {
    return media.images.length > 0 && media.images.every((p) => fs.existsSync(p));
  }
  return true;
}

module.exports = {
  readMetadata,
  readIntegrationFields,
  getCaptions,
  getThumbnailPath,
  getVideoPath,
  getImagePaths,
  resolveMedia,
  mediaPresent,
};
