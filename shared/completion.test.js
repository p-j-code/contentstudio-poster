const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  JOBS,
  STATES,
  getTargetJobs,
  isResolved,
  misplacedExpectedState,
  readPublishLog,
  recordJobOutcome,
  strandedInPending,
  stuckInProgress,
  summarizeCompletion,
  updatePublishLog,
  writePublishLog,
} = require("./index");

const DEFAULT_TARGETS = ["instagram_reel", "facebook_reel", "linkedin", "youtube"];
const TARGETS = ["instagram_reel", "facebook_reel"];
const posted = { posted_at: "2026-01-15T10:00:00.000Z" };
const failed = { failed_at: "2026-01-15T10:05:00.000Z", error: "blocked", permanent: true };
const retrying = { retrying: true, queued_at: "2026-01-15T10:00:00.000Z" };

const logWith = (instagram_reel, facebook_reel) => ({
  target_jobs: TARGETS,
  published: { instagram_reel, facebook_reel },
});

function temporaryPiece(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poster-completion-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a log without targets waits for the four posts of a standard video", () => {
  for (const log of [undefined, null, {}, { target_jobs: [] }, { target_jobs: "youtube" }]) {
    assert.deepEqual(getTargetJobs(log), DEFAULT_TARGETS);
  }
  assert.deepEqual(getTargetJobs({ target_jobs: TARGETS }), TARGETS);
});

test("a platform is done when it posted or failed for good", () => {
  assert.equal(isResolved(posted), true);
  assert.equal(isResolved(failed), true);
  for (const entry of [undefined, null, retrying, { queued_at: "x" }, { error: "timeout" }]) {
    assert.equal(isResolved(entry), false);
  }
});

test("only the targets of a piece decide whether it is finished", () => {
  const log = logWith(posted, posted);
  log.published.youtube = failed;
  log.published.instagram_story = retrying;
  const { allResolved, anyRetrying, successCount, failCount } = summarizeCompletion(log);
  assert.deepEqual(
    { allResolved, anyRetrying, successCount, failCount },
    { allResolved: true, anyRetrying: false, successCount: 2, failCount: 0 },
  );
});

test("the state folder follows from the results", () => {
  assert.equal(misplacedExpectedState(logWith(posted, posted)), STATES.PUBLISHED);
  assert.equal(misplacedExpectedState(logWith(posted, failed)), STATES.PUBLISHED);
  assert.equal(misplacedExpectedState(logWith(failed, failed)), STATES.FAILED);
  assert.equal(misplacedExpectedState(logWith(posted, retrying)), STATES.IN_PROGRESS);
  assert.equal(misplacedExpectedState(logWith(retrying, retrying)), STATES.IN_PROGRESS);
});

test("a permanent failure is recorded next to the other results", () => {
  const log = { published: { instagram_reel: posted } };
  assert.equal(recordJobOutcome(log, JOBS.IG_STORY, "blocked"), log);
  assert.deepEqual(log.published.instagram_reel, posted);
  const { failed_at, ...entry } = log.published.instagram_story;
  assert.ok(failed_at);
  assert.deepEqual(entry, { error: "blocked", permanent: true });
});

test("a failed group post is not recorded as a platform", () => {
  assert.deepEqual(recordJobOutcome({ published: {} }, JOBS.FB_GROUP, "x").published, {});
});

test("a piece can be republished once every target is done", (t) => {
  const dir = temporaryPiece(t);
  for (const [index, platform] of DEFAULT_TARGETS.entries()) {
    updatePublishLog(dir, platform, { url: `https://example.com/${platform}` });
    assert.equal(readPublishLog(dir).can_republish, index === DEFAULT_TARGETS.length - 1);
  }
});

test("a permanent failure does not keep a piece from being finished", (t) => {
  const dir = temporaryPiece(t);
  writePublishLog(dir, { ...logWith(failed, undefined), can_republish: false });
  updatePublishLog(dir, "linkedin", { url: "https://example.com/not-a-target" });
  assert.equal(readPublishLog(dir).can_republish, false);
  updatePublishLog(dir, "facebook_reel", { url: "https://example.com/facebook" });
  assert.equal(readPublishLog(dir).can_republish, true);
  assert.deepEqual(readPublishLog(dir).target_jobs, TARGETS);
});

// ── Stuck pieces ──────────────────────────────────────────────────────────────

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-01-20T12:00:00.000Z");
const hoursAgo = (hours) => new Date(NOW - hours * HOUR).toISOString();

const inProgress = (hours, extra) => ({
  target_jobs: TARGETS,
  published: { instagram_reel: { posted_at: hoursAgo(hours) } },
  state_history: [{ from: "PENDING", to: "IN_PROGRESS", at: hoursAgo(hours) }],
  ...extra,
});

test("a piece in progress without news for hours is reported", () => {
  const stuck = stuckInProgress(inProgress(48), NOW);
  assert.deepEqual(stuck, { ageMs: 48 * HOUR, unresolved: ["facebook_reel"] });
});

test("a piece that something still works on is not stuck", () => {
  const published = { instagram_reel: posted, facebook_reel: retrying };
  const working = {
    recent: inProgress(1),
    retrying: inProgress(48, { published }),
    finished: inProgress(48, { published: { instagram_reel: posted, facebook_reel: failed } }),
    scheduled: inProgress(48, { scheduled_for: new Date(NOW + HOUR).toISOString() }),
    "in handoff": inProgress(48, { queue_handoff: { version: 1, status: "claimed" } }),
    "without dates": { target_jobs: TARGETS, published: {} },
    missing: null,
  };
  for (const [name, log] of Object.entries(working)) {
    assert.equal(stuckInProgress(log, NOW), null, name);
  }
});

test("a queued piece that never left PENDING is reported", () => {
  const waiting = (hours, extra) => ({
    status: "queued",
    published: {},
    state_history: [{ from: null, to: "PENDING", at: hoursAgo(hours) }],
    ...extra,
  });
  assert.deepEqual(strandedInPending(waiting(48), NOW), { ageMs: 48 * HOUR });
  assert.equal(strandedInPending(waiting(1), NOW), null, "too recent");
  assert.equal(strandedInPending(waiting(48, { status: "pending_approval" }), NOW), null);
  // Opening these again could post them twice.
  for (const entry of [posted, failed]) {
    assert.equal(strandedInPending(waiting(48, { published: { linkedin: entry } }), NOW), null);
  }
});

test("a piece that is being handed to the queue belongs in progress", () => {
  const log = {
    status: "pending_approval",
    published: {},
    queue_handoff: { version: 1, status: "claimed" },
  };
  assert.equal(misplacedExpectedState(log), STATES.IN_PROGRESS);
});
