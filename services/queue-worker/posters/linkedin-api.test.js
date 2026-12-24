const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");

const {
  apiVersion,
  decodeJsonResponse,
  normalizeEtag,
  parseCurlResponse,
  redactDetail,
  requestJson,
  statusIsPermanent,
  uploadFile,
  urlForLog,
} = require("./linkedin-api");
const { isPermanentError } = require("../permanent-error");
const { makeImages } = require("./fakes");

const POSTS_URL = "https://api.linkedin.com/rest/posts";
const getToken = async () => "secret-token";

test("the API version has a default, can be changed and is checked", () => {
  assert.equal(apiVersion({}), "202604");
  assert.equal(apiVersion({ LINKEDIN_API_VERSION: "202605" }), "202605");
  assert.throws(() => apiVersion({ LINKEDIN_API_VERSION: "v2026-04" }), /expected YYYYMM/);
});

test("only errors that will not pass by themselves are permanent", () => {
  for (const status of [400, 401, 403, 422, 426]) assert.equal(statusIsPermanent(status), true);
  for (const status of [404, 408, 429, 500, 503, null]) {
    assert.equal(statusIsPermanent(status), false);
  }
});

test("the id of a new post is read from the header, after a proxy's own headers", () => {
  const raw =
    "HTTP/1.1 200 Connection established\r\n\r\n" +
    "HTTP/2 201\r\nx-restli-id: urn:li:share:123\r\ncontent-length: 0\r\n\r\n";
  assert.deepEqual(parseCurlResponse(raw), {
    status: 201,
    headers: { "x-restli-id": "urn:li:share:123", "content-length": "0" },
    body: "",
  });
  assert.deepEqual(decodeJsonResponse(POSTS_URL, raw), { id: "urn:li:share:123" });
});

test("API errors say whether another attempt makes sense", () => {
  const decode = (status, body) => () =>
    decodeJsonResponse(POSTS_URL, `HTTP/2 ${status}\r\n\r\n${body}`);
  assert.throws(decode(401, '{"message":"Expired"}'), (error) => isPermanentError(error));
  assert.throws(decode(426, '{"code":"NONEXISTENT_VERSION"}'), (error) => isPermanentError(error));
  assert.throws(decode(429, '{"message":"Slow down"}'), (error) => !isPermanentError(error));
  assert.throws(decode(502, "<html>Bad gateway</html>"), (error) => !isPermanentError(error));
});

test("tokens and signed addresses stay out of messages", () => {
  const url = "https://upload.example.com/video/part?sig=signature#part";
  assert.equal(urlForLog(url), "https://upload.example.com/video/part");
  const detail = redactDetail(`curl ${url} Authorization: Bearer secret-token`, {
    url,
    token: "secret-token",
  });
  assert.doesNotMatch(detail, /signature|secret-token/);
  assert.match(detail, /upload\.example\.com\/video\/part/);
});

test("ETags lose their quotes", () => {
  assert.equal(normalizeEtag('"part-one"'), "part-one");
  assert.equal(normalizeEtag('W/"part-two"'), "part-two");
  assert.equal(normalizeEtag(undefined), "");
});

test("curl sends requests and files as intended", async (t) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const { method, headers } = req;
      requests.push({ method, headers, body: Buffer.concat(chunks).toString() });
      res.writeHead(201, { "x-restli-id": "urn:li:share:1", etag: '"part-1"' });
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { dir, paths } = makeImages(1);
  t.after(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  });
  const url = `http://127.0.0.1:${server.address().port}/rest/posts`;
  const post = { commentary: 'Say "fresh"\nand \\ mean it: \u0928\u092e\u0938\u094d\u0924\u0947' };

  const created = await requestJson(
    url,
    post,
    null,
    { "LinkedIn-Version": "202604" },
    { getToken },
  );
  assert.deepEqual(created, { id: "urn:li:share:1" });
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].headers.authorization, "Bearer secret-token");
  assert.equal(requests[0].headers["linkedin-version"], "202604");
  assert.deepEqual(JSON.parse(requests[0].body), post);

  assert.deepEqual(await uploadFile(url, paths[0], { withToken: false }), { etag: "part-1" });
  assert.equal(requests[1].method, "PUT");
  assert.equal(requests[1].headers.authorization, undefined);
  assert.equal(requests[1].body, fs.readFileSync(paths[0], "utf8"));
});
