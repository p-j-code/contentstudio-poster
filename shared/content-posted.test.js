const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  buildContentPostedPayload,
  drainContentPostedOutbox,
  fireContentPostedBg,
  isContentPostedOutboxError,
  outboxPaths,
  prepareContentPostedDelivery,
} = require("./content-posted");
const { DEFAULT_BRAND } = require("./index");

const PIECE = "acme__2026-01-15-bread-storage";
const SECRET = "a-shared-secret";
const SETTINGS = {
  CONTENT_POSTED_WEBHOOK_URL: "https://outreach.example/",
  CONTENT_POSTED_WEBHOOK_SECRET: SECRET,
  CONTENT_POSTED_RETRY_BASE_MS: "1",
  CONTENT_POSTED_RETRY_MAX_MS: "5",
};
const accepted = { ok: true, status: 200, json: async () => ({ ok: true }) };

test.beforeEach((t) => {
  const outbox = fs.mkdtempSync(path.join(os.tmpdir(), "poster-outbox-"));
  Object.assign(process.env, SETTINGS, { CONTENT_POSTED_OUTBOX_DIR: outbox });
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
});
test.afterEach(() => {
  fs.rmSync(process.env.CONTENT_POSTED_OUTBOX_DIR, { recursive: true, force: true });
  for (const name of [...Object.keys(SETTINGS), "CONTENT_POSTED_OUTBOX_DIR"])
    delete process.env[name];
});

const at = "2026-01-15T09:30:00.000Z";
const publishLog = () => ({
  content_id: "2026-01-15-bread-storage",
  cta_token: "bread_storage_01",
  pillar: "education",
  format: "REEL",
  auto_post_policy: "review",
  published: {
    instagram_reel: {
      media_id: "ig-1",
      container_id: "c-1",
      url: "https://ig.example/1",
      posted_at: at,
    },
    youtube: { video_id: "yt-1", url: "https://yt.example/1", posted_at: at },
  },
});

// Collects the requests and answers each one with the next reply. An Error is thrown.
function receiver(...replies) {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, ...options });
    const reply = replies.length > 1 ? replies.shift() : replies[0];
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { requests, fetchImpl };
}

const readPending = (delivery) =>
  JSON.parse(fs.readFileSync(outboxPaths(delivery.delivery_id).pending, "utf8"));
const wasDelivered = (delivery) => fs.existsSync(outboxPaths(delivery.delivery_id).delivered);

// Runs the pump as if the wait for the next attempt were over.
const drainLater = (delivery, options) =>
  drainContentPostedOutbox({
    deliveryIds: [delivery.delivery_id],
    nowMs: Date.now() + 60_000,
    ...options,
  });

// ── The message ───────────────────────────────────────────────────────────────

test("the message describes the piece and its posts", () => {
  assert.deepEqual(buildContentPostedPayload(PIECE, publishLog()), {
    brand: "acme",
    account_key: "default",
    content_id: "2026-01-15-bread-storage",
    pillar: "education",
    format: "REEL",
    cta_token: "bread_storage_01",
    posts: [
      {
        platform: "instagram_reel",
        platform_post_id: "ig-1",
        permalink: "https://ig.example/1",
        posted_at: at,
      },
      {
        platform: "youtube",
        platform_post_id: "yt-1",
        permalink: "https://yt.example/1",
        posted_at: at,
      },
    ],
  });
});

test("the post id is found under each platform's own name", () => {
  for (const field of ["media_id", "post_id", "story_id", "urn", "video_id", "id"]) {
    const { posts } = buildContentPostedPayload(PIECE, {
      published: { a_platform: { [field]: "post-1", posted_at: at } },
    });
    assert.equal(posts[0].platform_post_id, "post-1", field);
  }
});

test("missing values are sent as null", () => {
  const { posts, ...piece } = buildContentPostedPayload("bread-storage", {
    published: { linkedin: { posted_at: at } },
  });
  assert.deepEqual(piece, {
    brand: DEFAULT_BRAND,
    account_key: "default",
    content_id: null,
    pillar: null,
    format: null,
    cta_token: null,
  });
  assert.equal(posts[0].platform_post_id, null);
  assert.equal(posts[0].permalink, null);
});

test("platforms that failed are left out", () => {
  const log = publishLog();
  log.published.youtube = { permanent: true, error: "quotaExceeded", failed_at: at };
  const platforms = buildContentPostedPayload(PIECE, log).posts.map((post) => post.platform);
  assert.deepEqual(platforms, ["instagram_reel"]);
});

// ── Sending ───────────────────────────────────────────────────────────────────

