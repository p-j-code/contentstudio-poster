// Actions on a piece: approve, schedule, retry, republish, edit, remove.

const fs = require("node:fs");
const path = require("node:path");
const {
  JOBS,
  LOG_KEY,
  STATES,
  atomicWriteJson,
  currentStateOf,
  getFolderPath,
  getFormat,
  jobsForFormat,
  moveToState,
  readMetadata,
  readPublishLog,
} = require("@contentstudio/shared");
const { enqueueSelective, reEnqueueFailed } = require("@contentstudio/shared/enqueue");
const {
  movePendingToInProgressAndEnqueue,
  moveStateToInProgressAndEnqueue,
} = require("../lib/handoff");
const { escapeHtml } = require("@contentstudio/shared/html");
const { movePieceToDeleted, purgeDeletedPiece, restorePieceFromDeleted } = require("../lib/pieces");
const { futurePostAt, parseISTDateTime } = require("../lib/time");

// Return to the dashboard with the result to show. `focus` names the piece, so the
// page can scroll back to it.
function backToDashboard(res, params = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  }
  const suffix = q.toString();
  return res.redirect(303, suffix ? `/?${suffix}` : "/");
}

function mountPieceRoutes(app) {
  app.post("/approve", async (req, res) => {
    const { folderName, schedDate, schedTime, scheduled } = req.body;
    try {
      if (typeof folderName !== "string" || !folderName) {
        return res.status(400).send("folderName required");
      }

      let scheduleOverride = null;
      const wantsSchedule = scheduled === "1" || scheduled === 1 || scheduled === true;
      if (scheduled != null && scheduled !== "" && !wantsSchedule) {
        return res.status(400).send("scheduled must be true or 1");
      }
      if (wantsSchedule) {
        if (!schedDate) return res.status(400).send("Schedule date is required.");
        const parsedSchedule = parseISTDateTime(schedDate, schedTime || "10:00");
        if (!parsedSchedule.ok) return res.status(400).send(parsedSchedule.error);
        const scheduledUTC = parsedSchedule.value;
        if (scheduledUTC <= new Date()) {
          return res
            .status(400)
            .send("Scheduled time is in the past — please pick a future date/time (IST).");
        }
        scheduleOverride = scheduledUTC.toISOString();
      }

      let preparedPostTarget = null;
      if (!scheduleOverride) {
        const sourcePath = getFolderPath(folderName);
        if (sourcePath) {
          try {
            preparedPostTarget = futurePostAt(readMetadata(sourcePath));
          } catch (_) {
            // The transition helper owns the authoritative metadata validation and error response.
          }
        }
      }
      const reason = scheduleOverride
        ? `Scheduled for ${new Date(scheduleOverride).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST`
        : preparedPostTarget
          ? `Approved for prepared post slot ${preparedPostTarget.label} IST`
          : "Approved via Post Now";
      const { jobCount } = await movePendingToInProgressAndEnqueue(folderName, {
        scheduleOverride,
        reason,
      });
      console.log(`[ui] Approved "${folderName}" — ${jobCount} jobs queued → IN_PROGRESS`);
      return backToDashboard(res, {
        done: scheduleOverride || preparedPostTarget ? "scheduled" : "posted",
        n: jobCount,
        focus: folderName,
      });
    } catch (e) {
      console.error("[ui] Approve error:", e.message);
      res.status(e.status || 500).send(escapeHtml(e.message));
    }
  });

  app.post("/retry-failed", async (req, res) => {
    const { folderName } = req.body;
    try {
      const folderPath = getFolderPath(folderName);
      if (!folderPath) return res.status(404).send("Folder not found");
      const state = currentStateOf(folderName);
      if (state !== STATES.PUBLISHED) {
        return res
          .status(409)
          .send(
            `Cannot retry failed platforms from ${state || "unknown"} — wait until the piece is PUBLISHED.`,
          );
      }
      const metadata = readMetadata(folderPath);
      const log = readPublishLog(folderPath) || {};
      const spec = jobsForFormat(getFormat(metadata));
      const jobTypes = [...spec.day0, ...spec.day1].filter((jobType) => {
        const entry = log.published?.[LOG_KEY[jobType]];
        return entry?.permanent === true && !entry?.posted_at;
      });
      if (jobTypes.length === 0) {
        console.log(`[ui] Retry-failed "${folderName}" — nothing to retry`);
        return backToDashboard(res, { done: "noop", focus: folderName });
      }

      const { jobCount } = await moveStateToInProgressAndEnqueue(folderName, {
        expectedState: STATES.PUBLISHED,
        reason: `Retry failed platforms (${jobTypes.length} selected)`,
        operation: "retry_failed",
        enqueueArgs: { jobTypes },
        enqueueOperation: (livePath, { recovery }) =>
          reEnqueueFailed(livePath, { recovery, jobTypes }),
      });
      console.log(`[ui] Retry-failed "${folderName}" — ${jobCount} jobs re-queued → IN_PROGRESS`);
      return backToDashboard(res, { done: "retried", n: jobCount, focus: folderName });
    } catch (e) {
      console.error("[ui] Retry-failed error:", e.message);
      res.status(e.status || 500).send(escapeHtml(e.message));
    }
  });

  app.post("/republish", (req, res) => {
    const { folderName } = req.body;
    try {
      // Checked here and not only by hiding the button: a stale tab, a double click or a
      // forged request must not move a piece that is not fully published.
      const state = currentStateOf(folderName);
      if (!state) return res.status(404).send("Folder not found");
      if (state !== STATES.PUBLISHED) {
        return res.status(409).send(`Cannot republish from ${state} — only PUBLISHED pieces.`);
      }
      const fp = getFolderPath(folderName);
      const log = fp ? readPublishLog(fp) : null;
      if (!log || log.can_republish !== true) {
        return res.status(409).send("Piece is not republish-eligible (not fully resolved).");
      }
      moveToState(folderName, STATES.PENDING, "Republish requested");
      return backToDashboard(res, { done: "republished", focus: folderName });
    } catch (e) {
      res.status(500).send(escapeHtml(e.message));
    }
  });

  app.post("/retry", (req, res) => {
    const { folderName } = req.body;
    try {
      // Only a FAILED piece may start over; anything else could still be in flight.
      const state = currentStateOf(folderName);
      if (!state) return res.status(404).send("Folder not found");
      if (state !== STATES.FAILED) {
        return res.status(409).send(`Cannot retry from ${state} — only FAILED pieces.`);
      }
      moveToState(folderName, STATES.PENDING, "Retry requested — moved back to pending");
      return backToDashboard(res, { done: "requeued", focus: folderName });
    } catch (e) {
      res.status(500).send(escapeHtml(e.message));
    }
  });

  app.post("/bulk-schedule", async (req, res) => {
    let folderNames = req.body["folderNames[]"] || req.body.folderNames;
    const { startDate, startTime } = req.body;
    if (!folderNames) return res.status(400).send("No folders selected.");
    if (!Array.isArray(folderNames)) folderNames = [folderNames];
    if (
      !folderNames.length ||
      folderNames.length > 100 ||
      folderNames.some((name) => typeof name !== "string" || !name)
    ) {
      return res.status(400).send("Select between 1 and 100 valid folders.");
    }
    folderNames = [...new Set(folderNames)];
    if (!startDate) return res.status(400).send("Start date is required.");

    const parsedStart = parseISTDateTime(startDate, startTime || "10:00");
    if (!parsedStart.ok) return res.status(400).send(parsedStart.error);

    const errors = [];
    for (let i = 0; i < folderNames.length; i++) {
      const folderName = folderNames[i];
      try {
        const scheduledUTC = new Date(parsedStart.value.getTime() + i * 24 * 60 * 60 * 1000);
        if (scheduledUTC <= new Date()) {
          errors.push(`${folderName}: calculated schedule date is in the past`);
          continue;
        }

        await movePendingToInProgressAndEnqueue(folderName, {
          scheduleOverride: scheduledUTC.toISOString(),
          reason: `Bulk scheduled for ${scheduledUTC.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST`,
        });
        console.log(`[bulk] Scheduled "${folderName}" for ${scheduledUTC.toISOString()}`);
      } catch (e) {
        errors.push(`${folderName}: ${e.message}`);
      }
    }

    if (errors.length) console.warn("[bulk] Errors:", errors);
    return backToDashboard(res, {
      done: "bulk",
      n: folderNames.length - errors.length,
      skipped: errors.length,
    });
  });

  app.post("/post-selective", async (req, res) => {
    const { folderName } = req.body;
    let platforms = req.body["platforms[]"] || req.body.platforms || [];
    let groupIds = req.body["groupIds[]"] || req.body.groupIds || [];
    if (typeof platforms === "string") platforms = [platforms];
    if (typeof groupIds === "string") groupIds = [groupIds];

    if (!folderName) return res.status(400).send("folderName required");
    if (platforms.length === 0 && groupIds.length === 0) {
      return res.status(400).send("Nothing selected — tick at least one platform or group.");
    }

    try {
      const folderPath = getFolderPath(folderName); // sanitized in getFolderPath
      if (!folderPath) return res.status(404).send("Folder not found");
      const state = currentStateOf(folderName);
      if (state !== STATES.PUBLISHED) {
        return res
          .status(409)
          .send(
            `Cannot post selectively from ${state || "unknown"} — wait until the piece is PUBLISHED.`,
          );
      }

      const postable = Object.values(JOBS).filter((job) => job !== JOBS.FB_GROUP);
      const validPlatforms = [...new Set(platforms.filter((p) => postable.includes(p)))];
      if (validPlatforms.length !== platforms.length) {
        return res.status(400).send("One or more selected platforms are invalid.");
      }
      const liveLog = readPublishLog(folderPath) || {};
      const allowedGroups = new Set(
        (liveLog.group_assignments || []).map((assignment) => String(assignment.group_id)),
      );
      const validGroupIds = [
        ...new Set(
          groupIds
            .filter((groupId) => typeof groupId === "string")
            .map((groupId) => groupId.trim())
            .filter((groupId) => allowedGroups.has(groupId)),
        ),
      ];
      if (validGroupIds.length !== groupIds.length) {
        return res.status(400).send("One or more selected groups are invalid.");
      }
      if (validPlatforms.length === 0 && validGroupIds.length === 0) {
        return res.status(400).send("Nothing valid was selected.");
      }

      const { jobCount } = await moveStateToInProgressAndEnqueue(folderName, {
        expectedState: STATES.PUBLISHED,
        reason: `Selective post (${validPlatforms.join(", ")}${validGroupIds.length ? " + " + validGroupIds.length + " groups" : ""})`,
        operation: "selective",
        enqueueArgs: { jobTypes: validPlatforms, groupIds: validGroupIds },
        enqueueOperation: (livePath, { recovery }) =>
          enqueueSelective(livePath, validPlatforms, validGroupIds, { recovery }),
      });

      console.log(
        `[ui] post-selective "${folderName}" — ${jobCount} job(s) queued (platforms: ${validPlatforms.join(",")} groups: ${validGroupIds.join(",")})`,
      );
      res.redirect("/");
    } catch (e) {
      console.error("[ui] post-selective error:", e.message);
      res.status(e.status || 500).send(escapeHtml(e.message));
    }
  });

  app.post("/edit-captions", (req, res) => {
    const { folderName, instagram, facebook, linkedin, youtube_title, youtube_description } =
      req.body;
    try {
      const folderPath = getFolderPath(folderName);
      if (!folderPath) return res.status(404).send("Folder not found");

      const metaPath = path.join(folderPath, "_metadata.json");
      if (!fs.existsSync(metaPath)) return res.status(404).send("_metadata.json not found");

      const metadata = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      metadata.captions = {
        ...(metadata.captions || {}),
        instagram: instagram ?? metadata.captions?.instagram ?? "",
        facebook: facebook ?? metadata.captions?.facebook ?? "",
        linkedin: linkedin ?? metadata.captions?.linkedin ?? "",
        youtube_title: youtube_title ?? metadata.captions?.youtube_title ?? "",
        youtube_description: youtube_description ?? metadata.captions?.youtube_description ?? "",
      };
      metadata.captions_edited_at = new Date().toISOString();

      // Atomic, because a half-written _metadata.json would break the piece for good.
      atomicWriteJson(metaPath, metadata);
      console.log(`[captions] Saved edits for "${folderName}"`);
      res.json({ ok: true });
    } catch (e) {
      console.error("[captions] Save error:", e.message);
      res.status(500).send(escapeHtml(e.message));
    }
  });

  app.post("/delete", (req, res) => {
    const { folderName } = req.body;
    try {
      if (typeof folderName !== "string" || !folderName) {
        return res.status(400).send("folderName required");
      }
      const { from } = movePieceToDeleted(folderName);
      console.log(`[ui] Removed "${folderName}" from ${from} → DELETED`);
      return backToDashboard(res, { done: "removed", focus: folderName });
    } catch (e) {
      console.error("[ui] Delete error:", e.message);
      res.status(e.status || 500).send(escapeHtml(e.message));
    }
  });

  app.post("/delete-bulk", (req, res) => {
    let folderNames = req.body["folderNames[]"] || req.body.folderNames;
    if (!folderNames) return res.status(400).send("No pieces selected.");
    if (!Array.isArray(folderNames)) folderNames = [folderNames];
    if (
      !folderNames.length ||
      folderNames.length > 100 ||
      folderNames.some((n) => typeof n !== "string" || !n)
    ) {
      return res.status(400).send("Select between 1 and 100 valid pieces.");
    }
    folderNames = [...new Set(folderNames)];
    const errors = [];
    for (const folderName of folderNames) {
      try {
        movePieceToDeleted(folderName);
      } catch (e) {
        errors.push(`${folderName}: ${e.message}`);
      }
    }
    if (errors.length) console.warn("[ui] Bulk remove errors:", errors);
    console.log(`[ui] Bulk removed ${folderNames.length - errors.length} piece(s) → DELETED`);
    return backToDashboard(res, {
      done: "removedBulk",
      n: folderNames.length - errors.length,
      skipped: errors.length,
    });
  });

  app.post("/restore", (req, res) => {
    const { folderName } = req.body;
    try {
      if (typeof folderName !== "string" || !folderName) {
        return res.status(400).send("folderName required");
      }
      restorePieceFromDeleted(folderName);
      console.log(`[ui] Restored "${folderName}" → PENDING`);
      return backToDashboard(res, { done: "restored", focus: folderName });
    } catch (e) {
      console.error("[ui] Restore error:", e.message);
      res.status(e.status || 500).send(escapeHtml(e.message));
    }
  });

  // Irreversible, so it needs an explicit confirmation field, and it only ever works
  // inside the Deleted directory.
  app.post("/delete-permanent", (req, res) => {
    const { folderName, confirm } = req.body;
    try {
      if (typeof folderName !== "string" || !folderName) {
        return res.status(400).send("folderName required");
      }
      if (confirm !== "DELETE") {
        return res.status(400).send("Permanent delete requires an explicit confirmation.");
      }
      purgeDeletedPiece(folderName);
      console.log(`[ui] Permanently deleted "${folderName}"`);
      return backToDashboard(res, { done: "purged" });
    } catch (e) {
      console.error("[ui] Permanent delete error:", e.message);
      res.status(e.status || 500).send(escapeHtml(e.message));
    }
  });
}

module.exports = { mountPieceRoutes };
