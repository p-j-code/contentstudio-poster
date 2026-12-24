// What the dashboard renders, and what its actions do to the content folder.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { ROOT, exists, formPost, seed, startDashboard } = require("./helpers");
const shared = require("@contentstudio/shared");
const { renderPage } = require("../views/page");
const { renderFlash } = require("../views/panels");

const request = startDashboard();
const piece = (state, folderName, metadata, files, log) =>
  seed(state, folderName, { metadata, files, log });

test("health is public, the dashboard and its assets are not", async () => {
  assert.equal((await request("/health", { auth: false })).status, 200);
  const page = await request("/", { auth: false });
  assert.equal(page.status, 303);
  assert.equal(page.headers.get("location"), "/login");
  assert.equal((await request("/assets/js/main.js", { auth: false })).status, 303);
});

test("every stylesheet and script the page refers to is served", async () => {
  const html = await (await request("/")).text();
  const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
  assert.ok(assets.length >= 3);
  for (const asset of assets) assert.equal((await request(asset)).status, 200, asset);
});

test("signing in with the right secret sets a cookie that opens the dashboard", async () => {
  const wrong = await request("/login", { auth: false, ...formPost({ secret: "nope" }) });
  assert.equal(wrong.headers.get("location"), "/login");
  assert.equal(wrong.headers.get("set-cookie"), null);

  const right = await request("/login", {
    auth: false,
    ...formPost({ secret: process.env.APPROVAL_SECRET }),
  });
  assert.equal(right.headers.get("location"), "/");
  const cookie = right.headers.get("set-cookie").split(";")[0];
  assert.equal(cookie.includes(process.env.APPROVAL_SECRET), false);
  assert.equal((await request("/", { auth: false, headers: { cookie } })).status, 200);
});

test("the page shell carries its landmarks, nav state and refresh control", async () => {
  const html = await (await request("/")).text();
  assert.match(html, /<main class="shell" id="work">/, "content lives in a <main> landmark");
  assert.match(html, /class="skip-link"/, "a skip link precedes the header");
  assert.match(html, /<nav class="app-nav"/, "primary nav is a nav landmark");
  assert.match(
    html,
    /class="nav-link active" href="\/"[^>]*aria-current="page"/,
    "the current page is marked",
  );
  assert.match(html, /id="refreshToggle"/, "the background reload can be paused");
  assert.match(html, /id="refreshNow"/, "the background reload can be triggered on demand");
  assert.match(html, /id="cmdSearch"/, "search is present");
  assert.match(html, /id="cmdBrand"/, "approval content can be filtered by brand");
  assert.match(html, /id="cmdSort"/, "sort is present");
  assert.match(html, /id="cmdPageSize"/, "page size is adjustable");
});

test("the queue page marks itself as the active nav item", () => {
  // Rendered directly, because GET /queue needs Redis.
  const html = renderPage("<div></div>", { nav: "queue" });
  assert.match(html, /class="nav-link active" href="\/queue"[^>]*aria-current="page"/);
  assert.match(html, /class="nav-link" href="\/">Dashboard<\/a>/);
});

test("a card is self-describing: media stage, format, and filter/sort keys", async () => {
  piece(
    "PENDING",
    "acme__ui-reel",
    {
      id: "ui-reel",
      title: "Sourdough starter explained",
      format: "REEL",
      createdAt: "2026-06-01T00:00:00.000Z",
    },
    { "video.mp4": "not-a-real-video" },
  );

  const html = await (await request("/")).text();

  assert.match(html, /data-folder="acme__ui-reel"/);
  assert.match(html, /data-format="REEL"/, "format drives the filter chips");
  assert.match(html, /data-brand="acme"/, "the folder namespace drives a safe brand filter");
  assert.match(
    html,
    new RegExp(`data-created="${Date.parse("2026-06-01T00:00:00.000Z")}"`),
    "createdAt drives sorting",
  );
  assert.match(
    html,
    /data-search="[^"]*sourdough starter explained[^"]*"/,
    "a lowered haystack drives search",
  );
  assert.match(html, /class="card-media"[\s\S]*?data-kind="video"/, "the card has a media stage");
  assert.match(html, /data-platforms="[^"]*instagram[^"]*"/, "target platforms ride on the stage");
  assert.match(html, /class="fmt-chip f-REEL"/, "the format is visible without opening anything");
});