test("the signature covers exactly the bytes that are sent", async () => {
  const { requests, fetchImpl } = receiver(accepted);
  await fireContentPostedBg(PIECE, publishLog(), fetchImpl);
  const [{ url, method, headers, body }] = requests;
  assert.equal(url, "https://outreach.example/webhook/content-posted");
  assert.equal(method, "POST");
  assert.equal(headers["Content-Type"], "application/json");
  const signature = crypto.createHmac("sha256", SECRET).update(body).digest("hex");
  assert.equal(headers["X-ContentStudio-Signature"], `sha256=${signature}`);
  const { delivery_id, ...message } = JSON.parse(body);
  assert.match(delivery_id, /^content-posted-v1-[0-9a-f]{64}$/);
  assert.deepEqual(message, buildContentPostedPayload(PIECE, publishLog()));
});

test("nothing is sent without an address, without a secret or without posts", async () => {
  const { requests, fetchImpl } = receiver(accepted);
  await fireContentPostedBg(PIECE, { published: { youtube: { permanent: true } } }, fetchImpl);
  delete process.env.CONTENT_POSTED_WEBHOOK_SECRET;
  await fireContentPostedBg(PIECE, publishLog(), fetchImpl);
  process.env.CONTENT_POSTED_WEBHOOK_URL = "";
  await fireContentPostedBg(PIECE, publishLog(), fetchImpl);
  assert.equal(requests.length, 0);
});

test("a delivery that was accepted is not sent again", async () => {
  const { requests, fetchImpl } = receiver(accepted);
  await fireContentPostedBg(PIECE, publishLog(), fetchImpl);
  await fireContentPostedBg(PIECE, publishLog(), fetchImpl);
  assert.equal(requests.length, 1);
});

// ── When something goes wrong ─────────────────────────────────────────────────

for (const [problem, reply] of [
  ["the connection fails", new Error("connection refused")],
  ["the receiver has an error", { ok: false, status: 503 }],
  // The outreach agent answers 200 to a wrong signature, so that strangers learn nothing.
  [
    "the receiver ignores it",
    { ok: true, status: 200, json: async () => ({ ok: true, skipped: "bad_signature" }) },
  ],
]) {
  test(`a delivery is kept and repeated when ${problem}`, async () => {
    const { requests, fetchImpl } = receiver(reply, accepted);
    await fireContentPostedBg(PIECE, publishLog(), fetchImpl);
    const delivery = prepareContentPostedDelivery(PIECE, publishLog());
    assert.equal(readPending(delivery).attempts, 1);
    assert.equal(wasDelivered(delivery), false);

    assert.deepEqual(await drainLater(delivery, { fetchImpl }), { delivered: 1 });
    assert.equal(wasDelivered(delivery), true);
    assert.equal(requests[1].body, requests[0].body, "the receiver can recognise the repeat");
  });
}

test("after a crash, a prepared delivery is sent only if the piece was published", async () => {
  const { requests, fetchImpl } = receiver(accepted);
  const delivery = prepareContentPostedDelivery(PIECE, publishLog());
  const moved = { fetchImpl, isPublished: () => true };
  const notMoved = { fetchImpl, isPublished: () => false };
  assert.deepEqual(await drainLater(delivery, notMoved), { uncommitted: 1 });
  assert.equal(requests.length, 0);
  assert.deepEqual(await drainLater(delivery, moved), { delivered: 1 });
});

test("two processes do not send the same delivery at the same time", async () => {
  const delivery = prepareContentPostedDelivery(PIECE, publishLog());
  let answer;
  const { requests, fetchImpl } = receiver(new Promise((resolve) => (answer = resolve)));
  const options = { fetchImpl, isPublished: () => true };
  const first = drainLater(delivery, options);
  assert.deepEqual(await drainLater(delivery, options), { locked: 1 });
  answer(accepted);
  assert.deepEqual(await first, { delivered: 1 });
  assert.equal(requests.length, 1);
});

test("a full or broken disk is reported as an outbox error, not as a failed post", () => {
  const file = path.join(process.env.CONTENT_POSTED_OUTBOX_DIR, "a-file");
  fs.writeFileSync(file, "x");
  const outbox = process.env.CONTENT_POSTED_OUTBOX_DIR;
  process.env.CONTENT_POSTED_OUTBOX_DIR = path.join(file, "outbox");
  try {
    assert.throws(
      () => prepareContentPostedDelivery(PIECE, publishLog()),
      isContentPostedOutboxError,
    );
  } finally {
    process.env.CONTENT_POSTED_OUTBOX_DIR = outbox;
  }
});
