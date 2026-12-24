const test = require("node:test");
const assert = require("node:assert/strict");

const { seed } = require("./helpers");
const shared = require("@contentstudio/shared");
const { allowedChats, createHubBot, startHubBot } = require("../hub-bot");

const SERIES = {
  id: "11112222-aaaa",
  name: "Morning Bakes",
  pillar: "baking-basics",
  cadence: "daily",
  formatPlan: ["REEL"],
  paused: false,
};

// A bot whose replies, factory calls and approvals are captured.
function harness(overrides = {}) {
  const sent = [];
  const factoryCalls = [];
  const approved = [];
  const bot = createHubBot({
    send: async (_chatId, text) => sent.push(text),
    factoryFetch: async (path, init) => {
      factoryCalls.push({ path, init });
      const bodies = {
        "/generate": { mode: "topic", pieceIds: ["abcd1234ef"] },
        "/series": { series: [SERIES] },
      };
      return { ok: true, body: bodies[path] || { ok: true } };
    },
    approvePending: async ({ folderName }) => {
      approved.push(folderName);
      shared.moveToState(folderName, "IN_PROGRESS", "test");
    },
    fetchImpl: async () => {
      throw new Error("offline");
    },
    ...overrides,
  });
  const say = async (text) => {
    await bot.handle("chat-1", text);
    return sent.at(-1);
  };
  return { say, factoryCalls, approved };
}

test("/help lists the commands and unknown commands point to it", async () => {
  const { say } = harness();
  const help = await say("/help");
  assert.match(help, /\/generate/);
  assert.match(help, /\/approve/);
  assert.equal(await say("/help@contentstudio_bot"), help);
  assert.match(await say("/nope"), /Unknown command/);
});

test("/generate sends the topic with an idempotency key", async () => {
  const { say, factoryCalls } = harness();
  assert.match(await say("/generate festive cake boxes"), /Generating 1 piece.*abcd1234/);
  const payload = JSON.parse(factoryCalls[0].init.body);
  assert.equal(payload.topic, "festive cake boxes");
  assert.ok(payload.requestId);
  assert.equal(factoryCalls[0].init.headers["idempotency-key"], payload.requestId);
});

test("/series lists series, and an id prefix is enough to run one", async () => {
  const { say, factoryCalls } = harness();
  assert.match(await say("/series"), /Morning Bakes.*baking-basics/);
  assert.match(await say("/seriesrun 1111"), /✅ seriesrun/);
  assert.ok(factoryCalls.some((call) => call.path === "/series/11112222-aaaa/run"));
  assert.match(await say("/seriesdelete 9999"), /No series matching/);
});

test("a prefix that matches two series changes neither", async () => {
  const calls = [];
  const { say } = harness({
    factoryFetch: async (path) => {
      calls.push(path);
      return { ok: true, body: { series: [SERIES, { ...SERIES, id: "11113333-bbbb" }] } };
    },
  });
  assert.match(await say("/seriesdelete 1111"), /More than one series/);
  assert.deepEqual(calls, ["/series"]);
});

test("/postmode changes the auto-approve settings", async () => {
  const { say } = harness();
  assert.match(await say("/postmode policy"), /ON/);
  assert.equal(shared.readAutoApproveConfig().enabled, true);
  assert.equal(shared.readAutoApproveConfig().mode, "policy");
  await say("/postmode off");
  assert.equal(shared.readAutoApproveConfig().enabled, false);
});

test("/autopost changes the daily time and rejects impossible ones", async () => {
  const { say } = harness();
  assert.match(await say("/autopost on 09:30"), /09:30/);
  const saved = shared.readAutoScheduleConfig();
  assert.equal(saved.enabled, true);
  assert.equal(saved.time, "09:30");
  assert.match(await say("/autopost on 29:99"), /real 24-hour/);
  assert.deepEqual(shared.readAutoScheduleConfig(), saved);
});

test("/pending lists pieces and /approve hands them over", async () => {
  seed("PENDING", "acme__bread-storage");
  seed("PENDING", "acme__bread-storage-2");
  const { say, approved } = harness();
  assert.match(await say("/pending"), /acme__bread-storage/);
  assert.match(await say("/approve acme__bread-storage"), /Approved 1\/1/);
  assert.deepEqual(approved, ["acme__bread-storage"], "an exact key wins over a prefix");
  assert.match(await say("/approve acme__nothing"), /No pending piece/);
});

test("/status reports all three services", async () => {
  const { say } = harness();
  assert.match(await say("/status"), /Content factory: up · Outreach agent: down/);
});

test("/outreach sends the admin token in a header", async () => {
  const requests = [];
  const { say } = harness({
    outreachBase: "http://outreach.test/",
    outreachToken: "admin-token",
    fetchImpl: async (url, init) => {
      requests.push({ url, headers: init.headers });
      return new Response(JSON.stringify({ waiting: 2 }), { status: 200 });
    },
  });
  assert.match(await say("/outreach"), /up[\s\S]*waiting/);
  const queues = requests.find((request) => request.url.endsWith("/admin/queues"));
  assert.equal(queues.headers["x-contentstudio-admin-token"], "admin-token");
});

test("the bot does not start without a list of allowed chats", (t) => {
  t.mock.method(console, "error", () => {});
  process.env.TELEGRAM_HUB_BOT_TOKEN = "123:test";
  delete process.env.TELEGRAM_HUB_ALLOWED_CHAT_IDS;
  delete process.env.TELEGRAM_CHAT_ID;
  assert.equal(startHubBot({}), null);
  delete process.env.TELEGRAM_HUB_BOT_TOKEN;
  assert.deepEqual([...allowedChats({ TELEGRAM_HUB_ALLOWED_CHAT_IDS: " 42, 43 ," })], ["42", "43"]);
});