test("a piece with its own posting slot offers Approve & Schedule for that slot", async () => {
  piece(
    "PENDING",
    "acme-offers__prepared-reel",
    {
      id: "prepared-reel",
      title: "Diwali pre-order reminder",
      format: "REEL",
      createdAt: "2026-08-28T06:30:00.000Z",
      post_at: "2099-08-28T12:30:00.000Z",
    },
    { "video.mp4": "not-a-real-video" },
  );

  const html = await (await request("/")).text();
  assert.match(html, /Approve &amp; Schedule/);
  assert.match(html, /Intended post:/);
  assert.match(html, /28 Aug 2099/);
  assert.match(html, /6:00 pm IST/i);
  assert.match(html, /schedule it for 28 Aug 2099, 6:00 pm IST/i);
});

test("a carousel card advertises its image count and its real target platforms", async () => {
  piece(
    "PENDING",
    "acme__ui-carousel",
    {
      id: "ui-carousel",
      title: "Six ways to keep bread fresh",
      format: "CAROUSEL",
      media: { images: ["card_1.png", "card_2.png", "card_3.png"] },
    },
    { "card_1.png": "a", "card_2.png": "b", "card_3.png": "c" },
  );

  const html = await (await request("/")).text();
  const card = html.slice(html.indexOf('data-folder="acme__ui-carousel"'));

  assert.match(card, /data-kind="carousel"/);
  assert.match(card, /data-imagecount="3"/);
  assert.match(card, /3 cards/, "the card count is on the thumbnail");
  // A carousel is never posted to YouTube, so the preview must not offer that tab.
  const platforms = /data-platforms="([^"]*)"/.exec(card)[1];
  assert.equal(platforms.includes("youtube"), false, "platform tabs follow jobsForFormat");
  assert.ok(platforms.includes("instagram"));
});

test("captions are fetched on demand, never inlined into the card", async () => {
  piece(
    "PENDING",
    "acme__ui-caps",
    { id: "ui-caps", title: "Caption test", format: "REEL" },
    { "captions/instagram.txt": "secret instagram copy", "video.mp4": "x" },
  );

  const html = await (await request("/")).text();
  assert.equal(
    html.includes("secret instagram copy"),
    false,
    "caption text must not ship inside the dashboard HTML",
  );

  const res = await request("/api/piece/acme__ui-caps/captions");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.captions.instagram, "secret instagram copy");
});

test("the captions endpoint refuses a piece outside the content root", async () => {
  const res = await request("/api/piece/" + encodeURIComponent("../../etc") + "/captions");
  assert.equal(res.status, 404);
});

test("every mutating action has a result banner, not a silent redirect", () => {
  const cases = {
    posted: /Approved and queued/,
    scheduled: /Scheduled/,
    retried: /Re-queued the failed platforms/,
    republished: /Pending Approval/,
    requeued: /Pending Approval/,
    noop: /Nothing to retry/,
  };
  for (const [done, re] of Object.entries(cases)) {
    const html = renderFlash({ done, n: 6 });
    assert.match(html, re, `?done=${done} should explain what happened`);
    assert.match(html, /class="flash ok"/);
  }
  const bulk = renderFlash({ done: "bulk", n: 4, skipped: 2 });
  assert.match(bulk, /<b>4<\/b> piece\(s\)/);
  assert.match(bulk, /<b>2<\/b> were skipped/);
  assert.match(bulk, /class="flash err"/, "a partially-failed bulk run must not read as a success");
  assert.equal(renderFlash({}), "", "no banner without a result to report");
});

