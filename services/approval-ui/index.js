// The approval dashboard: a small Express app plus the background jobs that keep the
// content folders, the publish logs and the queue consistent.

require("dotenv").config();

const path = require("node:path");
const cookieParser = require("cookie-parser");
const express = require("express");
const { STATES, ensureStateDirs, readGroupRoster } = require("@contentstudio/shared");
const { safePlatformErrorMessage } = require("@contentstudio/shared/redact");
const { startHubBot } = require("./hub-bot");
const { mountLogin, requireAuth } = require("./lib/auth");
const { runAutoApprove, runAutoSchedule, runDailySummary } = require("./lib/automation");
const { runAbandonedCheck, runMisplacedCheck } = require("./lib/checks");
const { factoryFetch } = require("./lib/factory-client");
const { movePendingToInProgressAndEnqueue, reconcileQueueHandoffs } = require("./lib/handoff");
const { requestExpectsJson } = require("./lib/http");
const { listFolders, withRequestCache } = require("./lib/pieces");
const { mountAutomationRoutes } = require("./routes/automation");
const { mountFactoryRoutes } = require("./routes/factory");
const { mountPieceRoutes } = require("./routes/pieces");
const { mountPreviewRoutes } = require("./routes/previews");
const { closeInspectQueue, mountQueueRoutes } = require("./routes/queue");
const { renderDashboard } = require("./views/dashboard");

const PORT = process.env.APPROVAL_UI_PORT || 4100;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const app = express();
app.get("/health", (_req, res) => res.json({ ok: true }));
app.use(express.json({ limit: "256kb" }));
app.use(express.urlencoded({ extended: true }));
app.use(withRequestCache);
app.use(cookieParser());
app.use(requireAuth);
mountLogin(app);
app.use("/assets", express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => res.send(renderDashboard(req.query)));
mountPieceRoutes(app);
mountPreviewRoutes(app);
mountAutomationRoutes(app);
mountFactoryRoutes(app);
mountQueueRoutes(app);

app.get("/api/groups", (_req, res) => res.json(readGroupRoster()));
app.get("/api/status", (_req, res) => {
  const pieces = Object.values(STATES).flatMap((state) =>
    listFolders(state).map(({ folderName, metadata, log }) => ({
      folderName,
      state,
      title: metadata?.title,
      log,
    })),
  );
  res.json(pieces);
});

// Express answers a malformed body with an HTML page, which the dashboard's fetch
// calls cannot read. API callers get JSON instead.
app.use((err, req, res, next) => {
  if (err?.type !== "entity.parse.failed") return next(err);
  if (requestExpectsJson(req)) {
    return res.status(400).json({ error: "Malformed JSON request body" });
  }
  return res.status(400).send("Malformed request body");
});

// Runs a background job shortly after the start and then at a fixed interval. An
// error is logged and the next run tries again.
function every(intervalMs, firstRunMs, name, job) {
  const run = async () => {
    try {
      await job();
    } catch (error) {
      console.error(`[${name}] failed: ${safePlatformErrorMessage(error)}`);
    }
  };
  setTimeout(run, firstRunMs);
  setInterval(run, intervalMs);
}

function startBackgroundJobs() {
  const reconcileMs = Number(process.env.QUEUE_HANDOFF_RECONCILE_MS) || 30 * SECOND;
  every(Math.max(5 * SECOND, reconcileMs), SECOND, "queue-handoff", reconcileQueueHandoffs);
  every(MINUTE, 5 * SECOND, "auto-schedule", runAutoSchedule);
  every(30 * SECOND, 8 * SECOND, "auto-approve", runAutoApprove);
  every(2 * MINUTE, 8 * SECOND, "daily-summary", runDailySummary);
  every(2 * MINUTE, 30 * SECOND, "misplaced-check", runMisplacedCheck);
  every(HOUR, MINUTE, "abandoned-check", runAbandonedCheck);
}

function main() {
  ensureStateDirs();
  app.listen(PORT, () => console.log(`[approval-ui] Running on http://localhost:${PORT}`));
  startBackgroundJobs();
  startHubBot({
    factoryFetch,
    approvePending: ({ folderName }) =>
      movePendingToInProgressAndEnqueue(folderName, { reason: "Approved via hub bot" }),
  });

  process.on("SIGTERM", async () => {
    console.log("[approval-ui] SIGTERM received, shutting down");
    await closeInspectQueue();
    process.exit(0);
  });
}

if (require.main === module) main();

module.exports = { app };
