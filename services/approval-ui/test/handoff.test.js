// The handoff between the content folder and the queue. See ../lib/handoff.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { ROOT, removePiece, seed } = require("./helpers");
const shared = require("@contentstudio/shared");
const {
  movePendingToInProgressAndEnqueue,
  moveStateToInProgressAndEnqueue,
  reconcileQueueHandoffs,
} = require("../lib/handoff");

const seedPending = (folderName, log) => seed("PENDING", folderName, { log });

test("approval moves the piece first and restores the original log when queueing fails", async () => {
  const folderName = "rollback-piece";
  const original = {
    status: "pending_approval",
    piece_id: folderName,
    published: { instagram: { error: "old" } },
    custom_keep: "yes",
  };
  seedPending(folderName, original);
  let observedPath;
  await assert.rejects(
    movePendingToInProgressAndEnqueue(folderName, {
      scheduleOverride: "2030-01-01T00:00:00.000Z",
      enqueueFn: async (inProgressPath) => {
        observedPath = inProgressPath;
        assert.equal(path.basename(path.dirname(inProgressPath)), "IN_PROGRESS");
        shared.writePublishLog(inProgressPath, {
          ...shared.readPublishLog(inProgressPath),
          status: "queued",
          scheduled_for: "2030-01-01T00:00:00.000Z",
          target_jobs: ["instagram"],
          group_assignments: [{ group_id: "g1" }],
          auto_scheduled: true,
        });
        throw new Error("Redis unavailable before addBulk");
      },
    }),
    /Redis unavailable/,
  );
  assert.ok(observedPath);
  const pendingPath = path.join(ROOT, "PENDING", folderName);
  assert.equal(fs.existsSync(pendingPath), true);
  assert.equal(fs.existsSync(path.join(ROOT, "IN_PROGRESS", folderName)), false);
  const restored = shared.readPublishLog(pendingPath);
  assert.equal(restored.status, "pending_approval");
  assert.equal(restored.custom_keep, "yes");
  assert.deepEqual(restored.published, original.published);
  assert.equal("scheduled_for" in restored, false);
  assert.equal("target_jobs" in restored, false);
  assert.equal("group_assignments" in restored, false);
  assert.equal("auto_scheduled" in restored, false);
  assert.equal(restored.state_history.at(-1).to, "PENDING");
});

test("a double click cannot queue a piece twice", async () => {
  const folderName = "double-submit-piece";
  seedPending(folderName);
  let release;
  const first = movePendingToInProgressAndEnqueue(folderName, {
    enqueueFn: () =>
      new Promise((resolve) => {
        release = () => resolve({ jobCount: 1 });
      }),
  });
  assert.equal(shared.currentStateOf(folderName), "IN_PROGRESS");
  await assert.rejects(
    movePendingToInProgressAndEnqueue(folderName, {
      enqueueFn: async () => ({ jobCount: 1 }),
    }),
    (error) => error.status === 409,
  );
  release();
  await first;
  assert.equal(shared.currentStateOf(folderName), "IN_PROGRESS");
});

test("a failed retry puts a published piece back exactly as it was", async () => {
  const folderName = "retry-marker-first-piece";
  const original = {
    status: "complete",
    piece_id: folderName,
    custom_keep: "retry-original",
    target_jobs: ["instagram_reel"],
    published: { instagram_reel: { permanent: true, error: "old failure" } },
    can_republish: true,
  };
  seed("PUBLISHED", folderName, { log: original });

  await assert.rejects(
    moveStateToInProgressAndEnqueue(folderName, {
      expectedState: "PUBLISHED",
      reason: "retry failed platform",
      operation: "retry_failed",
      enqueueArgs: { jobTypes: ["ig_reel"] },
      enqueueOperation: async (livePath, options) => {
        assert.equal(shared.currentStateOf(folderName), "IN_PROGRESS");
        assert.equal(path.basename(path.dirname(livePath)), "IN_PROGRESS");
        assert.equal(options.recovery, false);
        const marker = shared.readPublishLog(livePath).queue_handoff;
        assert.equal(marker.operation, "retry_failed");
        assert.deepEqual(marker.enqueue_args.jobTypes, ["ig_reel"]);
        shared.updatePublishLogAtomic(livePath, (log) => ({
          ...log,
          status: "queued",
          published: { instagram_reel: { retrying: true } },
        }));
        throw new Error("definite Redis rejection");
      },
    }),
    /definite Redis rejection/,
  );

  assert.equal(shared.currentStateOf(folderName), "PUBLISHED");
  const restored = shared.readPublishLog(path.join(ROOT, "PUBLISHED", folderName));
  assert.equal(restored.custom_keep, "retry-original");
  assert.equal(restored.published.instagram_reel.permanent, true);
  assert.equal(restored.published.instagram_reel.retrying, undefined);
  assert.equal(restored.queue_handoff, undefined);
  removePiece("PUBLISHED", folderName);
});

