// Job types, content formats, and which posts each format produces.

const { DEFAULT_ACCOUNT_KEY, normalizeAccountKey } = require("./piece-key");

const QUEUE_NAME = "social-posts";

const JOBS = {
  IG_REEL: "ig_reel",
  IG_STORY: "ig_story",
  IG_CAROUSEL: "ig_carousel",
  IG_IMAGE: "ig_image",
  FB_REEL: "fb_reel",
  FB_STORY: "fb_story",
  FB_ALBUM: "fb_album",
  FB_IMAGE: "fb_image",
  FB_GROUP: "fb_group",
  LINKEDIN: "linkedin",
  LI_TEXT: "li_text",
  LI_IMAGE: "li_image",
  LI_ARTICLE: "li_article",
  LI_CAROUSEL: "li_carousel",
  YOUTUBE: "youtube",
  YT_LONG: "yt_long",
};

// The key each job writes to in publish_log.json under `published`. FB_GROUP has none: a piece
// can go to several groups, so group posts are tracked in `group_assignments` instead.
const LOG_KEY = {
  [JOBS.IG_REEL]: "instagram_reel",
  [JOBS.IG_STORY]: "instagram_story",
  [JOBS.IG_CAROUSEL]: "instagram_carousel",
  [JOBS.IG_IMAGE]: "instagram_image",
  [JOBS.FB_REEL]: "facebook_reel",
  [JOBS.FB_STORY]: "facebook_story",
  [JOBS.FB_ALBUM]: "facebook_album",
  [JOBS.FB_IMAGE]: "facebook_image",
  [JOBS.LINKEDIN]: "linkedin",
  [JOBS.LI_TEXT]: "linkedin_text",
  [JOBS.LI_IMAGE]: "linkedin_image",
  [JOBS.LI_ARTICLE]: "linkedin_article",
  [JOBS.LI_CAROUSEL]: "linkedin_carousel",
  [JOBS.YOUTUBE]: "youtube",
  [JOBS.YT_LONG]: "youtube_long",
};

// What a standard video posts on the first day. Stories follow a day later.
const DAY0_JOBS = [JOBS.IG_REEL, JOBS.FB_REEL, JOBS.LINKEDIN, JOBS.YOUTUBE];

const FORMATS = Object.freeze({
  REEL: "REEL",
  STORY: "STORY",
  CAROUSEL: "CAROUSEL",
  SINGLE_IMAGE: "SINGLE_IMAGE",
  YOUTUBE_LONG: "YOUTUBE_LONG",
  LINKEDIN_ARTICLE: "LINKEDIN_ARTICLE",
  LINKEDIN_TEXT: "LINKEDIN_TEXT",
});

// A piece with no format is a REEL. An unknown format is returned as it is, so that
// jobsForFormat can reject it by name instead of posting it as a video.
function getFormat(metadata) {
  const f = metadata && metadata.format;
  if (typeof f === "string" && f.length > 0) return f;
  return FORMATS.REEL;
}

// The posts a format produces:
//   day0            posted first; the piece is finished when all of these are done
//   day1            stories posted a day later; they never hold a piece back
//   groupsEligible  whether the piece may also go to Facebook groups
//
// STORY without `target_platforms` posts like a REEL. jobsForPostingProfile covers story-only
// pieces. An unknown format throws: returning no jobs would make the piece look finished before
// anything was posted.
function jobsForFormat(format) {
  switch (format) {
    case FORMATS.REEL:
    case FORMATS.STORY:
      return {
        day0: DAY0_JOBS,
        day1: [JOBS.IG_STORY, JOBS.FB_STORY],
        groupsEligible: true,
      };
    case FORMATS.CAROUSEL:
      return {
        day0: [JOBS.IG_CAROUSEL, JOBS.FB_ALBUM, JOBS.LI_CAROUSEL],
        day1: [],
        groupsEligible: false,
      };
    case FORMATS.SINGLE_IMAGE:
      return {
        day0: [JOBS.IG_IMAGE, JOBS.FB_IMAGE],
        day1: [],
        groupsEligible: false,
      };
    case FORMATS.YOUTUBE_LONG:
      return { day0: [JOBS.YT_LONG], day1: [], groupsEligible: false };
    case FORMATS.LINKEDIN_ARTICLE:
      return { day0: [JOBS.LI_ARTICLE], day1: [], groupsEligible: false };
    case FORMATS.LINKEDIN_TEXT:
      return { day0: [JOBS.LI_TEXT], day1: [], groupsEligible: false };
    default:
      throw new Error(
        `jobsForFormat: unrecognized format "${format}" — no job mapping. ` +
          `Valid formats: ${Object.values(FORMATS).join(", ")}.`,
      );
  }
}

const TARGET_PLATFORMS = Object.freeze(["ig", "fb", "linkedin", "youtube"]);
const TARGET_PLATFORM_SET = new Set(TARGET_PLATFORMS);

