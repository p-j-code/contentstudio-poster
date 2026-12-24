// Runs the real Express app on a free port against a temporary content folder.
// Requiring this file sets the environment, so it must come before any app module.

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "contentstudio-poster-"));
process.env.CONTENT_ROOT = ROOT;
process.env.APPROVAL_SECRET = "approval-test-secret";
for (const state of ["PENDING", "IN_PROGRESS", "PUBLISHED", "FAILED"]) {
  fs.mkdirSync(path.join(ROOT, state), { recursive: true });
}
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const exists = (...parts) => fs.existsSync(path.join(ROOT, ...parts));

// Creates a piece in the given state. `files` maps file names to their content.
function seed(state, folderName, { metadata, log, files = {} } = {}) {
  const folderPath = path.join(ROOT, state, folderName);
  fs.mkdirSync(folderPath, { recursive: true });
  const written = {
    "_metadata.json": JSON.stringify(
      metadata || { id: folderName, title: `Title ${folderName}`, format: "REEL" },
    ),
    "publish_log.json": JSON.stringify(log || { status: "pending_approval", published: {} }),
    ...files,
  };
  for (const [name, body] of Object.entries(written)) {
    const file = path.join(folderPath, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  return folderPath;
}

function removePiece(state, folderName) {
  fs.rmSync(path.join(ROOT, state, folderName), { recursive: true, force: true });
}

function sessionCookie() {
  const token = crypto
    .createHmac("sha256", process.env.APPROVAL_SECRET)
    .update("poster-session")
    .digest("hex");
  return `poster_auth=${token}`;
}

async function close(server) {
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeIdleConnections?.();
  await closed;
}

// Starts the dashboard and returns request(path, options). `auth` is "header" (the
// default), "cookie" or false.
function startDashboard() {
  let base;
  let server;
  test.before(async () => {
    const { app } = require("../index");
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  test.after(() => close(server));

  return function request(urlPath, { auth = "header", ...init } = {}) {
    const headers = new Headers(init.headers || {});
    if (auth === "header") headers.set("x-approval-secret", process.env.APPROVAL_SECRET);
    if (auth === "cookie") headers.set("cookie", sessionCookie());
    return fetch(base + urlPath, { redirect: "manual", ...init, headers });
  };
}

const formPost = (fields) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

const jsonPost = (body, headers = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

module.exports = { ROOT, close, exists, formPost, jsonPost, removePiece, seed, startDashboard };