test("recovery repeats the same platform selection", async () => {
  const folderName = "selective-marker-recovery-piece";
  seed("PUBLISHED", folderName, {
    log: {
      status: "complete",
      piece_id: folderName,
      target_jobs: ["instagram_reel"],
      published: { instagram_reel: { posted_at: "2026-08-11T10:00:00.000Z" } },
      can_republish: true,
    },
  });
  const ambiguous = new Error("Redis response lost");
  ambiguous.commitUnknown = true;
  ambiguous.expectedJobIds = ["selective-job"];
  ambiguous.newJobIds = ["selective-job"];

  await assert.rejects(
    moveStateToInProgressAndEnqueue(folderName, {
      expectedState: "PUBLISHED",
      reason: "selective post",
      operation: "selective",
      enqueueArgs: { jobTypes: ["ig_reel"], groupIds: ["group-1"] },
      enqueueOperation: async () => {
        throw ambiguous;
      },
    }),
    (error) => error.commitUnknown === true,
  );
  assert.equal(shared.currentStateOf(folderName), "IN_PROGRESS");
  let log = shared.readPublishLog(path.join(ROOT, "IN_PROGRESS", folderName));
  assert.equal(log.queue_handoff.status, "commit_unknown");
  assert.equal(log.queue_handoff.source_state, "PUBLISHED");
  assert.equal(log.queue_handoff.operation, "selective");
  assert.deepEqual(log.queue_handoff.enqueue_args, {
    jobTypes: ["ig_reel"],
    groupIds: ["group-1"],
  });

  const reconciled = await reconcileQueueHandoffs({
    enqueueFn: async (livePath, schedule, options) => {
      assert.equal(path.basename(livePath), folderName);
      assert.equal(options.recovery, true);
      assert.equal(options.marker.operation, "selective");
      assert.deepEqual(options.marker.enqueue_args.groupIds, ["group-1"]);
      return {
        jobCount: 1,
        expectedJobIds: ["selective-job"],
        newJobIds: [],
      };
    },
  });
  assert.equal(reconciled.committed, 1);
  log = shared.readPublishLog(path.join(ROOT, "IN_PROGRESS", folderName));
  assert.equal(log.queue_handoff.status, "committed");
  removePiece("IN_PROGRESS", folderName);
});

