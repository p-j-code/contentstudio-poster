const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// enqueue.js talks to a queue made here instead of BullMQ and Redis.
let queue;
require.cache[require.resolve("bullmq")] = {
  exports: {
    Queue: function FakeQueue() {
      return queue;
    },
  },
};
const { closeQueue, enqueueFolder, enqueueSelective, reEnqueueFailed } = require("./enqueue");
const { JOBS, readPublishLog, writePublishLog } = require("./index");

// Like the real queue, it keeps one job per id. `existing` maps ids to the state of jobs that are
// already there.
function useQueue(t, existing = {}) {
  const jobs = new Map(Object.entries(existing).map(([id, state]) => [id, { state }]));
  queue = {
    jobs,
    added: [],
    async getJob(id) {
      const job = jobs.get(id);
      if (!job) return null;
      return {
        failedReason: job.failedReason,
        getState: async () => {
          if (job.state === "unreadable") throw new Error("no answer");
          return job.state;
        },
        remove: async () => {
          if (job.locked) throw new Error("job is locked");
          jobs.delete(id);
        },
      };
    },
    async addBulk(batch) {
      for (const job of batch) jobs.set(job.opts.jobId, { state: "waiting" });
      queue.added.push(...batch);
    },
    async close() {},
  };
  t.after(closeQueue);
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  return queue;
}

function makePiece(t, { log, name = "piece", ...metadata } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poster-enqueue-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, name);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "video.mp4"), "video");
  fs.writeFileSync(
    path.join(folder, "_metadata.json"),
    JSON.stringify({ id: "p1", title: "Bread storage", ...metadata }),
  );
  if (log) writePublishLog(folder, log);
  return folder;
}

const addedIds = () => queue.added.map((job) => job.opts.jobId);
const posted = (id) => ({ posted_at: "2026-01-15T10:00:00.000Z", id });
const failed = { permanent: true, error: "blocked" };
const handoff = (operation, published) => ({
  version: 1,
  id: "handoff-1",
  status: "commit_unknown",
  operation,
  rollback_log: { status: "complete", published },
});

// ── First post ────────────────────────────────────────────────────────────────

test("a video is queued for every platform, with stories a day later", async (t) => {
  useQueue(t);
  const folder = makePiece(t);
  const result = await enqueueFolder(folder);
  assert.equal(result.jobCount, 6);
  assert.deepEqual(addedIds(), [
    "p1::ig_reel",
    "p1::fb_reel",
    "p1::linkedin",
    "p1::youtube",
    "p1::ig_story",
    "p1::fb_story",
  ]);
  const hours = queue.added.map((job) => Math.round(job.opts.delay / 3_600_000));
  assert.deepEqual(hours, [0, 0, 0, 0, 24, 24]);
  const log = readPublishLog(folder);
  assert.equal(log.status, "queued");
  assert.deepEqual(log.target_jobs, ["instagram_reel", "facebook_reel", "linkedin", "youtube"]);
});

test("queueing a piece twice adds its jobs once", async (t) => {
  useQueue(t);
  const folder = makePiece(t);
  await enqueueFolder(folder);
  const second = await enqueueFolder(folder);
  assert.deepEqual(second.newJobIds, []);
  assert.equal(queue.added.length, 6);
});

test("the brand, the account and the target platforms shape the jobs", async (t) => {
  useQueue(t);
  const folder = makePiece(t, {
    name: "acme__bread",
    format: "STORY",
    account_key: "acme-recipes",
    target_platforms: ["ig"],
  });
  await enqueueFolder(folder);
  assert.deepEqual(addedIds(), ["acme::acme-recipes::p1::ig_story"]);
  assert.equal(queue.added[0].data.accountKey, "acme-recipes");
  assert.ok(queue.added[0].opts.delay < 1000, "a story with explicit targets is posted right away");
  const log = readPublishLog(folder);
  assert.equal(log.account_key, "acme-recipes");
  assert.deepEqual(log.target_jobs, ["instagram_story"]);
});

