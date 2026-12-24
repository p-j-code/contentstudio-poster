// Wording of the Telegram notifications the queue worker sends.

const { escapeHtml } = require("@contentstudio/shared/html");
const { safePlatformErrorMessage } = require("@contentstudio/shared/redact");

const PLATFORM_EMOJI = {
  ig_reel: "📸",
  ig_story: "🔄",
  fb_reel: "👍",
  fb_story: "🔄",
  linkedin: "💼",
  youtube: "▶️",
};

function successMsg(platform, title, isRepublish) {
  const tag = isRepublish ? " <i>(republish)</i>" : "";
  return `${PLATFORM_EMOJI[platform] || "✅"} <b>Posted!</b>${tag}\n<b>${escapeHtml(platform)}</b> → ${escapeHtml(title)}`;
}

function failMsg(platform, title, error) {
  return `❌ <b>Failed!</b>\n<b>${escapeHtml(platform)}</b> → ${escapeHtml(title)}\n<code>${escapeHtml(safePlatformErrorMessage(error))}</code>`;
}

module.exports = { failMsg, successMsg };