test("an unknown queue result stays IN_PROGRESS until reconciliation confirms it", async () => {
  const folderName = "ambiguous-handoff-piece";
  seedPending(folderName, {
    status: "pending_approval",
    piece_id: folderName,
    custom_keep: "original",
    published: {},
  });
  const ambiguous = new Error("Redis reply lost");
  ambiguous.commitUnknown = true;
  ambiguous.expectedJobIds = ["job-a", "job-b"];
  ambiguous.newJobIds = ["job-a", "job-b"];

  await assert.rejects(
    movePendingToInProgressAndEnqueue(folderName, {
      enqueueFn: async () => {
        throw ambiguous;
      },
    }),
    (error) => error.commitUnknown === true && error.status === 503,
  );
  assert.equal(shared.currentStateOf(folderName), "IN_PROGRESS");
  let log = shared.readPublishLog(path.join(ROOT, "IN_PROGRESS", folderName));
  assert.equal(log.queue_handoff.status, "commit_unknown");
  assert.equal(log.queue_handoff.rollback_log.custom_keep, "original");

  // A piece without a marker must never be picked up by recovery.
  const unmarkedName = "unmarked-progress";
  const unmarkedPath = path.join(ROOT, "IN_PROGRESS", unmarkedName);
  fs.mkdirSync(unmarkedPath, { recursive: true });
  fs.writeFileSync(
    path.join(unmarkedPath, "publish_log.json"),
    JSON.stringify({ status: "queued", piece_id: unmarkedName }),
  );
  const invoked = [];
  const reconciled = await reconcileQueueHandoffs({
    enqueueFn: async (folderPath, schedule, options) => {
      invoked.push(path.basename(folderPath));
      assert.equal(options.recovery, true);
      return {
        jobCount: 2,
        expectedJobIds: ["job-a", "job-b"],
        newJobIds: [],
      };
    },
  });
  assert.deepEqual(invoked, [folderName]);
  assert.equal(reconciled.scanned, 1);
  assert.equal(reconciled.committed, 1);
  assert.equal(shared.currentStateOf(unmarkedName), "IN_PROGRESS");
  log = shared.readPublishLog(path.join(ROOT, "IN_PROGRESS", folderName));
  assert.equal(log.queue_handoff.status, "committed");
  assert.equal("rollback_log" in log.queue_handoff, false);
});

test("queued jobs are never rolled back because the marker could not be updated", async () => {
  const folderName = "finalize-fault-piece";
  seedPending(folderName, { status: "pending_approval", piece_id: folderName, published: {} });
  await assert.rejects(
    movePendingToInProgressAndEnqueue(folderName, {
      enqueueFn: async (folderPath) => {
        shared.updatePublishLogAtomic(folderPath, (log) => ({
          ...log,
          queue_handoff: { ...log.queue_handoff, id: "simulated-marker-race" },
        }));
        return { jobCount: 1, expectedJobIds: ["owned-job"], newJobIds: ["owned-job"] };
      },
    }),
    (error) =>
      error.commitUnknown === true &&
      error.code === "QUEUE_HANDOFF_FINALIZE_UNKNOWN" &&
      error.status === 503,
  );
  assert.equal(shared.currentStateOf(folderName), "IN_PROGRESS");
  assert.equal(fs.existsSync(path.join(ROOT, "PENDING", folderName)), false);
  removePiece("IN_PROGRESS", folderName);
});

test("after a crash, reconciliation finishes the handoff or rolls back a definite failure", async () => {
  const commitName = "crash-after-claim";
  const rollbackName = "definite-recovery-failure";
  for (const folderName of [commitName, rollbackName]) {
    const pendingPath = seedPending(folderName, {
      status: "pending_approval",
      piece_id: folderName,
      custom_keep: folderName,
      published: {},
    });
    const prior = shared.readPublishLog(pendingPath);
    shared.transitionStateAtomic(folderName, "IN_PROGRESS", {
      expectedState: "PENDING",
      reason: "test crash claim",
      mutateLog: (current) => ({
        ...current,
        queue_handoff: {
          version: 1,
          id: `handoff-${folderName}`,
          status: "claimed",
          claimed_at: new Date().toISOString(),
          schedule_override: null,
          attempts: 0,
          rollback_log: prior,
        },
      }),
    });
  }

  const result = await reconcileQueueHandoffs({
    enqueueFn: async (folderPath) => {
      if (path.basename(folderPath) === rollbackName) {
        const error = new Error("metadata validation failed");
        error.queueCommitDefinite = true;
        throw error;
      }
      return { jobCount: 1, expectedJobIds: ["job-crash"], newJobIds: ["job-crash"] };
    },
  });
  assert.equal(result.scanned, 2);
  assert.equal(result.committed, 1);
  assert.equal(result.rolledBack, 1);
  assert.equal(shared.currentStateOf(commitName), "IN_PROGRESS");
  assert.equal(shared.currentStateOf(rollbackName), "PENDING");
  const restored = shared.readPublishLog(path.join(ROOT, "PENDING", rollbackName));
  assert.equal(restored.custom_keep, rollbackName);
  assert.equal(restored.status, "pending_approval");
  assert.equal("queue_handoff" in restored, false);
  assert.equal(restored.state_history.at(-1).to, "PENDING");
  removePiece("PENDING", rollbackName);
});

