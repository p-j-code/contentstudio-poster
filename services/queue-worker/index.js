// Takes posting jobs from the queue. See process-job.js for what happens to a job.

require("dotenv").config();

const { Worker } = require("bullmq");
const { QUEUE_NAME } = require("@contentstudio/shared");
const {
  startContentPostedOutboxPump,
  stopContentPostedOutboxPump,
} = require("@contentstudio/shared/content-posted");
const { safePlatformErrorMessage } = require("@contentstudio/shared/redact");
const { redisConnection } = require("@contentstudio/shared/redis-connection");
const { closeTokenStore } = require("@contentstudio/shared/tokens");
const { dryRunEnabled } = require("./dispatch");
const { handleFailedJob } = require("./failed-job");
const { processJob } = require("./process-job");

const worker = new Worker(QUEUE_NAME, (job) => processJob(job), {
  connection: redisConnection(),
  // One job at a time keeps uploads from competing for bandwidth and API limits.
  concurrency: 1,
  // A video upload or a slow media conversion can take minutes. If the lock expired in
  // the middle, the queue would hand the job out again while it is still running.
  lockDuration: 300_000,
  stalledInterval: 300_000,
});

worker.on("ready", () => {
  console.log(`[worker] Ready${dryRunEnabled() ? " (DRY_RUN: nothing is posted)" : ""}`);
});
worker.on("error", (error) => {
  console.error("[worker] Queue error:", safePlatformErrorMessage(error));
});
worker.on("failed", (job, error) => {
  handleFailedJob(job, error).catch((e) =>
    console.error("[worker] Could not record a failed job:", safePlatformErrorMessage(e)),
  );
});

// Sends webhooks that an earlier run saved but did not deliver.
startContentPostedOutboxPump();

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[worker] ${signal} received, waiting for the active job to finish`);
  stopContentPostedOutboxPump();
  try {
    await worker.close();
    await closeTokenStore();
    process.exitCode = 0;
  } catch (error) {
    console.error("[worker] Shutdown failed:", safePlatformErrorMessage(error));
    process.exitCode = 1;
  }
}

process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));
