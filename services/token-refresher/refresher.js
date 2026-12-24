// Keeps the access tokens in Redis working. The posters read them from there.
//
// When Meta's login has expired, a person has to sign in again. The refresher sends them a login
// link on Telegram and waits for the address they land on, which contains the login code.

const { escapeHtml } = require("@contentstudio/shared/html");
const { metaTokenRedisKeys } = require("@contentstudio/shared/tokens");
const { safePlatformErrorMessage } = require("@contentstudio/shared/redact");

const LINKEDIN_KEY = "token:linkedin_access";
const LOGIN_NEEDED_KEY = "signal:meta_reauth_needed"; // set by the worker when Meta refuses a token
const EXTEND_BEFORE_DAYS = 10;
const REMIND_AFTER_MS = 24 * 60 * 60 * 1000;

// Finds the login code in what was pasted: the whole address, a part of it, or only the code.
// Returns null for any other message.
function loginCode(text) {
  const message = String(text || "").trim();
  const parameter = message.match(/(?:^|[?&])code=([^&\s#]+)/);
  if (parameter) {
    try {
      return decodeURIComponent(parameter[1]);
    } catch {
      return parameter[1];
    }
  }
  return /^[A-Za-z0-9_.-]{60,}$/.test(message) ? message : null;
}

function createRefresher({ redis, notify, meta, env = process.env, fetchImpl = fetch }) {
  const keys = metaTokenRedisKeys();
  let loginRequestedAt = -Infinity;

  const log = (message) => console.log(`[token-refresher] ${message}`);
  const tokenFor = async (key, envName) => (await redis.get(key)) || env[envName] || "";

  // The worker can report the same expired login many times, so one link a day is enough.
  async function requestLogin(reason) {
    if (Date.now() - loginRequestedAt < REMIND_AFTER_MS) return;
    loginRequestedAt = Date.now();
    log(`Meta login needed: ${reason}`);
    const sent = await notify(
      `🔐 <b>Meta login needed</b>\n${escapeHtml(reason)}\n\n` +
        `1. <a href="${escapeHtml(meta.loginUrl())}">Sign in</a> as the owner of the page.\n` +
        "2. You land on an almost empty Facebook page. Copy its full address.\n" +
        "3. Paste the address here.",
    );
    if (!sent) {
      log(
        "The login link could not be sent. Set up Telegram, or put a new META_ACCESS_TOKEN in .env",
      );
    }
  }

  async function extendUserToken(token) {
    const days = await meta.daysLeft(token);
    if (days >= EXTEND_BEFORE_DAYS) return;
    const extended = await meta.extendToken(token);
    await redis.set(keys.user, extended.token);
    log(`Meta user token extended to ${Math.round(extended.expiresIn / 86400)} days`);
  }

  async function checkMeta() {
    if (!env.META_APP_ID || !env.META_APP_SECRET) {
      log("Meta skipped: META_APP_ID and META_APP_SECRET are not set");
      return;
    }
    const pageToken = await redis.get(keys.page);
    const pageStatus = pageToken ? await meta.checkToken(pageToken) : "missing";
    const userToken = await tokenFor(keys.user, "META_ACCESS_TOKEN");
    const userStatus = userToken ? await meta.checkToken(userToken) : "missing";
    log(`Meta page token: ${pageStatus}, user token: ${userStatus}`);

    if (userStatus === "valid") await extendUserToken(userToken);

    // The posters prefer the page token. While it works, the user token does not matter.
    if (pageStatus === "valid" || userStatus === "valid") return;
    if (pageStatus === "unknown" || userStatus === "unknown") return;
    await requestLogin(userStatus === "missing" ? "No login yet." : "The login has expired.");
  }

  async function refreshLinkedIn() {
    if (!env.LINKEDIN_REFRESH_TOKEN) {
      log("LinkedIn skipped: LINKEDIN_REFRESH_TOKEN is not set");
      return;
    }
    const response = await fetchImpl("https://www.linkedin.com/oauth/v2/accessToken", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: env.LINKEDIN_REFRESH_TOKEN,
        client_id: env.LINKEDIN_CLIENT_ID || "",
        client_secret: env.LINKEDIN_CLIENT_SECRET || "",
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const data = await response.json();
    if (!data.access_token) throw new Error(`LinkedIn gave no token: ${JSON.stringify(data)}`);
    await redis.set(LINKEDIN_KEY, data.access_token);
    log("LinkedIn token refreshed");

    if (data.refresh_token && data.refresh_token !== env.LINKEDIN_REFRESH_TOKEN) {
      env.LINKEDIN_REFRESH_TOKEN = data.refresh_token; // lost when this process ends
      await notify(
        "⚠️ <b>LinkedIn changed its refresh token</b>\n" +
          "The new one works until the next restart. Before that, run " +
          "<code>node scripts/setup-linkedin-oauth.js</code> and update <code>.env</code>.",
      );
    }
  }

  async function finishLogin(code) {
    const { token, expiresIn } = await meta.redeemCode(code);
    await redis.set(keys.user, token);
    const days = Math.round(expiresIn / 86400);

    // Never use another page's token here: posts would go to the wrong page.
    const pageToken = await meta.pageToken(token, env.META_FB_PAGE_ID);
    if (pageToken) await redis.set(keys.page, pageToken);
    else await redis.del(keys.page);
    loginRequestedAt = -Infinity;
    await notify(
      pageToken
        ? "✅ <b>Meta login works again.</b> Retry the failed posts from the dashboard."
        : `⚠️ <b>Signed in for ${days} days, but without the page.</b>\n` +
            "This login has no access to the page in META_FB_PAGE_ID.",
    );
  }

  async function handleMessage(text) {
    const code = loginCode(text);
    if (!code) return;
    try {
      await finishLogin(code);
    } catch (error) {
      const message = safePlatformErrorMessage(error, { env, secrets: [code] });
      console.error("[token-refresher] Meta login failed:", message);
      await notify(
        `❌ <b>Meta login failed</b>\n<code>${escapeHtml(message.slice(0, 300))}</code>\n\n` +
          "A code works only once and only for a short time. Open the login link again.",
      );
    }
  }

  async function checkSignal() {
    if (!(await redis.get(LOGIN_NEEDED_KEY))) return;
    await redis.del(LOGIN_NEEDED_KEY);
    await requestLogin("Meta refused a post because the login has expired.");
  }

  async function checkAll() {
    for (const [name, check] of [
      ["Meta", checkMeta],
      ["LinkedIn", refreshLinkedIn],
    ]) {
      try {
        await check();
      } catch (error) {
        const message = safePlatformErrorMessage(error, { env });
        console.error(`[token-refresher] ${name}:`, message);
        await notify(
          `⚠️ <b>${name} token check failed</b>\n<code>${escapeHtml(message.slice(0, 300))}</code>`,
        );
      }
    }
  }

  return { checkAll, checkSignal, handleMessage };
}

module.exports = { createRefresher, loginCode };
