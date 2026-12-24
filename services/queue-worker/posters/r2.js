// Puts images on Cloudflare R2 for as long as Instagram needs them.
//
// Instagram does not accept image uploads, only a public address that it fetches itself. The
// file name in R2 is made from the local path, so a retry overwrites the same object and
// cleaning up needs nothing but the path.

const fs = require("fs");
const path = require("path");
const { safePlatformErrorMessage } = require("@contentstudio/shared/redact");

const CONTENT_TYPES = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

const setting = (name) => (process.env[name] || "").trim();
const accountId = () => setting("CLOUDFLARE_R2_ACCOUNT_ID");
const bucket = () => setting("CLOUDFLARE_R2_BUCKET_NAME") || "contentstudio-media";

// The address in the setting may be pasted with "https://" or a trailing slash.
const publicDomain = () =>
  setting("CLOUDFLARE_R2_PUBLIC_DOMAIN")
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");

function r2Url(key) {
  return `https://${publicDomain()}/${key}`;
}

// poster/ig/<piece folder>/<file name>
function r2Key(imagePath) {
  const safe = (name) => name.replace(/[^a-zA-Z0-9_.-]/g, "_");
  const folder = safe(path.basename(path.dirname(imagePath)));
  return `poster/ig/${folder}/${safe(path.basename(imagePath))}`;
}

function contentTypeFor(filePath) {
  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

function r2Configured() {
  return setting("CLOUDFLARE_R2_ACCESS_KEY_ID") !== "";
}

let _client = null;
function getClient() {
  if (_client) return _client;
  // Loaded on first use: the SDK is large, and only Instagram image posts need it.
  const { S3Client } = require("@aws-sdk/client-s3");
  _client = new S3Client({
    region: "auto",
    endpoint: `https://${accountId()}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: setting("CLOUDFLARE_R2_ACCESS_KEY_ID"),
      secretAccessKey: setting("CLOUDFLARE_R2_SECRET_ACCESS_KEY"),
    },
  });
  return _client;
}

// Trying again does not help until somebody changes the settings.
const settingsError = (message) => Object.assign(new Error(message), { retriable: false });

// Uploads an image and returns its public address. Missing settings are reported here, because
// Meta's own error for an unreachable image does not say what is wrong.
async function uploadImage(imagePath, deps = {}) {
  if (!r2Configured()) {
    throw settingsError(
      "R2 is not configured (CLOUDFLARE_R2_ACCESS_KEY_ID is empty). Instagram images and carousels need it, see .env.example.",
    );
  }
  if (!publicDomain()) {
    throw settingsError(
      "CLOUDFLARE_R2_PUBLIC_DOMAIN is empty. Instagram fetches images from a public address, and the R2 API endpoint is not public.",
    );
  }
  const body = fs.readFileSync(imagePath);
  if (body.length === 0) throw new Error(`Image file is empty: ${imagePath}`);

  const { PutObjectCommand } = require("@aws-sdk/client-s3");
  const key = r2Key(imagePath);
  await (deps.s3Client || getClient()).send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: body,
      ContentType: contentTypeFor(imagePath),
    }),
  );
  return r2Url(key);
}

// Removes an image after its post is live. Never throws: a leftover file is harmless, and the
// post must still count as a success.
async function deleteImage(imagePath, deps = {}) {
  if (!r2Configured()) return;
  try {
    const { DeleteObjectCommand } = require("@aws-sdk/client-s3");
    await (deps.s3Client || getClient()).send(
      new DeleteObjectCommand({ Bucket: bucket(), Key: r2Key(imagePath) }),
    );
  } catch (error) {
    console.warn(`[r2] Could not delete ${imagePath}: ${safePlatformErrorMessage(error)}`);
  }
}

module.exports = { r2Url, r2Key, r2Configured, contentTypeFor, uploadImage, deleteImage };