test("republish is refused for a piece that is still pending", async () => {
  piece(
    "PENDING",
    "acme__ui-pending",
    { id: "ui-pending", title: "Still pending", format: "REEL" },
    { "video.mp4": "x" },
  );
  const res = await request("/republish", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ folderName: "acme__ui-pending" }).toString(),
  });
  assert.equal(res.status, 409);
});

test("sections and cards are keyed by stable ids, not by heading text", async () => {
  const html = await (await request("/")).text();
  assert.match(html, /<section class="section" data-section="PENDING">/);
  assert.match(html, /<details class="section-details" data-section="PENDING"/);
  assert.match(html, /data-section="PUBLISHED"/);
});

test("removing a pending piece moves it to Deleted and keeps its files", async () => {
  piece(
    "PENDING",
    "acme__ui-remove",
    { id: "ui-remove", title: "Remove me", format: "REEL" },
    { "video.mp4": "x", "captions/instagram.txt": "keep me" },
  );

  const res = await request("/delete", formPost({ folderName: "acme__ui-remove" }));
  assert.equal(res.status, 303);
  assert.match(res.headers.get("location"), /done=removed/);
  assert.equal(exists("PENDING", "acme__ui-remove"), false);
  assert.equal(exists("DELETED", "acme__ui-remove"), true);
  assert.equal(
    exists("DELETED", "acme__ui-remove", "video.mp4"),
    true,
    "removal is a move, not a delete — the media must survive",
  );

  const log = JSON.parse(
    fs.readFileSync(path.join(ROOT, "DELETED", "acme__ui-remove", "publish_log.json"), "utf8"),
  );
  assert.equal(log.deleted_from, "PENDING", "the origin is recorded so a restore is explainable");
  assert.ok(log.state_history.some((h) => h.state === "DELETED"));
});

test("a removed piece is still previewable and still serves its captions", async () => {
  const caps = await request("/api/piece/acme__ui-remove/captions");
  assert.equal(caps.status, 200);
  assert.equal(
    (await caps.json()).captions.instagram,
    "keep me",
    "you cannot judge whether to restore something you are not allowed to look at",
  );
  const video = await request("/preview/acme__ui-remove/video");
  assert.equal(video.status, 200);
});

test("a removed piece is invisible to the live state machine", () => {
  // Because currentStateOf returns null, approve, retry and republish all refuse it.
  assert.equal(shared.currentStateOf("acme__ui-remove"), null);
  assert.equal(shared.getFolderPath("acme__ui-remove"), null);
});

test("restoring puts the piece back in Pending", async () => {
  const res = await request("/restore", formPost({ folderName: "acme__ui-remove" }));
  assert.equal(res.status, 303);
  assert.match(res.headers.get("location"), /done=restored/);
  assert.equal(exists("PENDING", "acme__ui-remove"), true);
  assert.equal(exists("DELETED", "acme__ui-remove"), false);
  assert.equal(shared.currentStateOf("acme__ui-remove"), "PENDING");
});

test("in-progress and published pieces refuse removal", async () => {
  piece(
    "IN_PROGRESS",
    "acme__ui-live",
    { id: "ui-live", title: "Live", format: "REEL" },
    {},
    { status: "queued", published: {} },
  );
  piece(
    "PUBLISHED",
    "acme__ui-done",
    { id: "ui-done", title: "Done", format: "REEL" },
    {},
    { status: "published", published: {} },
  );

  const live = await request("/delete", formPost({ folderName: "acme__ui-live" }));
  assert.equal(
    live.status,
    409,
    "a piece with live queue jobs must not vanish underneath the worker",
  );
  assert.match(await live.text(), /IN_PROGRESS/);

  const done = await request("/delete", formPost({ folderName: "acme__ui-done" }));
  assert.equal(done.status, 409, "a published piece is the record of something already posted");
  assert.equal(exists("PUBLISHED", "acme__ui-done"), true);
});

