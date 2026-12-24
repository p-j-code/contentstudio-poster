const PLATFORM_SECRET_ENV_KEYS = Object.freeze([
  "META_APP_SECRET",
  "META_ACCESS_TOKEN",
  "META_PAGE_ACCESS_TOKEN",
  "LINKEDIN_CLIENT_SECRET",
  "LINKEDIN_ACCESS_TOKEN",
  "LINKEDIN_REFRESH_TOKEN",
  "YOUTUBE_CLIENT_SECRET",
  "YOUTUBE_REFRESH_TOKEN",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_HUB_BOT_TOKEN",
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY",
  "CONTENT_POSTED_WEBHOOK_SECRET",
  "FACTORY_CONTROL_SECRET",
  "ADMIN_QUEUES_SECRET",
  "APPROVAL_SECRET",
]);

function redactSensitiveText(value, secrets = []) {
  let text = String(value == null ? "" : value);

  // node-fetch errors include the full request URL. Telegram embeds the bot
  // credential in its URL path, so redact it even when the caller did not pass
  // the token separately.
  text = text.replace(
    /https:\/\/api\.telegram\.org\/bot[^/\s]+/gi,
    "https://api.telegram.org/bot[REDACTED]",
  );
  text = text.replace(
    /([?&](?:access_token|refresh_token|client_secret|code|appsecret_proof|api[_-]?key|token|x-amz-signature|x-amz-credential|x-amz-security-token)=)[^&#\s]+/gi,
    "$1[REDACTED]",
  );
  text = text.replace(/(Authorization:\s*(?:Bearer|OAuth)\s+)[^\s,;]+/gi, "$1[REDACTED]");
  text = text.replace(
    /((?:"|')?(?:access_token|refresh_token|client_secret|appsecret_proof|api[_-]?key|token|x-amz-signature|x-amz-credential|x-amz-security-token)(?:"|')?\s*[:=]\s*(?:"|'))[^"']+/gi,
    "$1[REDACTED]",
  );
  text = text.replace(
    /(\b(?:access_token|refresh_token|client_secret|appsecret_proof|api[_-]?key|token|x-amz-signature|x-amz-credential|x-amz-security-token)\s*=\s*)[^&,;\s]+/gi,
    "$1[REDACTED]",
  );

  for (const secret of [...secrets].sort((a, b) => String(b).length - String(a).length)) {
    if (typeof secret !== "string" || secret.length < 4) continue;
    text = text.split(secret).join("[REDACTED]");
  }
  return text;
}

function safeErrorMessage(error, secrets = []) {
  return redactSensitiveText(error && error.message ? error.message : error, secrets);
}

function safePlatformErrorMessage(error, options = {}) {
  const env = options.env || process.env;
  const extraSecrets = Array.isArray(options.secrets) ? options.secrets : [];
  const configuredSecrets = PLATFORM_SECRET_ENV_KEYS.map((key) => env && env[key]);
  return safeErrorMessage(error, [...configuredSecrets, ...extraSecrets]);
}

module.exports = {
  PLATFORM_SECRET_ENV_KEYS,
  redactSensitiveText,
  safeErrorMessage,
  safePlatformErrorMessage,
};
