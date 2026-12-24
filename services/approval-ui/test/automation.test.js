const test = require("node:test");
const assert = require("node:assert/strict");

const { formPost, removePiece, seed, startDashboard } = require("./helpers");
const shared = require("@contentstudio/shared");
const { buildDailySummary, runAutoSchedule, runAutoScheduleNow } = require("../lib/automation");
const { runAbandonedCheck, runMisplacedCheck } = require("../lib/checks");
const { movePendingToInProgressAndEnqueue } = require("../lib/handoff");
const { istDateOf } = require("../lib/time");
const { renderAutoPanel } = require("../views/panels");

const request = startDashboard();

// The real handoff with a queue that always accepts.
const enqueuePending = (folderName, options) =>
  movePendingToInProgressAndEnqueue(folderName, {
    ...options,
    enqueueFn: async () => ({ jobCount: 1, groupCount: 0 }),
  });

const finishedLog = (folderName) => ({
  status: "queued",
  piece_id: folderName,
  target_jobs: ["instagram_reel"],
  published: { instagram_reel: { posted_at: "2026-08-11T10:00:00.000Z", id: "ig-1" } },
});

test("auto-schedule rejects an impossible time and escapes what it reads from disk", async () => {
  shared.writeAutoScheduleConfig({
    enabled: true,
    time: "10:00",
    last_run_date: null,
    last_run_at: null,
    last_run_title: null,
  });
  const invalid = await request("/auto-schedule", formPost({ enabled: "1", time: "99:99" }));
  assert.equal(invalid.status, 400);
  assert.equal(shared.readAutoScheduleConfig().time, "10:00");

  shared.writeAutoScheduleConfig({
    enabled: true,
    time: `\"><img src=x onerror=attack()>`,
    last_run_date: "1900-01-01",
    last_run_at: null,
    last_run_title: `</span><script>attack()</script>`,
  });
  const html = renderAutoPanel();
  assert.match(html, /value="10:00"/);
  assert.equal(html.includes("<script>attack()"), false);
  assert.match(html, /&lt;\/span&gt;&lt;script&gt;attack/);
});

test("an empty day stays open, so content that arrives later is still released", async () => {
  shared.writeAutoScheduleConfig({
    enabled: true,
    time: "00:00",
    last_run_date: null,
    last_run_at: null,
    last_run_title: null,
  });
  await runAutoSchedule();
  const afterEmpty = shared.readAutoScheduleConfig();
  assert.equal(afterEmpty.last_run_date, null);
  assert.ok(afterEmpty.last_empty_check_at);

  const folderName = "late-daily-piece";
  seed("PENDING", folderName);
  await runAutoSchedule({
    enqueuePending: (name, options) =>
      movePendingToInProgressAndEnqueue(name, {
        ...options,
        enqueueFn: async () => ({ jobCount: 1, groupCount: 0 }),
      }),
  });
  assert.equal(shared.currentStateOf(folderName), "IN_PROGRESS");
  const afterArrival = shared.readAutoScheduleConfig();
  assert.ok(afterArrival.last_run_date);
  assert.equal(afterArrival.last_run_title, `Title ${folderName}`);
});

test("auto-schedule releases the oldest piece first and stops at the daily limit", async () => {
  const createdAt = {
    "limit-b": "2026-01-02T00:00:00Z",
    "limit-a": "2026-01-01T00:00:00Z",
    "limit-c": "2026-01-03T00:00:00Z",
  };
  for (const [folderName, at] of Object.entries(createdAt)) {
    seed("PENDING", folderName, {
      metadata: { id: folderName, title: folderName, format: "REEL", createdAt: at },
    });
  }
  shared.writeAutoScheduleConfig({ enabled: true, time: "00:00", per_day: 2, last_run_date: null });
  for (let run = 0; run < 4; run++) await runAutoSchedule({ enqueuePending });
  assert.equal(shared.currentStateOf("limit-a"), "IN_PROGRESS");
  assert.equal(shared.currentStateOf("limit-b"), "IN_PROGRESS");
  assert.equal(shared.currentStateOf("limit-c"), "PENDING");
  assert.equal(shared.readAutoScheduleConfig().posted_today, 2);

  assert.equal(
    await runAutoScheduleNow({ enqueuePending }),
    "limit-c",
    "run now ignores the limit",
  );
  await assert.rejects(runAutoScheduleNow({ enqueuePending }), (error) => error.status === 400);
});

