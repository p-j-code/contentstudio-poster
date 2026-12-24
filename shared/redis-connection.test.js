const test = require("node:test");
const assert = require("node:assert/strict");

const { redisConnection } = require("./redis-connection");

test("a plain URL gives host and port", () => {
  assert.deepEqual(redisConnection("redis://localhost:6380"), { host: "localhost", port: 6380 });
  assert.deepEqual(redisConnection("redis://redis"), { host: "redis", port: 6379 });
});

test("login and TLS are passed on", () => {
  assert.deepEqual(redisConnection("rediss://app:p%40ss@cache.example:6379"), {
    host: "cache.example",
    port: 6379,
    username: "app",
    password: "p@ss",
    tls: {},
  });
});

test("an invalid URL is rejected without repeating it", () => {
  assert.throws(
    () => redisConnection("secret-not-a-url"),
    (error) => {
      assert.equal(error.message.includes("secret-not-a-url"), false);
      return true;
    },
  );
});
