// The Queue page and removing jobs from it.

const { Queue } = require("bullmq");
const { QUEUE_NAME } = require("@contentstudio/shared");
const { redisConnection } = require("@contentstudio/shared/redis-connection");
const { escapeHtml } = require("@contentstudio/shared/html");
const { FAIL_PAGE_SIZE, renderQueuePage } = require("../views/queue");

// Opened on first use, so the dashboard itself does not need Redis to start.
let queue = null;
function getInspectQueue() {
  queue ||= new Queue(QUEUE_NAME, { connection: redisConnection() });
  return queue;
}

async function closeInspectQueue() {
  await queue?.close().catch(() => {});
}

function mountQueueRoutes(app) {
  app.get("/queue", async (req, res) => {
    const fpage = Math.max(1, parseInt(req.query.fpage, 10) || 1);
    const start = (fpage - 1) * FAIL_PAGE_SIZE;
    try {
      const q = getInspectQueue();
      const [delayed, active, failed, failedTotal] = await Promise.all([
        q.getDelayed(),
        q.getActive(),
        q.getFailed(start, start + FAIL_PAGE_SIZE - 1),
        q.getFailedCount(),
      ]);
      res.send(renderQueuePage({ active, delayed, failed, failedTotal, fpage }));
    } catch (e) {
      res.status(500).send(`<pre>Queue error: ${escapeHtml(e.message)}</pre>`);
    }
  });

  app.post("/queue/remove", async (req, res) => {
    const { jobId } = req.body;
    if (!jobId) return res.status(400).send("jobId required");
    try {
      const q = getInspectQueue();
      const job = await q.getJob(jobId);
      if (!job) return res.status(404).send("Job not found in queue");
      const jobName = job.name;
      const piece = job.data?.title || job.data?.folderName || "unknown";
      await job.remove();
      console.log(`[ui] Removed job ${jobId} (${jobName} — ${piece}) from queue`);
      res.redirect("/queue");
    } catch (e) {
      console.error("[ui] queue/remove error:", e.message);
      res.status(500).send(escapeHtml(e.message));
    }
  });

  app.post("/queue/remove-bulk", async (req, res) => {
    let jobIds = req.body["jobIds[]"] || req.body.jobIds || [];
    if (typeof jobIds === "string") jobIds = [jobIds];
    if (!jobIds.length) return res.status(400).send("No jobs selected");
    try {
      const q = getInspectQueue();
      let removed = 0;
      for (const jobId of jobIds) {
        const job = await q.getJob(jobId);
        if (job) {
          const name = job.data?.title || job.data?.folderName || job.name;
          await job.remove();
          removed++;
          console.log(`[ui] Bulk-removed job ${jobId} (${name})`);
        }
      }
      console.log(`[ui] Bulk remove complete: ${removed}/${jobIds.length} jobs removed`);
      res.redirect("/queue");
    } catch (e) {
      console.error("[ui] queue/remove-bulk error:", e.message);
      res.status(500).send(escapeHtml(e.message));
    }
  });
}

module.exports = { closeInspectQueue, mountQueueRoutes };
