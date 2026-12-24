const test = require("node:test");
const assert = require("node:assert/strict");

const { isPermanentError } = require("./permanent-error");

const PERMANENT = [
  "uploadLimitExceeded",
  "Meta API error: Invalid token (code 190)",
  "Session has expired",
  "Container encoding failed: 999",
  "FB video encoding error: VID_999",
  "IG carousel child container creation failed (image 2/3): HTTP 400",
  'Meta API error: {"debug_info":{"retriable":false}}',
  "Posting to groups is off [facebook groups disabled]",
  'YouTube init failed: {"error":{"errors":[{"reason":"quotaExceeded"}]}}',
  'YouTube init failed: {"error":{"errors":[{"reason":"dailyLimitExceeded"}]}}',
  "LinkedIn post failed (HTTP 401) [linkedin permanent]",
];

const TEMPORARY = [
  "",
  "ECONNRESET socket hang up",
  "FB video timed out after 180s: VID_1",
  "YouTube init failed: HTTP 403 forbidden",
  "LinkedIn post failed (HTTP 429)",
];

test("errors that another attempt cannot fix are permanent", () => {
  for (const message of PERMANENT) {
    assert.equal(isPermanentError(new Error(message)), true, message);
  }
  assert.equal(isPermanentError({ retriable: false }), true);
  assert.equal(isPermanentError({ metaError: { retriable: false } }), true);
});

test("everything else is retried", () => {
  for (const message of TEMPORARY) {
    assert.equal(isPermanentError(new Error(message)), false, message);
  }
  assert.equal(isPermanentError({}), false);
  assert.equal(isPermanentError(undefined), false);
});
