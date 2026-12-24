// BullMQ connection options from REDIS_URL (redis:// or rediss://, optional login).

const DEFAULT_REDIS_URL = "redis://localhost:6379";

function redisUrl() {
  return process.env.REDIS_URL || DEFAULT_REDIS_URL;
}

function redisConnection(value = redisUrl()) {
  let url;
  try {
    url = new URL(value);
  } catch {
    // The value may contain a password, so it is not repeated in the message.
    throw new Error("REDIS_URL is not a valid URL");
  }
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(url.protocol === "rediss:" ? { tls: {} } : {}),
  };
}

module.exports = { redisConnection, redisUrl };