test("a piece that cannot be posted is refused before anything changes", async (t) => {
  useQueue(t);
  const log = { status: "pending_approval", published: {} };
  const cases = [
    [{ target_platforms: [] }, /target_platforms/],
    [{ format: "HOLOGRAM" }, /unrecognized format/],
    [{ id: "" }, /non-empty "id"/],
    [{ format: "SINGLE_IMAGE", media: { images: ["missing.png"] } }, /required media/],
    // LinkedIn and YouTube have one login, which belongs to the default account.
    [{ account_key: "acme-recipes" }, /credentials for job\(s\): linkedin, youtube/],
  ];
  for (const [metadata, message] of cases) {
    const folder = makePiece(t, { ...metadata, log });
    await assert.rejects(enqueueFolder(folder), message);
    assert.deepEqual(readPublishLog(folder), log);
  }
  assert.equal(queue.added.length, 0);
});

test("queueing again in the middle of posting keeps what was already posted", async (t) => {
  useQueue(t);
  const published = { instagram_reel: posted("ig-1") };
  const upload_progress = { fb_reel: { container_id: "c-1" } };
  const folder = makePiece(t, {
    log: { status: "queued", can_republish: false, published, upload_progress },
  });
  await enqueueFolder(folder);
  const log = readPublishLog(folder);
  assert.deepEqual(log.published, published);
  assert.deepEqual(log.upload_progress, upload_progress);
  assert.equal(log.is_republish, false);
});

test("posting a finished piece again starts from an empty log", async (t) => {
  useQueue(t);
  const folder = makePiece(t, {
    log: {
      can_republish: true,
      republish_count: 1,
      published: { instagram_reel: posted("ig-1") },
      upload_progress: { ig_reel: { published_id: "ig-1" } },
    },
  });
  await enqueueFolder(folder);
  const log = readPublishLog(folder);
  assert.deepEqual(log.published, {});
  assert.deepEqual(log.upload_progress, {});
  assert.equal(log.is_republish, true);
  assert.equal(log.republish_count, 2);
});

test("a running job is left alone and only the missing ones are added", async (t) => {
  useQueue(t, { "p1::ig_reel": "active", "p1::fb_reel": "completed" });
  await enqueueFolder(makePiece(t));
  assert.equal(queue.jobs.get("p1::ig_reel").state, "active");
  assert.deepEqual(addedIds(), [
    "p1::fb_reel",
    "p1::linkedin",
    "p1::youtube",
    "p1::ig_story",
    "p1::fb_story",
  ]);
});

// ── When the queue does not answer ────────────────────────────────────────────

for (const { stored, outcome } of [
  { stored: "all", outcome: "queued" },
  { stored: "none", outcome: "refused" },
  { stored: "some", outcome: "unknown" },
  { stored: "cannot tell", outcome: "unknown" },
]) {
  test(`a lost reply with ${stored} of the jobs stored counts as ${outcome}`, async (t) => {
    const { jobs, getJob } = useQueue(t);
    queue.addBulk = async (batch) => {
      const kept = { all: batch, some: batch.slice(0, 1) }[stored] || [];
      for (const job of kept) jobs.set(job.opts.jobId, { state: "waiting" });
      queue.getJob = async (id) => {
        if (stored === "cannot tell") throw new Error("still no answer");
        return getJob(id);
      };
      throw new Error("connection lost");
    };
    const result = await enqueueFolder(makePiece(t)).catch((error) => error);
    assert.equal(result.expectedJobIds.length, 6);
    assert.equal(result.confirmedAfterError === true, outcome === "queued");
    assert.equal(result.queueCommitDefinite === true, outcome === "refused");
    assert.equal(result.commitUnknown === true, outcome === "unknown");
  });
}

// ── Recovery after a crash ────────────────────────────────────────────────────

