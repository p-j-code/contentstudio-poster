// Checks the platform tokens every six hours and handles a new Meta login over Telegram.

require("dotenv").config();
const { createClient } = require("redis");
const { redisUrl } = require("@contentstudio/shared/redis-connection");
const { safePlatformErrorMessage } = require("@contentstudio/shared/redact");
const { listen, notify } = require("@contentstudio/shared/telegram");
const { createMetaOAuth } = require("./meta-oauth");
const { createRefresher } = require("./refresher");

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const SIGNAL_INTERVAL_MS = 10_000;

const logError = (error) => console.error("[token-refresher]", safePlatformErrorMessage(error));

async function main() {
  const redis = createClient({ url: redisUrl() });
  redis.on("error", logError); // the client reconnects by itself
  await redis.connect();

  const refresher = createRefresher({ redis, notify, meta: createMetaOAuth() });
  await refresher.checkAll();
  setInterval(refresher.checkAll, CHECK_INTERVAL_MS);
  setInterval(() => refresher.checkSignal().catch(logError), SIGNAL_INTERVAL_MS);

  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chatId } = process.env;
  if (token && chatId) {
    listen({
      token,
      allowedChats: [chatId],
      onMessage: (_chatId, text) => refresher.handleMessage(text),
      label: "token-refresher",
    });
  }
}

main().catch((error) => {
  logError(error);
  process.exit(1);
});
