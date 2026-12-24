// Telegram: optional notifications, and reading messages for the two services that take commands.
// Without a bot token and a chat id, notify() does nothing.

const { safeErrorMessage } = require("./redact");

const RETRY_DELAY_MS = 5000;
const LONG_POLL_SECONDS = 25;

async function callTelegram(token, method, body, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  const response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`Telegram API returned HTTP ${response.status}`);
  return response.json();
}

function sendMessage(token, chatId, text, options) {
  const message = { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true };
  return callTelegram(token, "sendMessage", message, options);
}

// Resolves to true when Telegram accepted the message. Never throws: a failed
// notification must not affect posting.
async function notify(message, { fetchImpl, logger = console } = {}) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return false;
  try {
    await sendMessage(token, chatId, message, { fetchImpl });
    return true;
  } catch (e) {
    // Telegram puts the bot token in the URL, and fetch errors quote the URL.
    logger.error("[telegram] send failed:", safeErrorMessage(e, [token]));
    return false;
  }
}

// Calls onMessage(chatId, text) for every text message from an allowed chat, until stop() is
// called. Anyone can write to a bot, so all other chats are ignored.
function listen({ token, allowedChats, onMessage, fetchImpl, label = "telegram" }) {
  const logError = (what, e) => console.error(`[${label}] ${what}:`, safeErrorMessage(e, [token]));
  const allowed = new Set([...allowedChats].map(String));
  let running = true;
  let offset = 0;

  async function poll() {
    const { result = [] } = await callTelegram(
      token,
      "getUpdates",
      { offset, timeout: LONG_POLL_SECONDS, allowed_updates: ["message"] },
      { fetchImpl, timeoutMs: (LONG_POLL_SECONDS + 5) * 1000 },
    );
    for (const { update_id: updateId, message } of result) {
      offset = updateId + 1; // tells Telegram that this message was received
      const chatId = String(message?.chat?.id);
      if (!message?.text || !allowed.has(chatId)) continue;
      Promise.resolve()
        .then(() => onMessage(chatId, message.text))
        .catch((e) => logError("message failed", e));
    }
  }

  (async () => {
    while (running) {
      try {
        await poll();
      } catch (e) {
        logError("polling failed", e);
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS).unref());
      }
    }
  })();
  return {
    stop: () => {
      running = false;
    },
  };
}

module.exports = { listen, notify, sendMessage };
