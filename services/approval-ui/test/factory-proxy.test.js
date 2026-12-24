// The dashboard's proxy to the content factory, against a fake factory that records
// exactly what it receives.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

process.env.FACTORY_CONTROL_SECRET = "factory-test-secret";
process.env.FACTORY_PROXY_TIMEOUT_MS = "70";
process.env.FACTORY_GENERATE_TIMEOUT_MS = "90";
process.env.FACTORY_SERIES_RUN_TIMEOUT_MS = "90";
const { close, startDashboard } = require("./helpers");

let upstreamHandler;
let upstreamCalls = [];
const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", async () => {
    const call = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    };
    upstreamCalls.push(call);
    try {
      await upstreamHandler(call, res);
    } catch (error) {
      if (!res.headersSent) sendJson(res, 500, { error: error.message });
    }
  });
});

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function defaultUpstream(call, res) {
  const { pathname } = new URL(call.url, "http://factory.test");
  const route = `${call.method} ${pathname}`;
  if (route === "GET /brands") {
    return sendJson(res, 200, { brands: [{ id: "acme", name: "Acme" }] });
  }
  if (route === "GET /pillars") {
    return sendJson(res, 200, { pillars: [{ id: "baking-basics", label: "Baking basics" }] });
  }
  if (route === "GET /series") return sendJson(res, 200, { series: [] });
  if (route === "GET /pieces") return sendJson(res, 200, { pieces: [] });
  if (route === "POST /generate") {
    return sendJson(res, 200, { mode: "topic", pieceIds: ["piece-1"] });
  }
  if (route === "POST /series") return sendJson(res, 200, { id: "series-1" });
  if (/^POST \/series\/[^/]+\/(pause|run|delete)$/.test(route)) {
    return sendJson(res, 200, { ok: true });
  }
  return sendJson(res, 404, { error: "not found" });
}

let factoryFetch;
test.before(async () => {
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  process.env.FACTORY_CONTROL_URL = `http://127.0.0.1:${upstream.address().port}`;
  ({ factoryFetch } = require("../lib/factory-client"));
});
const request = startDashboard();
test.after(() => close(upstream));

test.beforeEach(() => {
  upstreamCalls = [];
  upstreamHandler = defaultUpstream;
});

test("brands are listed, and an invalid entry is refused", async () => {
  const listed = await request("/factory/brands");
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).brands, [{ id: "acme", name: "Acme" }]);

  upstreamHandler = (_call, res) =>
    sendJson(res, 200, { brands: [{ id: "Bad/Id", name: "Acme" }] });
  assert.equal((await request("/factory/brands")).status, 502);
});

test("pillars are requested for a validated brand", async () => {
  const scoped = await request("/factory/pillars?brandId=acme");
  assert.equal(scoped.status, 200);
  assert.equal(upstreamCalls[0].url, "/pillars?brandId=acme");

  upstreamCalls = [];
  const invalid = await request("/factory/pillars?brandId=Bad%2FBrand");
  assert.equal(invalid.status, 400);
  assert.equal(upstreamCalls.length, 0);
});

test("without a login, API calls get 401 JSON and form posts are sent to the login page", async () => {
  const api = await request("/factory/series", { auth: false });
  assert.equal(api.status, 401);
  assert.match(api.headers.get("content-type"), /json/);
  assert.match((await api.json()).error, /authentication required/);

  const form = await request("/factory/generate", {
    auth: false,
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "format=REEL&count=1&autonomy=SILENT",
  });
  assert.equal(form.status, 303);
  assert.equal(form.headers.get("location"), "/login");
  assert.equal(upstreamCalls.length, 0);
});

test("the proxy sets the control secret itself and refuses redirects and non-JSON replies", async () => {
  const result = await factoryFetch("/series", {
    headers: { "x-contentstudio-control-secret": "attacker-choice" },
  });
  assert.equal(result.ok, true);
  assert.equal(upstreamCalls[0].headers["x-contentstudio-control-secret"], "factory-test-secret");

  upstreamCalls = [];
  upstreamHandler = (call, res) => {
    if (call.url === "/series") {
      res.writeHead(302, { location: `${process.env.FACTORY_CONTROL_URL}/secret-capture` });
      return res.end();
    }
    return sendJson(res, 200, { captured: true });
  };
  const redirected = await request("/factory/series");
  assert.equal(redirected.status, 502);
  assert.equal(
    upstreamCalls.some((call) => call.url === "/secret-capture"),
    false,
  );

  upstreamHandler = (_call, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<script>steal()</script>");
  };
  const nonJson = await request("/factory/series");
  assert.equal(nonJson.status, 502);
  assert.match((await nonJson.json()).error, /non-JSON/);
});

