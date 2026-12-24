const test = require("node:test");
const assert = require("node:assert/strict");

const { redactSensitiveText, safeErrorMessage, safePlatformErrorMessage } = require("./redact");

test("redacts Telegram bot URL credentials and explicit secrets", () => {
  const token = "123456789:FAKE_sensitive_bot_token";
  const raw =
    `request to https://api.telegram.org/bot${token}/sendMessage failed; ` +
    `Authorization: Bearer ${token}`;
  const safe = redactSensitiveText(raw, [token]);
  assert.equal(safe.includes(token), false);
  assert.match(safe, /bot\[REDACTED\]/);
  assert.match(safe, /Bearer \[REDACTED\]/);
});

test("redacts token-bearing query parameters from Error messages", () => {
  const safe = safeErrorMessage(
    new Error("GET https://graph.test/me?access_token=secret-value&x=1"),
  );
  assert.equal(safe.includes("secret-value"), false);
  assert.match(safe, /access_token=\[REDACTED\]/);
});

test("platform errors redact a thrown access_token URL and configured secrets", () => {
  const configuredSecret = "configured-meta-secret";
  const thrownUrlSecret = "redis-page-token-not-present-in-env";
  const safe = safePlatformErrorMessage(
    new Error(
      `request to https://graph.facebook.test/me?fields=id&access_token=${thrownUrlSecret} failed: ${configuredSecret}`,
    ),
    { env: { META_PAGE_ACCESS_TOKEN: configuredSecret } },
  );

  assert.equal(safe.includes(thrownUrlSecret), false);
  assert.equal(safe.includes(configuredSecret), false);
  assert.match(safe, /access_token=\[REDACTED\]/);
  assert.match(safe, /failed: \[REDACTED\]/);
});
