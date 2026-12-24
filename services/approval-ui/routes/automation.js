// Settings for the auto-schedule and auto-approve panels.

const {
  normalizeAutoApprovePerDay,
  normalizePerDay,
  readAutoApproveConfig,
  readAutoScheduleConfig,
  writeAutoApproveConfig,
  writeAutoScheduleConfig,
} = require("@contentstudio/shared");
const { runAutoApprove, runAutoScheduleNow } = require("../lib/automation");
const { escapeHtml } = require("@contentstudio/shared/html");
const { isJsonApiCall } = require("../lib/http");
const { normalizeDailyTime } = require("../lib/time");

function mountAutomationRoutes(app) {
  app.post("/auto-schedule", (req, res) => {
    const cfg = readAutoScheduleConfig();
    const enabled = req.body.enabled === "1";
    const time = normalizeDailyTime(req.body.time || cfg.time || "10:00");
    if (!time) {
      if (isJsonApiCall(req))
        return res.status(400).json({ error: "time must be a valid HH:MM time" });
      return res.status(400).send("time must be a valid HH:MM time");
    }
    // per_day is clamped rather than rejected, so it cannot block saving the rest.
    const perDay = normalizePerDay(
      req.body.per_day == null || req.body.per_day === "" ? cfg.per_day : req.body.per_day,
    );
    writeAutoScheduleConfig({ ...cfg, enabled, time, per_day: perDay });
    console.log(
      `[auto-schedule] Config updated — enabled:${enabled} time:${time} IST perDay:${perDay}`,
    );
    res.redirect(303, "/");
  });

  app.post("/auto-schedule/run-now", async (_req, res) => {
    try {
      const title = await runAutoScheduleNow();
      console.log(`[auto-schedule] ✓ Run now: released "${title}"`);
      res.redirect(303, "/");
    } catch (e) {
      console.error("[auto-schedule] run-now error:", e.message);
      res.status(e.status || 500).send(escapeHtml(e.message));
    }
  });

  app.post("/auto-approve", (req, res) => {
    const cfg = readAutoApproveConfig();
    const enabled = req.body.enabled === "1";
    const mode = req.body.mode === "policy" ? "policy" : "all";
    const perDay = normalizeAutoApprovePerDay(req.body.per_day);
    writeAutoApproveConfig({ ...cfg, enabled, mode, per_day: perDay });
    console.log(`[auto-approve] Config updated — enabled:${enabled} mode:${mode}`);
    // Start straight away instead of waiting for the next run.
    if (enabled) setImmediate(runAutoApprove);
    res.redirect(303, "/");
  });
}

module.exports = { mountAutomationRoutes };
