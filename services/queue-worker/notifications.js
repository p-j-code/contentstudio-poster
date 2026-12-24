// Telegram messages from the worker. They are never awaited: a slow or unreachable
// Telegram must not hold up a post, because the worker handles one job at a time.

const { DEFAULT_BRAND, STATES, parsePieceKey } = require("@contentstudio/shared");
const { escapeHtml } = require("@contentstudio/shared/html");
const { notify } = require("@contentstudio/shared/telegram");
const { failMsg, successMsg } = require("./messages");

function send(folderName, message) {
  const { brand } = parsePieceKey(folderName);
  void notify(brand === DEFAULT_BRAND ? message : `[${brand}] ${message}`);
}

function notifyPosted(folderName, label, title, isRepublish) {
  send(folderName, successMsg(label, title, isRepublish));
}

function notifyFailed(folderName, label, title, message) {
  send(folderName, failMsg(label, title, message));
}

function notifyLoginExpired(folderName, label, title) {
  send(
    folderName,
    `🔐 <b>Meta token expired</b> — ${escapeHtml(label)}\n<i>"${escapeHtml(title)}"</i>\n\n` +
      "A re-authorization link follows in this chat. After signing in, retry the failed posts from the dashboard.",
  );
}

// `result` comes from finishPiece().
function notifyFinished(folderName, title, result) {
  if (!result?.moved) return;
  const { state, successCount, failCount, targetCount } = result;
  if (state === STATES.FAILED) {
    send(
      folderName,
      `❌ <b>All platforms failed</b>\n"${escapeHtml(title)}" — 0/${targetCount} posted → FAILED`,
    );
  } else if (failCount === 0) {
    send(
      folderName,
      `🎉 <b>All ${targetCount} platforms posted</b>\n"${escapeHtml(title)}" → PUBLISHED`,
    );
  } else {
    send(
      folderName,
      `⚠️ <b>Partially posted</b>\n"${escapeHtml(title)}" → PUBLISHED\n${successCount}/${targetCount} succeeded · ${failCount} failed — retry from the dashboard.`,
    );
  }
}

module.exports = { notifyFailed, notifyFinished, notifyLoginExpired, notifyPosted };
