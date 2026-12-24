const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "poster-groups-"));
process.env.CONTENT_ROOT = ROOT;
const { scheduleGroupAssignments, updateGroupRoster } = require("./index");

test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

test("a group gets a piece once, even when its reservation is recovered after a crash", async (t) => {
  t.mock.method(console, "log", () => {});
  const request = {
    groupIds: ["g1"],
    groupNames: { g1: "Pune bakers" },
    startTime: new Date("2030-01-01T00:00:00.000Z"),
    minGapDays: 3,
    maxGroups: 1,
    pieceId: "p1",
  };
  const recovery = { ...request, reusePieceReservation: true };

  assert.equal((await scheduleGroupAssignments(request)).length, 1);
  assert.equal((await scheduleGroupAssignments(request)).length, 0, "already reserved");
  assert.equal((await scheduleGroupAssignments(recovery))[0].groupId, "g1");

  await updateGroupRoster("g1", "Pune bakers", "p1", "Bread storage");
  assert.equal((await scheduleGroupAssignments(recovery)).length, 0, "already posted");
});
