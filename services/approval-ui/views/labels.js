// Names and icons for formats and platforms, and which platforms a piece targets.

const { LOG_KEY, getFormat, jobsForFormat } = require("@contentstudio/shared");

const FORMAT_LABEL = {
  REEL: "Reel",
  STORY: "Story",
  CAROUSEL: "Carousel",
  SINGLE_IMAGE: "Image",
  YOUTUBE_LONG: "YT Long",
  LINKEDIN_TEXT: "LI Text",
  LINKEDIN_ARTICLE: "LI Article",
};

const FORMAT_ICON = {
  REEL: "🎬",
  STORY: "📖",
  CAROUSEL: "🖼",
  SINGLE_IMAGE: "🖼",
  YOUTUBE_LONG: "▶",
  LINKEDIN_TEXT: "💬",
  LINKEDIN_ARTICLE: "📄",
};

// Keyed by the platform's name in publish_log.json.
const PLATFORM = {
  instagram_reel: { label: "IG Reel", icon: "📸" },
  instagram_story: { label: "IG Story", icon: "🔄" },
  instagram_image: { label: "IG Image", icon: "🖼" },
  instagram_carousel: { label: "IG Carousel", icon: "🖼" },
  facebook_reel: { label: "FB Reel", icon: "👍" },
  facebook_story: { label: "FB Story", icon: "🔄" },
  facebook_image: { label: "FB Image", icon: "🖼" },
  facebook_album: { label: "FB Album", icon: "📁" },
  youtube: { label: "YT", icon: "▶️" },
  youtube_long: { label: "YT Long", icon: "▶️" },
  linkedin: { label: "LI", icon: "💼" },
  linkedin_text: { label: "LI Text", icon: "💼" },
  linkedin_image: { label: "LI Image", icon: "💼" },
  linkedin_article: { label: "LI Article", icon: "💼" },
  linkedin_carousel: { label: "LI Carousel", icon: "🖼" },
};

const platformLabel = (logKey) => PLATFORM[logKey]?.label || logKey;

function formatOf(metadata) {
  try {
    return getFormat(metadata);
  } catch {
    return "REEL";
  }
}

// The platforms a piece can be posted to, from the same jobsForFormat() table the
// queue uses, so the dashboard cannot offer a target that will never be posted.
function platformsFor(metadata) {
  let spec;
  try {
    spec = jobsForFormat(getFormat(metadata));
  } catch {
    spec = jobsForFormat("REEL"); // unknown format: show the default video targets
  }
  return [...spec.day0, ...spec.day1].map((jobType) => {
    const logKey = LOG_KEY[jobType];
    return { jobType, logKey, label: platformLabel(logKey), icon: PLATFORM[logKey]?.icon || "•" };
  });
}

// The preview tabs a piece needs: "instagram", "facebook", "linkedin", "youtube".
function previewPlatformsFor(metadata) {
  return [...new Set(platformsFor(metadata).map(({ logKey }) => logKey.split("_")[0]))];
}

module.exports = {
  FORMAT_ICON,
  FORMAT_LABEL,
  formatOf,
  platformLabel,
  platformsFor,
  previewPlatformsFor,
};
