// Access tokens for the posters. The token refresher keeps current tokens in Redis; the
// environment is only the starting value, used until the refresher has run once.
//
// For Meta, a page token is preferred over a user token: page tokens do not expire on
// their own, while a user token lasts 60 days.

const { redisUrl } = require("./redis-connection");
const { DEFAULT_ACCOUNT_KEY, normalizeAccountKey } = require("./index");

// One shared client. The connect promise is stored before it is awaited, so concurrent
// callers wait for the same connection instead of each opening (and leaking) their own.
let redis = null;
let _connectPromise = null;

async function getRedis() {
  if (redis?.isReady) return redis;

  if (!_connectPromise) {
    const { createClient } = require("redis"); // only needed once a token is read
    redis = createClient({
      url: redisUrl(),
      socket: { reconnectStrategy: (retries) => Math.min(retries * 200, 5000) },
    });

    redis.on("error", (e) => {
      // Keep the client: it reconnects by itself, and dropping it here would leave it
      // reconnecting in the background next to a new one.
      console.warn("[tokens] Redis error (will reconnect):", e.message);
    });

    redis.on("end", () => {
      // The client gave up or was closed, so the next call may open a new one.
      redis = null;
      _connectPromise = null;
    });

    _connectPromise = redis.connect();
  }

  await _connectPromise;
  return redis;
}

// Call this before the process ends: an open connection would keep it running.
async function closeTokenStore() {
  const client = redis;
  redis = null;
  _connectPromise = null;
  if (client?.isOpen) await client.disconnect();
}

// A Redis outage must not block posting: after this time the environment is used.
const REDIS_TIMEOUT_MS = parseInt(process.env.REDIS_TOKEN_TIMEOUT_MS || "3000", 10);

function withTimeout(ms, promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Redis timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function getTokenFromRedis(redisKey) {
  try {
    const r = await withTimeout(REDIS_TIMEOUT_MS, getRedis());
    const val = await withTimeout(REDIS_TIMEOUT_MS, r.get(redisKey));
    return val || null;
  } catch (e) {
    console.warn(
      `[tokens] Redis get failed for "${redisKey}" — using the environment instead: ${e.message}`,
    );
    return null;
  }
}

function accountEnvSuffix(accountKey) {
  const normalized = normalizeAccountKey(accountKey);
  return normalized === DEFAULT_ACCOUNT_KEY ? null : normalized.replace(/-/g, "_").toUpperCase();
}

function accountScopedEnvName(baseName, accountKey) {
  const suffix = accountEnvSuffix(accountKey);
  return suffix ? `${baseName}__${suffix}` : baseName;
}

function metaTokenRedisKeys(accountKey) {
  const normalized = normalizeAccountKey(accountKey);
  if (normalized === DEFAULT_ACCOUNT_KEY) {
    return {
      page: "token:meta_page_access",
      user: "token:meta_access",
    };
  }
  return {
    page: `token:meta_page_access:${normalized}`,
    user: `token:meta_access:${normalized}`,
  };
}

function getMetaAccountIds(accountKey = DEFAULT_ACCOUNT_KEY, env = process.env) {
  const normalized = normalizeAccountKey(accountKey);
  return {
    accountKey: normalized,
    igUserId: env[accountScopedEnvName("META_IG_USER_ID", normalized)],
    fbPageId: env[accountScopedEnvName("META_FB_PAGE_ID", normalized)],
  };
}

// The best Meta token for exactly one account: page token, then user token, then the
// environment. An account with its own key never falls back to the default account's
// credentials, even when it has none, because that would post to the wrong account.
async function getMetaToken(accountKey = DEFAULT_ACCOUNT_KEY, options = {}) {
  const normalized = normalizeAccountKey(accountKey);
  const readRedis = options.getTokenFromRedisImpl || getTokenFromRedis;
  const env = options.env || process.env;
  const keys = metaTokenRedisKeys(normalized);
  const pageToken = await readRedis(keys.page);
  if (pageToken) return pageToken;

  const userToken = await readRedis(keys.user);
  if (userToken) return userToken;

  return env[accountScopedEnvName("META_ACCESS_TOKEN", normalized)] || "";
}

async function getLinkedInToken() {
  const redisToken = await getTokenFromRedis("token:linkedin_access");
  if (redisToken) return redisToken;
  return process.env.LINKEDIN_ACCESS_TOKEN || "";
}

module.exports = {
  accountEnvSuffix,
  accountScopedEnvName,
  metaTokenRedisKeys,
  getMetaAccountIds,
  getMetaToken,
  getLinkedInToken,
  closeTokenStore,
};
