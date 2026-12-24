const test = require("node:test");
const assert = require("node:assert/strict");

const { graph, metaApiError, waitForFBVideo } = require("./meta-api");
const { isPermanentError } = require("../permanent-error");
const { resp, getToken } = require("./fakes");

// Runs timers at once, so that polling does not slow the tests down.
function withFastTimers(t) {
  const { setTimeout } = global;
  global.setTimeout = (fn) => setTimeout(fn, 0);
  t.after(() => {
    global.setTimeout = setTimeout;
  });
}

function statusResponses(...statuses) {
  let i = 0;
  const fetchImpl = async () =>
    resp({ status: { video_status: statuses[Math.min(i++, statuses.length - 1)] } });
  return { fetchImpl, getToken };
}

test("graph sends the token in the address for GET and in the body for POST", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, ...options });
    return resp({ id: "1" });
  };
  await graph("me", { fields: "id" }, "GET", { fetchImpl, getToken });
  await graph("me/feed", { message: "Fresh bread" }, "POST", { fetchImpl, getToken });
  assert.match(calls[0].url, /\/me\?fields=id&access_token=t$/);
  assert.deepEqual(JSON.parse(calls[1].body), { message: "Fresh bread", access_token: "t" });
});

test("waitForFBVideo returns true once the video is ready", async (t) => {
  withFastTimers(t);
  const deps = statusResponses("processing", "processing", "ready");
  assert.equal(await waitForFBVideo("VID_1", 30000, deps), true);
});

test("waitForFBVideo throws a permanent error when Facebook rejects the video", async () => {
  await assert.rejects(waitForFBVideo("VID_1", 5000, statusResponses("error")), (error) => {
    assert.match(error.message, /FB video encoding error:/);
    assert.equal(isPermanentError(error), true);
    return true;
  });
});

test("waitForFBVideo returns false on a timeout, because the video is already published", async () => {
  assert.equal(await waitForFBVideo("VID_1", 0, statusResponses("processing")), false);
});

test("metaApiError keeps what Meta says about retrying", () => {
  const errorData = {
    retriable: false,
    details: "request was rejected before retry",
    blame_field_specs: [["media_type"]],
  };
  const error = metaApiError({
    message: "Invalid media",
    type: "OAuthException",
    code: 100,
    error_subcode: 2207052,
    is_transient: false,
    error_data: errorData,
  });

  assert.equal(error.name, "MetaApiError");
  assert.equal(error.code, 100);
  assert.equal(error.retriable, false);
  assert.deepEqual(error.metaError.errorData, errorData);
  assert.equal(error.metaError.errorSubcode, 2207052);
  assert.equal(error.metaError.isTransient, false);
  assert.equal(isPermanentError(error), true);

  const transient = metaApiError({
    message: "Try later",
    code: 2,
    error_data: { retriable: true, details: "temporary" },
  });
  assert.equal(transient.retriable, true);
  assert.equal(isPermanentError(transient), false);
});