test("a slow factory gives a 502 that repeats the request id, so the call can be retried", async () => {
  upstreamHandler = () => {}; // never answers, so the client has to give up
  const response = await request("/factory/generate", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": "timeout-request-123",
    },
    body: JSON.stringify({ topic: "a slow topic", count: 1, requestId: "timeout-request-123" }),
  });
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.match(body.error, /timed out/);
  assert.equal(body.requestId, "timeout-request-123");
  assert.equal(upstreamCalls[0].headers["idempotency-key"], "timeout-request-123");
});

test("generate rejects bad input and forwards one clean, idempotent payload", async () => {
  const invalid = await request("/factory/generate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ count: "1oops", format: "REEL" }),
  });
  assert.equal(invalid.status, 400);
  assert.equal(upstreamCalls.length, 0);

  const valid = await request("/factory/generate", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "generate-request-1" },
    body: JSON.stringify({
      topic: "  bread storage ",
      format: "REEL",
      count: "2",
      autonomy: "SILENT",
      requestId: "generate-request-1",
    }),
  });
  assert.equal(valid.status, 200);
  const call = upstreamCalls[0];
  assert.equal(call.headers["x-contentstudio-control-secret"], "factory-test-secret");
  assert.equal(call.headers["idempotency-key"], "generate-request-1");
  assert.deepEqual(JSON.parse(call.body), {
    topic: "bread storage",
    format: "REEL",
    count: 2,
    autonomy: "SILENT",
    requestId: "generate-request-1",
  });
  assert.equal((await valid.json()).requestId, "generate-request-1");
});

test("a generate form waits for the factory's answer and reports the real count", async () => {
  upstreamHandler = (_call, res) => sendJson(res, 200, { mode: "board", pieceIds: ["p1", "p2"] });
  const ok = await request("/factory/generate", {
    auth: "cookie",
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "format=CAROUSEL&count=2&autonomy=REVIEW&requestId=browser-request-1",
  });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get("location"), "/?gen=ok&n=2");

  upstreamHandler = (_call, res) => sendJson(res, 500, { error: "provider failed" });
  const failed = await request("/factory/generate", {
    auth: "cookie",
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "format=REEL&count=1&autonomy=SILENT&requestId=browser-request-2",
  });
  assert.equal(failed.status, 303);
  assert.equal(failed.headers.get("location"), "/?gen=err&rid=browser-request-2");
});

test("series actions validate their input and pass on useful errors", async () => {
  const badCreate = await request("/factory/series", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "x", pillar: "p", cadence: "hourly" }),
  });
  assert.equal(badCreate.status, 400);
  assert.equal(upstreamCalls.length, 0);

  const created = await request("/factory/series", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: " Morning Bakes ",
      pillar: "baking-basics",
      cadence: "daily",
      formatPlan: ["REEL", "STORY"],
      autonomy: "SILENT",
    }),
  });
  assert.equal(created.status, 200);
  const createdPayload = JSON.parse(upstreamCalls[0].body);
  assert.match(
    createdPayload.requestId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );
  assert.equal(upstreamCalls[0].headers["idempotency-key"], createdPayload.requestId);
  assert.equal((await created.json()).requestId, createdPayload.requestId);
  assert.deepEqual(createdPayload, {
    name: "Morning Bakes",
    pillar: "baking-basics",
    cadence: "daily",
    formatPlan: ["REEL", "STORY"],
    autonomy: "SILENT",
    requestId: createdPayload.requestId,
  });

  upstreamCalls = [];
  const paused = await request("/factory/series/series-1/pause", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ paused: false }),
  });
  assert.equal(paused.status, 200);
  assert.deepEqual(JSON.parse(upstreamCalls[0].body), { paused: false });

  const invalidPause = await request("/factory/series/series-1/pause", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ paused: "sometimes" }),
  });
  assert.equal(invalidPause.status, 400);

  const run = await request("/factory/series/series-1/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(run.status, 200);
  const deleted = await request("/factory/series/series-1/delete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(deleted.status, 200);

  upstreamHandler = (_call, res) => sendJson(res, 409, { error: "not in error status" });
  const retryConflict = await request("/factory/pieces/piece-1/retry", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(retryConflict.status, 409);
  assert.match((await retryConflict.json()).error, /not in error status/);
});

test("malformed JSON fails clearly in both directions", async () => {
  const malformed = await request("/factory/series", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  });
  assert.equal(malformed.status, 400);
  assert.match(malformed.headers.get("content-type"), /json/);

  upstreamHandler = (_call, res) => sendJson(res, 200, { series: [null] });
  const invalidShape = await request("/factory/series");
  assert.equal(invalidShape.status, 502);
  assert.match((await invalidShape.json()).error, /invalid series response/);
});
