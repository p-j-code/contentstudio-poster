const test = require("node:test");
const assert = require("node:assert/strict");
const {
  FORMATS,
  JOBS,
  delayUntil,
  effectivePostSchedule,
  getFormat,
  jobsForFormat,
  jobsForPostingProfile,
  normalizeTargetPlatforms,
} = require("./index");

const VIDEO_PLAN = {
  day0: ["ig_reel", "fb_reel", "linkedin", "youtube"],
  day1: ["ig_story", "fb_story"],
  groupsEligible: true,
};
const plan = (...day0) => ({ day0, day1: [], groupsEligible: false });

test("each format has its own posts", () => {
  const plans = {
    REEL: VIDEO_PLAN,
    STORY: VIDEO_PLAN,
    CAROUSEL: plan("ig_carousel", "fb_album", "li_carousel"),
    SINGLE_IMAGE: plan("ig_image", "fb_image"),
    YOUTUBE_LONG: plan("yt_long"),
    LINKEDIN_ARTICLE: plan("li_article"),
    LINKEDIN_TEXT: plan("li_text"),
  };
  assert.deepEqual(Object.keys(plans).sort(), Object.values(FORMATS).sort());
  for (const [format, expected] of Object.entries(plans)) {
    assert.deepEqual(jobsForFormat(format), expected, format);
  }
});

test("a piece without a format is a reel", () => {
  for (const metadata of [undefined, null, {}, { format: "" }]) {
    assert.equal(getFormat(metadata), "REEL");
  }
});

test("an unknown format is refused by name", () => {
  assert.equal(getFormat({ format: "HOLOGRAM" }), "HOLOGRAM");
  assert.throws(() => jobsForFormat("HOLOGRAM"), /unrecognized format "HOLOGRAM"/);
});

test("without target platforms a piece gets every post of its format", () => {
  for (const format of Object.values(FORMATS)) {
    assert.deepEqual(jobsForPostingProfile(format, null), jobsForFormat(format));
  }
});

test("target platforms limit the posts", () => {
  assert.deepEqual(jobsForPostingProfile("REEL", ["ig"]), {
    day0: [JOBS.IG_REEL],
    day1: [JOBS.IG_STORY],
    groupsEligible: false,
  });
  assert.deepEqual(jobsForPostingProfile("REEL", ["fb", "youtube"]), {
    day0: [JOBS.FB_REEL, JOBS.YOUTUBE],
    day1: [JOBS.FB_STORY],
    groupsEligible: true,
  });
});

test("a story with target platforms is only posted as a story, on the first day", () => {
  assert.deepEqual(jobsForPostingProfile("STORY", ["ig", "fb"]), plan("ig_story", "fb_story"));
});

test("target platforms that make no sense are refused", () => {
  assert.throws(() => normalizeTargetPlatforms([]), /non-empty array/);
  assert.throws(() => normalizeTargetPlatforms("ig"), /non-empty array/);
  assert.throws(() => normalizeTargetPlatforms(["instagram"]), /supported values/);
  assert.throws(() => normalizeTargetPlatforms(["ig", "ig"]), /duplicate/);
  assert.throws(
    () => jobsForPostingProfile("STORY", ["linkedin"]),
    /incompatible with format STORY/,
  );
  assert.throws(() => jobsForPostingProfile("CAROUSEL", ["youtube"]), /incompatible with format/);
});

test("a chosen time wins over the time in the metadata", () => {
  const chosen = "2026-01-15T10:00:00+05:30";
  const postAt = "2026-01-16T10:00:00+05:30";
  assert.deepEqual(effectivePostSchedule(chosen, postAt), {
    schedule: chosen,
    invalidPostAt: false,
  });
  assert.deepEqual(effectivePostSchedule(null, postAt), { schedule: postAt, invalidPostAt: false });
  assert.deepEqual(effectivePostSchedule(null, ""), { schedule: null, invalidPostAt: false });
});

test("an unreadable time in the metadata is reported and does not hold the piece back", () => {
  assert.deepEqual(effectivePostSchedule(null, "tomorrow-ish"), {
    schedule: null,
    invalidPostAt: true,
  });
});

test("a time in the past means now", () => {
  assert.equal(delayUntil(new Date("2020-01-01T00:00:00Z")), 0);
});