function normalizeTargetPlatforms(value) {
  if (value == null) return null;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(
      "Invalid target_platforms — expected a non-empty array of ig, fb, linkedin, youtube",
    );
  }

  const seen = new Set();
  const normalized = [];
  for (const target of value) {
    if (typeof target !== "string" || !TARGET_PLATFORM_SET.has(target)) {
      throw new Error(
        `Invalid target_platforms entry "${String(target)}" — supported values: ${TARGET_PLATFORMS.join(", ")}`,
      );
    }
    if (seen.has(target)) {
      throw new Error(`Invalid target_platforms — duplicate target "${target}"`);
    }
    seen.add(target);
    normalized.push(target);
  }
  return normalized;
}

function platformForJob(jobType) {
  switch (jobType) {
    case JOBS.IG_REEL:
    case JOBS.IG_STORY:
    case JOBS.IG_CAROUSEL:
    case JOBS.IG_IMAGE:
      return "ig";
    case JOBS.FB_REEL:
    case JOBS.FB_STORY:
    case JOBS.FB_ALBUM:
    case JOBS.FB_IMAGE:
    case JOBS.FB_GROUP:
      return "fb";
    case JOBS.LINKEDIN:
    case JOBS.LI_TEXT:
    case JOBS.LI_IMAGE:
    case JOBS.LI_ARTICLE:
    case JOBS.LI_CAROUSEL:
      return "linkedin";
    case JOBS.YOUTUBE:
    case JOBS.YT_LONG:
      return "youtube";
    default:
      return null;
  }
}

// Only Meta credentials can be set per account. LinkedIn and YouTube have one login each, so a
// piece for another account could end up on the wrong page. This is a list of what is allowed:
// a new platform is refused for custom accounts until it can look up credentials per account.
const ACCOUNT_SCOPED_PLATFORMS = Object.freeze(["ig", "fb"]);
const ACCOUNT_SCOPED_PLATFORM_SET = new Set(ACCOUNT_SCOPED_PLATFORMS);

function assertAccountJobsUseScopedCredentials(accountKey, jobTypes) {
  const normalized = normalizeAccountKey(accountKey);
  if (normalized === DEFAULT_ACCOUNT_KEY) return normalized;

  if (!Array.isArray(jobTypes)) {
    throw new Error("Custom account posting jobs must be provided as an array");
  }

  const unsupported = [
    ...new Set(
      jobTypes.filter((jobType) => {
        const platform = platformForJob(jobType);
        return !platform || !ACCOUNT_SCOPED_PLATFORM_SET.has(platform);
      }),
    ),
  ];
  if (unsupported.length > 0) {
    const error = new Error(
      `Non-default account_key "${normalized}" cannot use singleton/global ` +
        `credentials for job(s): ${unsupported.join(", ")}. ` +
        `Account-scoped posting currently supports only ${ACCOUNT_SCOPED_PLATFORMS.join(", ")}.`,
    );
    error.code = "ACCOUNT_CREDENTIAL_SCOPE_UNSUPPORTED";
    throw error;
  }
  return normalized;
}

// Narrows a format's posts to the piece's `target_platforms`. Without that field the format's
// normal plan applies. STORY changes meaning here: with explicit targets it posts only stories,
// on the first day.
function jobsForPostingProfile(format, targetPlatforms) {
  if (targetPlatforms == null) return jobsForFormat(format);

  const targets = normalizeTargetPlatforms(targetPlatforms);
  const requested = new Set(targets);
  const defaultSpec = jobsForFormat(format);
  const source =
    format === FORMATS.STORY
      ? { day0: [JOBS.IG_STORY, JOBS.FB_STORY], day1: [], groupsEligible: false }
      : defaultSpec;
  const available = new Set([...source.day0, ...source.day1].map(platformForJob).filter(Boolean));
  const incompatible = targets.filter((target) => !available.has(target));
  if (incompatible.length > 0) {
    throw new Error(
      `target_platforms ${incompatible.join(", ")} incompatible with format ${format}`,
    );
  }

  return {
    day0: source.day0.filter((jobType) => requested.has(platformForJob(jobType))),
    day1: source.day1.filter((jobType) => requested.has(platformForJob(jobType))),
    groupsEligible: source.groupsEligible && requested.has("fb"),
  };
}

function delayUntil(targetDate) {
  return Math.max(0, targetDate.getTime() - Date.now());
}

// When a piece should go out. A schedule passed by the caller wins; otherwise the piece's own
// `post_at` applies. A date in the past means "now". An unreadable date is reported as
// `invalidPostAt`, so the caller can warn and post now instead of blocking the piece.
function effectivePostSchedule(explicitOverride, postAt) {
  if (explicitOverride != null) return { schedule: explicitOverride, invalidPostAt: false };
  if (postAt == null || postAt === "") return { schedule: null, invalidPostAt: false };
  const parsed = new Date(postAt);
  if (isNaN(parsed.getTime())) return { schedule: null, invalidPostAt: true };
  return { schedule: postAt, invalidPostAt: false };
}

module.exports = {
  QUEUE_NAME,
  JOBS,
  LOG_KEY,
  DAY0_JOBS,
  FORMATS,
  getFormat,
  jobsForFormat,
  TARGET_PLATFORMS,
  normalizeTargetPlatforms,
  platformForJob,
  ACCOUNT_SCOPED_PLATFORMS,
  assertAccountJobsUseScopedCredentials,
  jobsForPostingProfile,
  delayUntil,
  effectivePostSchedule,
};
