const test = require("node:test");
const assert = require("node:assert/strict");

const { failMsg, successMsg } = require("./messages");

test("a failure message contains no access token", () => {
  const error = new Error(
    "request to https://graph.facebook.com/media?access_token=page-token-from-redis failed",
  );
  const message = failMsg("ig_reel", "Storing bread", error);
  assert.doesNotMatch(message, /page-token-from-redis/);
  assert.match(message, /access_token=\[REDACTED\]/);
});

test("titles and errors cannot break the message's HTML", () => {
  assert.match(successMsg("youtube", "Bread <3 & butter"), /Bread &lt;3 &amp; butter/);
  assert.match(failMsg("youtube", "Bread", new Error("<html>502</html>")), /&lt;html&gt;502/);
});
