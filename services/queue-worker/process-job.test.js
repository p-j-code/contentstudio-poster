// A piece's way through the worker, with a temporary content folder and a local webhook
// receiver. No queue and no platform is involved.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "contentstudio-worker-"));
process.env.CONTENT_ROOT = ROOT;
process.env.CONTENT_POSTED_WEBHOOK_SECRET = "webhook-test-secret";
delete process.env.TELEGRAM_BOT_TOKEN;

const { UnrecoverableError } = require("bullmq");
const shared = require("@contentstudio/shared");
const tokens = require("@contentstudio/shared/tokens");
const { makeUploadCheckpoint } = require("./checkpoint");
const { POSTERS, postPiece } = require("./dispatch");
const { handleFailedJob } = require("./failed-job");
const instagram = require("./posters/instagram");
const { processJob, toJobError } = require("./process-job");

const REEL_JOBS = ["ig_reel", "fb_reel", "linkedin", "youtube"];
const received = [];
const receiver = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    received.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
});

test.before(async () => {
  shared.ensureStateDirs();
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  process.env.CONTENT_POSTED_WEBHOOK_URL = `http://127.0.0.1:${receiver.address().port}`;
});
test.after(async () => {
  await new Promise((resolve) => {
    receiver.close(resolve);
    receiver.closeAllConnections();
  });
  fs.rmSync(ROOT, { recursive: true, force: true });
});
test.beforeEach(() => {
  process.env.DRY_RUN = "true";
  received.length = 0;
});

function seedPiece(folderName, { jobs = REEL_JOBS } = {}) {
  const folderPath = path.join(ROOT, "IN_PROGRESS", folderName);
  fs.mkdirSync(folderPath, { recursive: true });
  fs.writeFileSync(path.join(folderPath, "video.mp4"), "not a real video");
  fs.writeFileSync(
    path.join(folderPath, "_metadata.json"),
    JSON.stringify({ id: "bread_storage_01", title: "How to store bread", format: "REEL" }),
  );
  fs.writeFileSync(
    path.join(folderPath, "publish_log.json"),
    JSON.stringify({
      status: "queued",
      content_id: "bread_storage_01",
      cta_token: "bread-01",
      target_jobs: jobs.map((job) => shared.LOG_KEY[job]),
      published: {},
    }),
  );
  return folderPath;
}

const makeJob = (folderName, jobType, extra = {}) => ({
  data: { folderName, jobType, title: "How to store bread" },
  opts: { attempts: 5 },
  attemptsMade: 5,
  ...extra,
});

