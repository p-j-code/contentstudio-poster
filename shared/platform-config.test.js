const test = require("node:test");
const assert = require("node:assert/strict");

const {
  metaGraphVersion,
  metaGraphBase,
  facebookGroupPostingEnabled,
} = require("./platform-config");

test("Meta Graph version defaults to v26.0 and accepts a validated override", () => {
  assert.equal(metaGraphVersion({}), "v26.0");
  assert.equal(metaGraphVersion({ META_GRAPH_VERSION: "v25.0" }), "v25.0");
  assert.equal(metaGraphBase({ META_GRAPH_VERSION: "v26.0" }), "https://graph.facebook.com/v26.0");
  assert.throws(() => metaGraphVersion({ META_GRAPH_VERSION: "26" }), /expected vNN\.0/);
});

test("Facebook group posting is disabled unless explicitly opted in", () => {
  assert.equal(facebookGroupPostingEnabled({}), false);
  assert.equal(facebookGroupPostingEnabled({ FB_GROUP_POSTING_ENABLED: "false" }), false);
  assert.equal(facebookGroupPostingEnabled({ FB_GROUP_POSTING_ENABLED: "true" }), true);
});
