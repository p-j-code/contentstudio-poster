// Uploads a video to LinkedIn. LinkedIn asks for it in parts: it returns a list of byte ranges
// with an address for each, and wants the parts' ETags back in the same order.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { pipeline } = require("stream/promises");
const { PERMANENT_MARKER, apiVersion, requestJson, uploadFile } = require("./linkedin-api");

const VIDEOS_URL = "https://api.linkedin.com/rest/videos";
const versionHeader = () => ({ "LinkedIn-Version": apiVersion() });

const badResponse = (problem) =>
  new Error(`LinkedIn media response ${problem} ${PERMANENT_MARKER}`);

// Checks that the parts cover the whole file without gaps. The last range may end after the file
// does, so it is cut to fit.
function checkedParts(instructions, fileSize) {
  if (!Array.isArray(instructions) || instructions.length === 0) {
    throw badResponse("contained no video upload instructions");
  }
  let nextByte = 0;
  const parts = instructions.map((instruction, index) => {
    const { firstByte, lastByte, uploadUrl } = instruction || {};
    if (
      !Number.isSafeInteger(firstByte) ||
      !Number.isSafeInteger(lastByte) ||
      firstByte !== nextByte ||
      lastByte < firstByte ||
      firstByte >= fileSize ||
      !/^https:\/\//i.test(String(uploadUrl || ""))
    ) {
      throw badResponse(`contained an invalid video part at index ${index}`);
    }
    const end = Math.min(lastByte, fileSize - 1);
    nextByte = end + 1;
    return { firstByte, lastByte: end, uploadUrl };
  });
  if (nextByte !== fileSize) {
    throw badResponse("video byte ranges did not cover the complete file");
  }
  return parts;
}

// curl cannot send part of a file, so each part is copied to a temporary file first.
async function uploadPart(videoPath, { firstByte, lastByte, uploadUrl }, upload) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "linkedin-part-"));
  const partPath = path.join(dir, "part.bin");
  try {
    await pipeline(
      fs.createReadStream(videoPath, { start: firstByte, end: lastByte }),
      fs.createWriteStream(partPath),
    );
    const { etag } = await upload(uploadUrl, partPath, { withToken: false });
    if (!etag) throw badResponse("video part upload returned no ETag");
    return etag;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

async function fileSize(filePath, label) {
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error(`LinkedIn ${label} is not a non-empty file ${PERMANENT_MARKER}`);
  }
  return stat.size;
}

// Returns the id of the uploaded video.
async function uploadVideo(
  { owner, videoPath, thumbnailPath },
  { request = requestJson, upload = uploadFile } = {},
) {
  const size = await fileSize(videoPath, "video");
  if (thumbnailPath) await fileSize(thumbnailPath, "thumbnail");

  const { value } = await request(
    `${VIDEOS_URL}?action=initializeUpload`,
    {
      initializeUploadRequest: {
        owner,
        fileSizeBytes: size,
        uploadCaptions: false,
        uploadThumbnail: Boolean(thumbnailPath),
      },
    },
    null,
    versionHeader(),
  );
  if (!/^urn:li:video:/.test(String(value?.video || ""))) {
    throw badResponse("contained no valid video id");
  }
  if (thumbnailPath && !/^https:\/\//i.test(String(value.thumbnailUploadUrl || ""))) {
    throw badResponse("contained no valid thumbnail upload address");
  }

  const uploadedPartIds = [];
  for (const part of checkedParts(value.uploadInstructions, size)) {
    uploadedPartIds.push(await uploadPart(videoPath, part, upload));
  }
  if (thumbnailPath) {
    await upload(value.thumbnailUploadUrl, thumbnailPath, {
      withToken: false,
      extraHeaders: { "media-type-family": "STILLIMAGE" },
    });
  }

  await request(
    `${VIDEOS_URL}?action=finalizeUpload`,
    {
      finalizeUploadRequest: {
        video: value.video,
        uploadToken: String(value.uploadToken || ""),
        uploadedPartIds,
      },
    },
    null,
    versionHeader(),
  );
  return value.video;
}

function pollSetting(name, fallback, min, max) {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(
      `Invalid ${name}; expected a whole number from ${min} to ${max} ${PERMANENT_MARKER}`,
    );
  }
  return parsed;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits a little for LinkedIn to process the video, to catch files it cannot use before a post
// exists. Only that one answer is an error. If the check itself fails or takes too long, posting
// goes ahead: LinkedIn accepts videos that are still being processed.
async function waitForVideo(
  video,
  {
    request = requestJson,
    attempts = pollSetting("LINKEDIN_VIDEO_POLL_ATTEMPTS", 6, 1, 60),
    intervalMs = pollSetting("LINKEDIN_VIDEO_POLL_INTERVAL_MS", 2000, 0, 30000),
    wait = sleep,
  } = {},
) {
  const url = `${VIDEOS_URL}/${encodeURIComponent(video)}`;
  let status = "UNKNOWN";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let data = {};
    try {
      data = await request(url, null, "GET", versionHeader());
      status = String(data?.status || "UNKNOWN").toUpperCase();
    } catch (error) {
      status = "UNKNOWN";
      if (String(error.message).includes(PERMANENT_MARKER)) return status;
    }
    if (status === "AVAILABLE") return status;
    if (status === "PROCESSING_FAILED") {
      const reason = String(data.processingFailureReason || "unknown reason").slice(0, 300);
      throw new Error(`LinkedIn video processing failed: ${reason} ${PERMANENT_MARKER}`);
    }
    if (attempt < attempts) await wait(intervalMs);
  }
  return status;
}

module.exports = { checkedParts, uploadVideo, waitForVideo };