test("recovery does not post a completed job again", async (t) => {
  useQueue(t, { "p1::ig_reel": "completed" });
  const result = await enqueueFolder(makePiece(t), null, { recovery: true });
  assert.equal(result.newJobIds.length, 5);
  assert.equal(queue.jobs.get("p1::ig_reel").state, "completed");
});

test("recovery copies a failed job into the log once, without secrets", async (t) => {
  const published = {
    facebook_reel: posted("fb-1"),
    linkedin: posted("li-1"),
    youtube: posted("yt-1"),
  };
  useQueue(t, {
    "p1::ig_reel": "failed",
    "p1::fb_reel": "completed",
    "p1::linkedin": "completed",
    "p1::youtube": "completed",
    "p1::ig_story": "completed",
    "p1::fb_story": "completed",
  });
  queue.jobs.get("p1::ig_reel").failedReason = "refused access_token=very-secret";
  const folder = makePiece(t, {
    log: { status: "queued", queue_handoff: handoff("fresh", {}), published },
  });

  for (const attempt of [1, 2]) {
    const result = await enqueueFolder(folder, null, { recovery: true });
    assert.equal(result.projectedCompletion.allResolved, true, `attempt ${attempt}`);
    const log = readPublishLog(folder);
    assert.equal(log.published.instagram_reel.permanent, true);
    assert.equal(log.errors.length, 1);
    assert.match(log.errors[0].error, /access_token=\[REDACTED\]/);
  }
  assert.equal(queue.added.length, 0);
});

test("recovery waits when the state of a job cannot be read", async (t) => {
  useQueue(t, { "p1::ig_reel": "unreadable" });
  await assert.rejects(
    enqueueFolder(makePiece(t), null, { recovery: true }),
    (error) => error.commitUnknown === true && error.code === "QUEUE_COMMIT_UNKNOWN",
  );
  assert.equal(queue.added.length, 0);
});

test("recovery of a retry does nothing when the platform has a newer result", async (t) => {
  useQueue(t);
  const folder = makePiece(t, {
    log: {
      status: "queued",
      target_jobs: ["instagram_reel"],
      queue_handoff: handoff("retry_failed", { instagram_reel: failed }),
      published: { instagram_reel: posted("ig-2") },
    },
  });
  const result = await reEnqueueFailed(folder, { recovery: true, jobTypes: [JOBS.IG_REEL] });
  assert.equal(result.jobCount, 0);
  assert.equal(result.projectedCompletion.allResolved, true);
  assert.equal(readPublishLog(folder).published.instagram_reel.id, "ig-2");
});

test("recovery of a retry goes ahead when the result is still the old failure", async (t) => {
  useQueue(t);
  const folder = makePiece(t, {
    log: {
      status: "complete",
      target_jobs: ["instagram_reel"],
      queue_handoff: handoff("retry_failed", { instagram_reel: failed }),
      published: { instagram_reel: failed },
    },
  });
  await reEnqueueFailed(folder, { recovery: true, jobTypes: [JOBS.IG_REEL] });
  assert.deepEqual(addedIds(), ["p1::ig_reel::retry"]);
});

test("recovery of a hand-picked post keeps a newer result", async (t) => {
  useQueue(t);
  const folder = makePiece(t, {
    log: {
      status: "queued",
      target_jobs: ["instagram_reel"],
      queue_handoff: handoff("selective", { instagram_reel: posted("ig-1") }),
      published: { instagram_reel: posted("ig-2") },
    },
  });
  const result = await enqueueSelective(folder, [JOBS.IG_REEL], [], { recovery: true });
  assert.equal(result.jobCount, 0);
  assert.equal(readPublishLog(folder).published.instagram_reel.id, "ig-2");
});

// ── Retries and hand-picked posts ─────────────────────────────────────────────

const pieceWithFailure = (t, log = {}) =>
  makePiece(t, {
    log: {
      target_jobs: ["instagram_reel", "facebook_reel"],
      published: { instagram_reel: failed, facebook_reel: posted("fb-1") },
      ...log,
    },
  });