test("permanent delete needs an explicit confirmation and only touches Deleted", async () => {
  piece(
    "PENDING",
    "acme__ui-purge",
    { id: "ui-purge", title: "Purge me", format: "REEL" },
    { "video.mp4": "x" },
  );
  await request("/delete", formPost({ folderName: "acme__ui-purge" }));
  assert.equal(exists("DELETED", "acme__ui-purge"), true);

  const unconfirmed = await request(
    "/delete-permanent",
    formPost({ folderName: "acme__ui-purge" }),
  );
  assert.equal(unconfirmed.status, 400);
  assert.equal(exists("DELETED", "acme__ui-purge"), true, "an unconfirmed purge must be a no-op");

  // A live piece is not reachable through the purge route at all — it resolves only
  // inside the Deleted directory.
  const live = await request(
    "/delete-permanent",
    formPost({ folderName: "acme__ui-live", confirm: "DELETE" }),
  );
  assert.equal(live.status, 404);
  assert.equal(exists("IN_PROGRESS", "acme__ui-live"), true);

  const traversal = await request(
    "/delete-permanent",
    formPost({ folderName: "../PENDING", confirm: "DELETE" }),
  );
  assert.equal(traversal.status, 404);
  assert.equal(exists("PENDING"), true, "the state directories must survive a traversal attempt");

  const ok = await request(
    "/delete-permanent",
    formPost({ folderName: "acme__ui-purge", confirm: "DELETE" }),
  );
  assert.equal(ok.status, 303);
  assert.match(ok.headers.get("location"), /done=purged/);
  assert.equal(exists("DELETED", "acme__ui-purge"), false);
});

test("bulk remove reports how many it could not take", async () => {
  piece("PENDING", "acme__ui-bulk-a", { id: "a", title: "A", format: "REEL" });
  piece("PENDING", "acme__ui-bulk-b", { id: "b", title: "B", format: "REEL" });
  const res = await request("/delete-bulk", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams([
      ["folderNames[]", "acme__ui-bulk-a"],
      ["folderNames[]", "acme__ui-bulk-b"],
      ["folderNames[]", "acme__ui-live"], // IN_PROGRESS — must be skipped, not fail the batch
    ]).toString(),
  });
  assert.equal(res.status, 303);
  const loc = res.headers.get("location");
  assert.match(loc, /done=removedBulk/);
  assert.match(loc, /n=2/);
  assert.match(loc, /skipped=1/);
  assert.equal(exists("DELETED", "acme__ui-bulk-a"), true);
  assert.equal(exists("IN_PROGRESS", "acme__ui-live"), true);
});

test("the Deleted section renders with restore and permanent-delete controls", async () => {
  const html = await (await request("/")).text();
  assert.match(html, /data-section="DELETED"/);
  assert.match(html, /<h2>Deleted<\/h2>/);
  const card = html.slice(html.indexOf('data-folder="acme__ui-bulk-a"'));
  assert.match(card, /action="\/restore"/);
  assert.match(
    card,
    /class="purge-form"/,
    "the purge form is class-tagged for the typed confirmation",
  );
});

test("each state folder is scanned once per render", async () => {
  piece(
    "PUBLISHED",
    "acme__ui-published",
    { id: "ui-pub", title: "Published piece", format: "REEL" },
    { "video.mp4": "x" },
    { status: "published", published: { instagram_reel: { posted_at: new Date().toISOString() } } },
  );

  const realReaddir = fs.readdirSync;
  const scans = [];
  fs.readdirSync = function (dir, ...rest) {
    if (String(dir).startsWith(ROOT)) scans.push(String(dir));
    return realReaddir.call(fs, dir, ...rest);
  };
  try {
    await (await request("/")).text();
  } finally {
    fs.readdirSync = realReaddir;
  }
  const perState = {};
  for (const dir of scans) perState[dir] = (perState[dir] || 0) + 1;
  for (const [dir, n] of Object.entries(perState)) {
    assert.ok(n <= 2, `state dir ${path.basename(dir)} scanned ${n} times in one render`);
  }
});
