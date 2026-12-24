// One shared secret protects the dashboard. API callers send it in the
// `x-approval-secret` header; browsers sign in once and get a cookie holding an
// HMAC of the secret, so the secret itself is never stored in the browser.

const crypto = require("node:crypto");
const { requestExpectsJson } = require("./http");

const SECRET = process.env.APPROVAL_SECRET;
const COOKIE_NAME = "poster_auth";
const SESSION_TOKEN = SECRET
  ? crypto.createHmac("sha256", SECRET).update("poster-session").digest("hex")
  : null;

// Constant-time comparison. Returns false for missing values and for different
// lengths, which timingSafeEqual would otherwise throw on.
function safeCompare(provided, expected) {
  if (
    (typeof provided !== "string" && !Buffer.isBuffer(provided)) ||
    (typeof expected !== "string" && !Buffer.isBuffer(expected)) ||
    !provided ||
    !expected
  )
    return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

if (!SECRET) {
  console.warn("[approval-ui] APPROVAL_SECRET is not set: the dashboard has no login");
}

function requireAuth(req, res, next) {
  if (!SECRET || req.path === "/login") return next();
  if (
    safeCompare(req.headers["x-approval-secret"], SECRET) ||
    safeCompare(req.cookies?.[COOKIE_NAME], SESSION_TOKEN)
  ) {
    return next();
  }
  if (requestExpectsJson(req)) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(401).json({ error: "Approval dashboard authentication required" });
  }
  // 303 prevents a browser from replaying an unauthenticated POST after following
  // the redirect to the login page.
  res.redirect(303, "/login");
}

const LOGIN_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · ContentStudio Social Poster</title>
<style>
  * { box-sizing: border-box }
  body { font-family: -apple-system, sans-serif; background: #0f172a; color: #f1f5f9; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0 }
  form { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 32px; width: 320px; display: flex; flex-direction: column; gap: 12px }
  h1 { margin: 0 0 8px; font-size: 16px }
  input { background: #0f172a; border: 1px solid #334155; color: #f1f5f9; border-radius: 6px; padding: 8px 12px; font-size: 13px }
  button { background: #16a34a; color: #fff; border: none; border-radius: 8px; padding: 9px; font-size: 13px; cursor: pointer }
</style>
</head>
<body>
<form method="POST" action="/login">
  <h1>ContentStudio Social Poster</h1>
  <input type="password" name="secret" placeholder="Approval secret" aria-label="Approval secret" required autofocus>
  <button type="submit">Sign in</button>
</form>
</body>
</html>`;

function mountLogin(app) {
  app.get("/login", (_req, res) => res.send(LOGIN_PAGE));

  app.post("/login", (req, res) => {
    if (!safeCompare(req.body?.secret, SECRET)) return res.redirect(303, "/login");
    res.cookie(COOKIE_NAME, SESSION_TOKEN, {
      httpOnly: true,
      sameSite: "strict",
      ...(process.env.APPROVAL_HTTPS ? { secure: true } : {}),
    });
    res.redirect(303, "/");
  });
}

module.exports = { mountLogin, requireAuth, safeCompare };