test("a retry queues only what failed and replaces the finished job of an earlier retry", async (t) => {
  useQueue(t, { "p1::ig_reel::retry": "failed" });
  const folder = pieceWithFailure(t);
  const result = await reEnqueueFailed(folder);
  assert.equal(result.jobCount, 1);
  assert.deepEqual(addedIds(), ["p1::ig_reel::retry"]);
  const { published } = readPublishLog(folder);
  assert.equal(published.instagram_reel.retrying, true);
  assert.deepEqual(published.facebook_reel, posted("fb-1"));
});

test("a retry does not add a second job when the first one cannot be removed", async (t) => {
  useQueue(t, { "p1::ig_reel::retry": "failed" });
  queue.jobs.get("p1::ig_reel::retry").locked = true;
  const result = await reEnqueueFailed(pieceWithFailure(t));
  assert.equal(result.jobCount, 1);
  assert.deepEqual(result.newJobIds, []);
  assert.equal(queue.added.length, 0);
});

test("a retry that the queue refuses leaves the log as it was", async (t) => {
  useQueue(t);
  queue.addBulk = async () => {
    throw new Error("connection lost");
  };
  const folder = pieceWithFailure(t);
  await assert.rejects(reEnqueueFailed(folder), /connection lost/);
  assert.deepEqual(readPublishLog(folder).published.instagram_reel, failed);
});

test("a retry uses the account of the first post, not a later change in the metadata", async (t) => {
  useQueue(t);
  const folder = makePiece(t, {
    account_key: "acme-offers",
    log: {
      account_key: "acme-recipes",
      target_platforms: ["ig"],
      target_jobs: ["instagram_reel"],
      published: { instagram_reel: failed },
    },
  });
  await reEnqueueFailed(folder);
  assert.deepEqual(addedIds(), ["acme-recipes::p1::ig_reel::retry"]);
  assert.equal(queue.added[0].data.accountKey, "acme-recipes");
});

test("hand-picked platforms are queued with their own ids", async (t) => {
  useQueue(t, { "p1::ig_reel::selective": "completed" });
  await enqueueSelective(pieceWithFailure(t), [JOBS.IG_REEL, JOBS.YOUTUBE]);
  assert.deepEqual(addedIds(), ["p1::ig_reel::selective", "p1::youtube::selective"]);
});

test("another account never posts through the shared LinkedIn or YouTube login", async (t) => {
  useQueue(t);
  const log = {
    account_key: "acme-recipes",
    target_jobs: ["instagram_reel", "linkedin", "youtube"],
    published: { youtube: failed },
  };
  const folder = makePiece(t, { log });
  await assert.rejects(reEnqueueFailed(folder), /credentials for job\(s\): youtube/);
  await assert.rejects(enqueueSelective(folder, [JOBS.LINKEDIN]), /job\(s\): linkedin/);
  assert.deepEqual(readPublishLog(folder), log);
  assert.equal(queue.added.length, 0);
});

test("a hand-picked platform must be one of the piece's target platforms", async (t) => {
  useQueue(t);
  const folder = pieceWithFailure(t, { target_platforms: ["ig"] });
  await assert.rejects(
    enqueueSelective(folder, [JOBS.FB_REEL]),
    /outside explicit target_platforms/,
  );
});

test("Facebook groups are refused unless they are switched on", async (t) => {
  useQueue(t);
  t.after(() => delete process.env.FB_GROUP_POSTING_ENABLED);
  const folder = pieceWithFailure(t);
  await assert.rejects(enqueueSelective(folder, [], ["g1"]), /Facebook groups is off/);
  process.env.FB_GROUP_POSTING_ENABLED = "true";
  await enqueueSelective(folder, [], ["g1"]);
  assert.deepEqual(addedIds(), ["p1::fb_group::g1::selective"]);
});
