const test = require("node:test");
const assert = require("node:assert/strict");

process.env.APPROVAL_SECRET = "approval-test-secret";
const { safeCompare } = require("../lib/auth");
const { parseGenerateInput, parseIdempotencyKey, parseSeriesInput } = require("../lib/input");
const { futurePostAt, normalizeDailyTime, parseISTDateTime } = require("../lib/time");
const { parseByteRange } = require("../routes/previews");

test("secrets are compared safely, whatever type arrives", () => {
  assert.equal(safeCompare("approval-test-secret", "approval-test-secret"), true);
  assert.equal(safeCompare("approval-test-secreT", "approval-test-secret"), false);
  assert.equal(safeCompare({ injected: true }, "approval-test-secret"), false);
  assert.equal(safeCompare(undefined, undefined), false);
});

test("a generate request is trimmed, converted and validated", () => {
  assert.deepEqual(
    parseGenerateInput({
      topic: "  sourdough pricing  ",
      format: "CAROUSEL",
      count: "2",
      autonomy: "REVIEW",
      requestId: "request-1234",
      brandId: "acme",
    }),
    {
      ok: true,
      value: {
        topic: "sourdough pricing",
        format: "CAROUSEL",
        count: 2,
        autonomy: "REVIEW",
        requestId: "request-1234",
        brandId: "acme",
      },
    },
  );
  for (const bad of [
    { count: "2oops" },
    { count: 11 },
    { format: "HTML" },
    { topic: { polluted: true } },
    { topic: "x".repeat(301) },
    { count: 1, brandId: "Bad_Brand" },
  ]) {
    assert.equal(parseGenerateInput(bad).ok, false, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal(parseIdempotencyKey("x".repeat(129)).ok, false);
});

test("a series removes repeated formats and rejects unknown values", () => {
  const series = parseSeriesInput({
    name: " Morning Bakes ",
    pillar: "baking-basics",
    cadence: "daily",
    formatPlan: ["REEL", "REEL", "STORY"],
    autonomy: "SILENT",
    brandId: "acme",
  });
  assert.deepEqual(series.value.formatPlan, ["REEL", "STORY"]);
  assert.equal(series.value.name, "Morning Bakes");
  assert.equal(series.value.brandId, "acme");
  assert.equal(parseSeriesInput({ name: "x", pillar: "p", cadence: "hourly" }).ok, false);
  assert.equal(
    parseSeriesInput({ name: "x", pillar: "p", cadence: "daily", formatPlan: ["BAD"] }).ok,
    false,
  );
});

test("dates and times must exist", () => {
  assert.equal(normalizeDailyTime("9:05"), "09:05");
  assert.equal(normalizeDailyTime("24:00"), null);
  assert.equal(parseISTDateTime("2026-02-29", "10:00").ok, false);
  assert.equal(parseISTDateTime("2028-02-29", "10:00").ok, true);
});

test("a posting slot counts only when it is valid and in the future", () => {
  assert.equal(futurePostAt({ post_at: "not-a-date" }), null);
  assert.equal(futurePostAt({ post_at: "2020-01-01T00:00:00.000Z" }), null);
  assert.equal(
    futurePostAt({ post_at: "2099-08-28T18:00:00+05:30" }).iso,
    "2099-08-28T12:30:00.000Z",
  );
});

test("byte ranges for video seeking", () => {
  assert.deepEqual(parseByteRange("bytes=2-5", 10), { start: 2, end: 5 });
  assert.deepEqual(parseByteRange("bytes=-3", 10), { start: 7, end: 9 });
  assert.deepEqual(parseByteRange("bytes=8-99", 10), { start: 8, end: 9 });
  for (const bad of ["bytes=10-", "bytes=5-2", "bytes=nope", "bytes=0-1,4-5"]) {
    assert.equal(parseByteRange(bad, 10), null, bad);
  }
});
