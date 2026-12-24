// Chooses which Facebook groups a piece goes to, and remembers when each group was last used.
//
// Meta has withdrawn the API for posting to groups, so this is off unless
// FB_GROUP_POSTING_ENABLED is set.

const fs = require("fs");
const path = require("path");
const { CONTENT_ROOT, atomicWriteJson } = require("./folders");

const GROUP_ROSTER_PATH = () => path.join(CONTENT_ROOT, "group_roster.json");
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// Two workers can finish group posts at the same time. The lock file stops one from overwriting
// the other's change. It only works when all processes see the same disk.
const LOCK_RETRY_MS = 50;
const LOCK_TIMEOUT_MS = 5000;

async function withRosterLock(fn) {
  const lockPath = GROUP_ROSTER_PATH() + ".lock";
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let lockFd = null;

  while (true) {
    try {
      lockFd = fs.openSync(lockPath, "wx");
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (Date.now() > deadline) {
        throw new Error(
          `[group-rotation] Could not acquire roster lock within ${LOCK_TIMEOUT_MS}ms — stale lock at ${lockPath}?`,
        );
      }
      await new Promise((r) => setTimeout(r, LOCK_RETRY_MS));
    }
  }

  try {
    return await fn();
  } finally {
    if (lockFd != null) {
      try {
        fs.closeSync(lockFd);
      } catch {}
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }
  }
}

function readGroupRoster() {
  const f = GROUP_ROSTER_PATH();
  if (!fs.existsSync(f)) return {};
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return {};
  }
}

function writeGroupRoster(roster) {
  atomicWriteJson(GROUP_ROSTER_PATH(), roster);
}

async function updateGroupRoster(groupId, groupName, pieceId, pieceTitle) {
  return withRosterLock(() => {
    const roster = readGroupRoster();
    roster[groupId] = {
      ...(roster[groupId] || {}),
      name: groupName || roster[groupId]?.name || groupId,
      last_posted_at: new Date().toISOString(),
      last_piece_id: pieceId,
      last_piece_title: pieceTitle,
      total_posts: (roster[groupId]?.total_posts || 0) + 1,
    };
    writeGroupRoster(roster);
    return roster;
  });
}

// Picks the groups that have waited longest, one per day. A group is skipped if it was used within
// `minGapDays` or if it already got this piece. The piece is written to the roster when it is
// scheduled, not when it is posted: otherwise a failed post would be scheduled again.
async function scheduleGroupAssignments({
  groupIds,
  groupNames,
  startTime,
  minGapDays = 3,
  maxGroups = 3,
  pieceId,
  startDayOffset = 3,
  forceReschedule = false,
  reusePieceReservation = false,
}) {
  return withRosterLock(() => {
    const roster = readGroupRoster();
    const now = Date.now();
    const MIN_GAP_MS = minGapDays * ONE_DAY_MS;

    const eligible = groupIds.filter((id) => {
      const entry = roster[id];
      if (!entry) return true;
      if (entry.last_posted_at && now - new Date(entry.last_posted_at).getTime() < MIN_GAP_MS)
        return false;
      if (!forceReschedule && !reusePieceReservation && pieceId && entry.last_piece_id === pieceId)
        return false;
      return true;
    });

    if (eligible.length === 0) {
      console.log(`[groups] No eligible groups (all within ${minGapDays}-day gap or same piece)`);
      return [];
    }

    const sorted = eligible.sort((a, b) => {
      if (reusePieceReservation && pieceId) {
        const aReserved = roster[a]?.last_piece_id === pieceId ? 1 : 0;
        const bReserved = roster[b]?.last_piece_id === pieceId ? 1 : 0;
        if (aReserved !== bReserved) return bReserved - aReserved;
      }
      const aLast = roster[a]?.last_posted_at ? new Date(roster[a].last_posted_at).getTime() : 0;
      const bLast = roster[b]?.last_posted_at ? new Date(roster[b].last_posted_at).getTime() : 0;
      return aLast - bLast;
    });

    const assignments = sorted.slice(0, maxGroups).map((groupId, idx) => ({
      groupId,
      groupName: groupNames?.[groupId] || groupId,
      scheduledAt: new Date(startTime.getTime() + idx * ONE_DAY_MS),
    }));

    for (const { groupId, groupName } of assignments) {
      roster[groupId] = {
        ...(roster[groupId] || {}),
        name: groupName || roster[groupId]?.name || groupId,
        last_piece_id: pieceId,
      };
    }
    writeGroupRoster(roster);

    console.log(
      `[groups] Assigned ${assignments.length} groups:`,
      assignments.map((a, i) => `${a.groupName} → Day+${startDayOffset + i}`).join(", "),
    );

    return assignments;
  });
}

function parseGroupsFromEnv() {
  const raw = process.env.FB_GROUP_IDS || "";
  if (!raw.trim()) return { ids: [], names: {} };
  const ids = [];
  const names = {};
  raw.split(",").forEach((entry) => {
    const [id, ...nameParts] = entry.trim().split(":");
    if (id) {
      ids.push(id.trim());
      names[id.trim()] = nameParts.join(":").trim() || id.trim();
    }
  });
  return { ids, names };
}

module.exports = {
  readGroupRoster,
  writeGroupRoster,
  updateGroupRoster,
  scheduleGroupAssignments,
  parseGroupsFromEnv,
};
