const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "poster-automation-"));
process.env.CONTENT_ROOT = ROOT;
const {
  autoApproveRemainingToday,
  normalizeAutoApprovePerDay,
  normalizePerDay,
  readAutoApproveConfig,
  shouldAutoApprove,
  writeAutoApproveConfig,
} = require("./index");

test.afterEach(() => {
  delete process.env.AUTO_APPROVE;
  delete process.env.AUTO_APPROVE_MODE;
  fs.rmSync(path.join(ROOT, "auto_approve.json"), { force: true });
});
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

test("auto-approve is off by default", () => {
  assert.equal(readAutoApproveConfig().enabled, false);
  assert.equal(shouldAutoApprove(readAutoApproveConfig(), { auto_post_policy: "auto" }), false);
  assert.equal(shouldAutoApprove(null, {}), false);
});

test("the environment sets the start values and the saved file wins", () => {
  process.env.AUTO_APPROVE = "true";
  process.env.AUTO_APPROVE_MODE = "policy";
  const { enabled, mode } = readAutoApproveConfig();
  assert.deepEqual({ enabled, mode }, { enabled: true, mode: "policy" });
  writeAutoApproveConfig({ enabled: false, mode: "something else" });
  const saved = readAutoApproveConfig();
  assert.deepEqual({ enabled: saved.enabled, mode: saved.mode }, { enabled: false, mode: "all" });
});

test("mode all approves every piece, mode policy only those that allow it", () => {
  for (const policy of [undefined, "", "manual", "review"]) {
    assert.equal(
      shouldAutoApprove({ enabled: true, mode: "all" }, { auto_post_policy: policy }),
      true,
    );
    assert.equal(
      shouldAutoApprove({ enabled: true, mode: "policy" }, { auto_post_policy: policy }),
      false,
    );
  }
  for (const policy of ["auto", "AUTO", "auto-approve", "yes"]) {
    assert.equal(
      shouldAutoApprove({ enabled: true, mode: "policy" }, { auto_post_policy: policy }),
      true,
    );
  }
});

test("the daily limit counts today's pieces only", () => {
  const today = "2026-01-15";
  const left = (last_run_date, approved_today) =>
    autoApproveRemainingToday({ per_day: 6, last_run_date, approved_today }, today);
  assert.equal(left(undefined, undefined), 6);
  assert.equal(left("2026-01-14", 6), 6);
  assert.equal(left(today, 4), 2);
  assert.equal(left(today, 99), 0);
});

test("an unusable daily limit never means unlimited", () => {
  for (const value of [undefined, 0, -5, "abc", Infinity]) {
    assert.equal(normalizeAutoApprovePerDay(value), 6);
  }
  assert.equal(normalizeAutoApprovePerDay(9999), 50);
  assert.equal(normalizeAutoApprovePerDay(7.9), 7);
  assert.equal(normalizePerDay(0), 1);
  assert.equal(normalizePerDay(99), 24);
});
