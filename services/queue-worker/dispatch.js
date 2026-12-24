// Maps each job type to the function that posts it.

const {
  JOBS,
  LOG_KEY,
  getImagePaths,
  getThumbnailPath,
  getVideoPath,
  platformForJob,
} = require("@contentstudio/shared");
const tokens = require("@contentstudio/shared/tokens");
const { makeUploadCheckpoint } = require("./checkpoint");
const facebook = require("./posters/facebook");
const instagram = require("./posters/instagram");
const linkedin = require("./posters/linkedin");
const youtube = require("./posters/youtube");

const dryRunEnabled = (env = process.env) => /^(1|true|yes|on)$/i.test(env.DRY_RUN || "");

function requireArticleUrl({ metadata, folderName }) {
  const url = metadata.article_url || metadata.link;
  if (!url) throw new Error(`No article_url in _metadata.json for "${folderName}"`);
  return url;
}

// Each entry receives the piece (`p`) and the poster options (`o`).
const POSTERS = {
  [JOBS.IG_REEL]: (p, o) => instagram.postIGReel(p.video, p.captions.instagram, p.thumbnail, o),
  [JOBS.IG_STORY]: (p, o) => instagram.postIGStory(p.video, o),
  [JOBS.IG_IMAGE]: (p, o) => instagram.postIGImage(p.images[0], p.captions.instagram, o),
  [JOBS.IG_CAROUSEL]: (p, o) => instagram.postIGCarousel(p.images, p.captions.instagram, o),
  [JOBS.FB_REEL]: (p, o) => facebook.postFBReel(p.video, p.captions.facebook, p.thumbnail, o),
  [JOBS.FB_STORY]: (p, o) => facebook.postFBStory(p.video, o),
  [JOBS.FB_IMAGE]: (p, o) => facebook.postFBImage(p.images[0], p.captions.facebook, o),
  [JOBS.FB_ALBUM]: (p, o) => facebook.postFBAlbum(p.images, p.captions.facebook, o),
  [JOBS.FB_GROUP]: (p, o) =>
    facebook.postToFBGroup(p.groupId, p.groupName, p.video, p.captions.facebook, o),
  [JOBS.YOUTUBE]: (p, o) =>
    youtube.postYouTubeShort(
      p.video,
      p.captions.youtube_title,
      p.captions.youtube_description,
      p.thumbnail,
      o,
    ),
  [JOBS.YT_LONG]: (p, o) =>
    youtube.postYouTubeLong(
      p.video,
      p.captions.youtube_title,
      p.captions.youtube_description,
      p.thumbnail,
      o,
    ),
  [JOBS.LINKEDIN]: (p, o) =>
    linkedin.postLinkedInVideo(p.video, p.captions.linkedin, p.thumbnail, o),
  [JOBS.LI_TEXT]: (p, o) => linkedin.postLinkedInText(p.captions.linkedin, o),
  [JOBS.LI_IMAGE]: (p, o) => linkedin.postLinkedInImage(p.images[0], p.captions.linkedin, o),
  [JOBS.LI_CAROUSEL]: (p, o) => linkedin.postLinkedInCarousel(p.images, p.captions.linkedin, o),
  [JOBS.LI_ARTICLE]: (p, o) =>
    linkedin.postLinkedInArticle(requireArticleUrl(p), p.captions.linkedin, o),
};

// What each platform needs. A token can also come from Redis, where the token refresher puts it.
const metaSetup = (idName) => (account) => ({
  names: [tokens.accountScopedEnvName(idName, account)],
  tokenName: tokens.accountScopedEnvName("META_ACCESS_TOKEN", account),
  getToken: () => tokens.getMetaToken(account),
});
const SETUP = {
  ig: metaSetup("META_IG_USER_ID"),
  fb: metaSetup("META_FB_PAGE_ID"),
  linkedin: () => ({
    names: ["LINKEDIN_PERSON_URN"],
    tokenName: "LINKEDIN_ACCESS_TOKEN",
    getToken: () => tokens.getLinkedInToken(),
  }),
  youtube: () => ({
    names: ["YOUTUBE_CLIENT_ID", "YOUTUBE_CLIENT_SECRET", "YOUTUBE_REFRESH_TOKEN"],
  }),
};

// Stops before the first request when a platform was never set up. Without this, the platform would
// be asked with an empty login, again and again for hours.
async function requireSetup(jobType, accountKey) {
  const { names, tokenName, getToken } = SETUP[platformForJob(jobType)](accountKey);
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length === 0 && getToken && !(await getToken())) missing.push(tokenName);
  if (missing.length === 0) return;
  const error = new Error(`Not set up for posting, missing in .env: ${missing.join(", ")}`);
  error.retriable = false;
  throw error;
}

// The key under `published` in publish_log.json where a job's result is stored.
const resultKey = (jobType, groupId) =>
  jobType === JOBS.FB_GROUP ? `fb_group_${groupId}` : LOG_KEY[jobType];

// Posts one piece to one platform and returns the platform's ids and URL.
async function postPiece({
  jobType,
  folderName,
  folderPath,
  metadata,
  captions,
  accountKey,
  groupId,
  groupName,
}) {
  const post = POSTERS[jobType];
  if (!post) throw new Error(`Unknown job type: ${jobType}`);
  if (jobType === JOBS.FB_GROUP && !groupId) throw new Error("groupId missing from FB_GROUP job");

  // Everything around this line runs as usual in a dry run: the queue, the publish log,
  // the folder moves and the webhook. Only the call to the platform is left out.
  if (dryRunEnabled()) {
    console.log(`[worker] DRY_RUN: ${folderName} was not sent to ${jobType}`);
    return { id: `dry-run-${jobType}`, dry_run: true };
  }

  await requireSetup(jobType, accountKey);
  const piece = {
    folderName,
    metadata,
    captions,
    groupId,
    groupName,
    video: getVideoPath(folderPath),
    images: getImagePaths(folderPath, metadata),
    thumbnail: getThumbnailPath(folderPath),
  };
  const account = tokens.getMetaAccountIds(accountKey);
  return post(piece, {
    checkpoint: makeUploadCheckpoint(folderPath, resultKey(jobType, groupId)),
    // Only the Meta posters support more than one account; the others ignore these.
    ...(jobType.startsWith("ig_") || jobType.startsWith("fb_")
      ? {
          folderName,
          igUserId: account.igUserId,
          fbPageId: account.fbPageId,
          getToken: () => tokens.getMetaToken(accountKey),
        }
      : {}),
  });
}

module.exports = { POSTERS, dryRunEnabled, postPiece, resultKey };