test("reconciliation finishes pieces whose jobs already ended, webhook first", async () => {
  const publishedName = "recovered-partial-success";
  const failedName = "recovered-all-failed";
  const postedAt = "2026-08-11T10:00:00.000Z";
  const fixtures = [
    {
      folderName: publishedName,
      log: {
        status: "queued",
        piece_id: publishedName,
        target_jobs: ["instagram_reel", "facebook_reel"],
        published: { instagram_reel: { posted_at: postedAt, id: "ig-ok" } },
      },
    },
    {
      folderName: failedName,
      log: {
        status: "queued",
        piece_id: failedName,
        target_jobs: ["instagram_reel"],
        published: {},
      },
    },
  ];
  for (const fixture of fixtures) {
    const pendingPath = seedPending(fixture.folderName, fixture.log);
    const prior = shared.readPublishLog(pendingPath);
    shared.transitionStateAtomic(fixture.folderName, "IN_PROGRESS", {
      expectedState: "PENDING",
      reason: "simulate crash before failed-event projection",
      mutateLog: (current) => ({
        ...current,
        queue_handoff: {
          version: 1,
          id: `terminal-${fixture.folderName}`,
          status: "claimed",
          source_state: "PENDING",
          operation: "fresh",
          enqueue_args: {},
          rollback_log: prior,
        },
      }),
    });
  }

  const events = [];
  const result = await reconcileQueueHandoffs({
    enqueueFn: async (folderPath) => {
      const folderName = path.basename(folderPath);
      shared.updatePublishLogAtomic(folderPath, (log) => {
        const key = folderName === publishedName ? "facebook_reel" : "instagram_reel";
        return {
          ...log,
          published: {
            ...(log.published || {}),
            [key]: {
              permanent: true,
              failed_at: new Date().toISOString(),
              error: "retained terminal failure",
            },
          },
          can_republish: true,
        };
      });
      return {
        jobCount: 1,
        expectedJobIds: [`job-${folderName}`],
        newJobIds: [],
        projectedCompletion: {
          allResolved: true,
        },
      };
    },
    prepareDelivery: (folderName, log) => {
      events.push(`prepare:${folderName}:${shared.currentStateOf(folderName)}`);
      assert.equal(log.queue_handoff.status, "committed");
      return { delivery_id: `delivery-${folderName}` };
    },
    commitDelivery: (delivery) => {
      const folderName = delivery.delivery_id.replace("delivery-", "");
      events.push(`commit:${folderName}:${shared.currentStateOf(folderName)}`);
      return Promise.resolve();
    },
  });

  assert.equal(result.scanned, 2);
  assert.equal(result.committed, 2);
  assert.equal(result.terminalized, 2);
  assert.equal(result.completionPending, 0);
  assert.equal(shared.currentStateOf(publishedName), "PUBLISHED");
  assert.equal(shared.currentStateOf(failedName), "FAILED");
  assert.deepEqual(events, [
    `prepare:${publishedName}:IN_PROGRESS`,
    `commit:${publishedName}:PUBLISHED`,
  ]);
  removePiece("PUBLISHED", publishedName);
  removePiece("FAILED", failedName);
});

test("reconciliation leaves a piece alone while another process holds its lease", async () => {
  const folderName = "leased-recovery-piece";
  const pendingPath = seedPending(folderName);
  const prior = shared.readPublishLog(pendingPath);
  shared.transitionStateAtomic(folderName, "IN_PROGRESS", {
    expectedState: "PENDING",
    mutateLog: (current) => ({
      ...current,
      queue_handoff: {
        version: 1,
        id: "leased-handoff",
        status: "claimed",
        rollback_log: prior,
        reconcile_lease: {
          owner: "another-process",
          expires_at: new Date(Date.now() + 60000).toISOString(),
        },
      },
    }),
  });
  let invoked = false;
  const result = await reconcileQueueHandoffs({
    enqueueFn: async () => {
      invoked = true;
      return { jobCount: 1 };
    },
  });
  assert.equal(result.scanned, 1);
  assert.equal(invoked, false);
  assert.equal(shared.currentStateOf(folderName), "IN_PROGRESS");
  removePiece("IN_PROGRESS", folderName);
});
