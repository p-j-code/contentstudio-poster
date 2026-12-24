const test = require("node:test");
const assert = require("node:assert/strict");

const { listen, notify } = require("./telegram");

const TOKEN = "123456789:not_a_real_token";
const answer = (body, status = 200) => new Response(JSON.stringify(body), { status });

test.afterEach(() => {
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_CHAT_ID;
});

test("notify does nothing until Telegram is set up", async () => {
  const fetchImpl = async () => assert.fail("nothing may be sent");
  assert.equal(await notify("hello", { fetchImpl }), false);
});

test("a failed notification is logged without the bot token and never throws", async () => {
  process.env.TELEGRAM_BOT_TOKEN = TOKEN;
  process.env.TELEGRAM_CHAT_ID = "42";
  const lines = [];
  const logger = { error: (...parts) => lines.push(parts.join(" ")) };
  const fetchImpl = async (url) => {
    throw new Error(`request to ${url} failed`);
  };
  assert.equal(await notify("hello", { fetchImpl, logger }), false);
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /not_a_real_token/);
  assert.match(lines[0], /bot\[REDACTED\]/);
});

test("only messages from allowed chats are read, and each one is confirmed", async (t) => {
  const offsets = [];
  const updates = [
    { update_id: 7, message: { chat: { id: 666 }, text: "from a stranger" } },
    { update_id: 8, message: { chat: { id: 42 }, text: "/status" } },
    { update_id: 9, message: { chat: { id: 42 } } },
  ];
  const received = [];
  let bot;
  await new Promise((resolve) => {
    bot = listen({
      token: TOKEN,
      allowedChats: ["42"],
      onMessage: (chatId, text) => received.push([chatId, text]),
      fetchImpl: async (_url, { body }) => {
        offsets.push(JSON.parse(body).offset);
        if (offsets.length === 1) return answer({ ok: true, result: updates });
        resolve();
        bot.stop();
        return answer({ ok: true, result: [] });
      },
    });
    t.after(() => bot.stop());
  });
  assert.deepEqual(received, [["42", "/status"]]);
  assert.deepEqual(offsets, [0, 10]);
});