test("auto-schedule waits while auto-approve is on", async () => {
  seed("PENDING", "both-on");
  shared.writeAutoScheduleConfig({ enabled: true, time: "00:00", per_day: 5, last_run_date: null });
  shared.writeAutoApproveConfig({ enabled: true, mode: "policy", per_day: 5 });
  await runAutoSchedule({ enqueuePending });
  assert.equal(shared.currentStateOf("both-on"), "PENDING");
  shared.writeAutoApproveConfig({ enabled: false, mode: "policy", per_day: 5 });
  removePiece("PENDING", "both-on");
});

test("the daily summary lists what was posted that day and escapes titles", () => {
  const postedAt = "2026-08-11T10:00:00.000Z";
  seed("PUBLISHED", "summary-piece", {
    metadata: { id: "summary-piece", title: "Rye & <b>spelt</b>", format: "REEL" },
    log: finishedLog("summary-piece"),
  });
  const summary = buildDailySummary(istDateOf(postedAt));
  assert.match(summary, /1 published/);
  assert.match(summary, /Rye &amp; &lt;b&gt;spelt/);
  assert.match(summary, /1\/1/);
  assert.match(buildDailySummary("2026-08-12"), /Nothing was published/);
  removePiece("PUBLISHED", "summary-piece");
});

test("the misplaced check saves the webhook before it moves a piece to PUBLISHED", () => {
  const folderName = "misplaced-outbox-order-piece";
  seed("IN_PROGRESS", folderName, { log: finishedLog(folderName) });
  const events = [];

  runMisplacedCheck({
    prepareDelivery: (name) => {
      if (name !== folderName) return null;
      events.push(`prepare:${shared.currentStateOf(name)}`);
      return { delivery_id: "misplaced-delivery" };
    },
    commitDelivery: (delivery) => {
      if (!delivery) return Promise.resolve();
      events.push(`commit:${shared.currentStateOf(folderName)}`);
      return Promise.resolve();
    },
  });

  assert.equal(shared.currentStateOf(folderName), "PUBLISHED");
  assert.deepEqual(events, ["prepare:IN_PROGRESS", "commit:PUBLISHED"]);
  removePiece("PUBLISHED", folderName);
});

test("the misplaced check moves nothing when the webhook cannot be saved", () => {
  const folderName = "misplaced-outbox-failure-piece";
  seed("IN_PROGRESS", folderName, { log: finishedLog(folderName) });
  let committed = false;

  runMisplacedCheck({
    prepareDelivery: (name) => {
      if (name === folderName) throw new Error("disk fsync failed");
      return null;
    },
    commitDelivery: (delivery) => {
      if (delivery?.delivery_id === "misplaced-failure-delivery") committed = true;
      return Promise.resolve();
    },
  });

  assert.equal(shared.currentStateOf(folderName), "IN_PROGRESS");
  assert.equal(committed, false);
  removePiece("IN_PROGRESS", folderName);
});

test("the abandoned check reports a stuck piece once and does not move it", () => {
  const folderName = "stuck-piece";
  const longAgo = "2026-01-01T00:00:00.000Z";
  seed("IN_PROGRESS", folderName, {
    log: {
      status: "queued",
      approved_at: longAgo,
      target_jobs: ["instagram_reel"],
      published: {},
      state_history: [{ from: "PENDING", to: "IN_PROGRESS", timestamp: longAgo, at: longAgo }],
    },
  });
  const messages = [];
  const notify = (message) => messages.push(message);
  const reported = runAbandonedCheck({ notify }).map((entry) => entry.folderName);
  assert.ok(reported.includes(folderName));
  const count = messages.length;
  runAbandonedCheck({ notify });
  assert.equal(messages.length, count);
  assert.equal(shared.currentStateOf(folderName), "IN_PROGRESS");
  removePiece("IN_PROGRESS", folderName);
});