async function until(condition) {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const logOf = (state, folderName) => shared.readPublishLog(path.join(ROOT, state, folderName));

test("a dry run takes a piece to PUBLISHED and sends one signed webhook", async () => {
  const folderName = "acme__2026-01-15-bread-storage";
  seedPiece(folderName);

  for (const jobType of REEL_JOBS.slice(0, -1)) await processJob(makeJob(folderName, jobType));
  assert.equal(shared.currentStateOf(folderName), "IN_PROGRESS", "one platform is still open");
  assert.equal(received.length, 0);

  await processJob(makeJob(folderName, REEL_JOBS.at(-1)));
  assert.equal(shared.currentStateOf(folderName), "PUBLISHED");
  await until(() => received.length > 0);

  const [{ url, headers, body }] = received;
  assert.equal(url, "/webhook/content-posted");
  const expected = crypto.createHmac("sha256", "webhook-test-secret").update(body).digest("hex");
  assert.equal(headers["x-contentstudio-signature"], `sha256=${expected}`);
  const payload = JSON.parse(body);
  assert.equal(payload.brand, "acme");
  assert.equal(payload.content_id, "bread_storage_01");
  assert.equal(payload.cta_token, "bread-01");
  assert.equal(payload.posts.length, 4);

  // The queue may deliver a job twice.
  assert.deepEqual(await processJob(makeJob(folderName, "ig_reel")), { skipped: true });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(received.length, 1);
  assert.equal(logOf("PUBLISHED", folderName).published.instagram_reel.dry_run, true);
});

test("a piece that failed on one platform is still PUBLISHED, and says so", async () => {
  const folderName = "acme__partial";
  seedPiece(folderName, { jobs: ["ig_reel", "youtube"] });
  await processJob(makeJob(folderName, "ig_reel"));
  await handleFailedJob(makeJob(folderName, "youtube"), new UnrecoverableError("quotaExceeded"));

  assert.equal(shared.currentStateOf(folderName), "PUBLISHED");
  const log = logOf("PUBLISHED", folderName);
  assert.equal(log.published.youtube.permanent, true);
  assert.equal(log.errors.length, 1);
  await until(() => received.length > 0);
  assert.deepEqual(
    JSON.parse(received[0].body).posts.map((post) => post.platform),
    ["instagram_reel"],
  );
});

test("a piece that failed everywhere goes to FAILED without a webhook", async () => {
  const folderName = "acme__all-failed";
  seedPiece(folderName, { jobs: ["youtube"] });
  await handleFailedJob(makeJob(folderName, "youtube"), new UnrecoverableError("quotaExceeded"));
  assert.equal(shared.currentStateOf(folderName), "FAILED");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(received.length, 0);
});

test("a failure that will be retried changes nothing", async () => {
  const folderName = "acme__retrying";
  seedPiece(folderName, { jobs: ["youtube"] });
  await handleFailedJob(
    makeJob(folderName, "youtube", { attemptsMade: 1 }),
    new Error("socket hang up"),
  );
  assert.equal(shared.currentStateOf(folderName), "IN_PROGRESS");
  assert.deepEqual(logOf("IN_PROGRESS", folderName).published, {});
});

test("an expired Meta login asks the token refresher for a new one", async () => {
  const folderName = "acme__expired";
  seedPiece(folderName, { jobs: ["ig_reel"] });
  let requested = 0;
  await handleFailedJob(
    makeJob(folderName, "ig_reel"),
    new UnrecoverableError("Meta error code 190: Session has expired"),
    {
      requestLogin: async () => {
        requested += 1;
      },
    },
  );
  assert.equal(requested, 1);
  assert.equal(shared.currentStateOf(folderName), "FAILED");
});

test("a missing folder and missing media fail with a clear message", async () => {
  await assert.rejects(processJob(makeJob("acme__nowhere", "ig_reel")), /Folder not found/);
  const folderPath = seedPiece("acme__no-video");
  fs.rmSync(path.join(folderPath, "video.mp4"));
  await assert.rejects(
    processJob(makeJob("acme__no-video", "ig_reel"), { waitMs: 20, pollMs: 5 }),
    /Media for "acme__no-video" not found/,
  );
});

test("a second account is refused on platforms that support only one", async () => {
  seedPiece("acme__second-account");
  const job = makeJob("acme__second-account", "youtube");
  job.data.accountKey = "acme-recipes";
  await assert.rejects(processJob(job), (error) => error instanceof UnrecoverableError);
});

test("every job type has a poster, and an unknown one is an error", async () => {
  assert.deepEqual(Object.keys(POSTERS).sort(), Object.values(shared.JOBS).sort());
  await assert.rejects(postPiece({ jobType: "fax" }), /Unknown job type/);
});

test("without DRY_RUN the poster receives the media, caption and account", async (t) => {
  process.env.DRY_RUN = "";
  const folderName = "acme__real-dispatch";
  const folderPath = seedPiece(folderName, { jobs: ["ig_reel"] });
  fs.mkdirSync(path.join(folderPath, "captions"));
  fs.writeFileSync(path.join(folderPath, "captions", "instagram.txt"), "Keep it cut side down.");
  process.env.META_IG_USER_ID = "1000";
  t.after(() => delete process.env.META_IG_USER_ID);
  t.mock.method(tokens, "getMetaToken", async () => "page-token");
  const post = t.mock.method(instagram, "postIGReel", async () => ({ media_id: "2000" }));

  await processJob(makeJob(folderName, "ig_reel"));
  const [video, caption, thumbnail, options] = post.mock.calls[0].arguments;
  assert.equal(path.basename(video), "video.mp4");
  assert.equal(caption, "Keep it cut side down.");
  assert.equal(thumbnail, null);
  assert.equal(options.igUserId, "1000");
  assert.equal(logOf("PUBLISHED", folderName).published.instagram_reel.media_id, "2000");
});

test("a platform that was never set up fails at once, without a request", async (t) => {
  process.env.DRY_RUN = "";
  t.after(() => ["META_IG_USER_ID", "LINKEDIN_PERSON_URN"].forEach((id) => delete process.env[id]));
  t.mock.method(tokens, "getMetaToken", async () => "");
  t.mock.method(tokens, "getLinkedInToken", async () => "");
  const posters = Object.keys(POSTERS).map((jobType) =>
    t.mock.method(POSTERS, jobType, async () => assert.fail("no request expected")),
  );
  const failsFor = async (jobType, setting) => {
    seedPiece("acme__no-accounts");
    await assert.rejects(processJob(makeJob("acme__no-accounts", jobType)), (error) => {
      assert.ok(error instanceof UnrecoverableError, "it must not be tried again");
      assert.match(error.message, new RegExp(`missing in .env: ${setting}\\b`));
      return true;
    });
  };

  await failsFor("ig_reel", "META_IG_USER_ID");
  await failsFor("fb_reel", "META_FB_PAGE_ID");
  await failsFor("linkedin", "LINKEDIN_PERSON_URN");
  await failsFor("youtube", "YOUTUBE_CLIENT_ID");

  process.env.META_IG_USER_ID = "1000";
  process.env.LINKEDIN_PERSON_URN = "urn:li:person:1";
  await failsFor("ig_reel", "META_ACCESS_TOKEN");
  await failsFor("linkedin", "LINKEDIN_ACCESS_TOKEN");
  assert.ok(posters.every((poster) => poster.mock.callCount() === 0));
});

test("an upload checkpoint survives a restart", () => {
  const folderPath = seedPiece("acme__checkpoint");
  const first = makeUploadCheckpoint(folderPath, "instagram_carousel");
  first.saveChildIds(["a", "b"]);
  first.saveParentId("p");
  first.savePostAction("thumbnail");
  first.savePostAction("comment");

  const resumed = makeUploadCheckpoint(folderPath, "instagram_carousel").load();
  assert.deepEqual(resumed.childIds, ["a", "b"]);
  assert.equal(resumed.parentId, "p");
  assert.equal(resumed.publishedId, null);
  assert.deepEqual(Object.keys(resumed.postActions), ["thumbnail", "comment"]);
  assert.deepEqual(makeUploadCheckpoint(folderPath, "facebook_album").load().childIds, []);
});

test("tokens never reach the error that is stored in Redis", () => {
  const error = new Error("GET https://graph.facebook.test/me?access_token=secret-token failed");
  error.code = "ECONNRESET";
  const redacted = toJobError(error);
  assert.equal(redacted.message.includes("secret-token"), false);
  assert.equal(redacted.stack.includes("secret-token"), false);
  assert.equal(redacted.code, "ECONNRESET");

  const plain = new Error("socket hang up");
  assert.equal(toJobError(plain), plain);
  assert.ok(toJobError(new Error("quotaExceeded")) instanceof UnrecoverableError);
});
