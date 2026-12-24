const test = require("node:test");
const assert = require("node:assert/strict");
const { JOBS, assertAccountJobsUseScopedCredentials, normalizeAccountKey } = require("./index");

// One connection that knows a single token. tokens.js opens it when a token is first read.
const connection = {
  isOpen: false,
  isReady: false,
  on() {},
  async connect() {
    this.isOpen = this.isReady = true;
  },
  get: async (key) => (key === "token:linkedin_access" ? "linkedin-token" : null),
  async disconnect() {
    this.isOpen = this.isReady = false;
  },
};
require.cache[require.resolve("redis")] = { exports: { createClient: () => connection } };
const { closeTokenStore, getLinkedInToken, getMetaAccountIds, getMetaToken } = require("./tokens");

const env = {
  META_IG_USER_ID: "ig-default",
  META_FB_PAGE_ID: "fb-default",
  META_ACCESS_TOKEN: "token-default",
  META_IG_USER_ID__ACME_RECIPES: "ig-recipes",
  META_FB_PAGE_ID__ACME_RECIPES: "fb-recipes",
  META_ACCESS_TOKEN__ACME_RECIPES: "token-recipes",
};

// Redis with these tokens in it. `asked` collects the keys that were read.
const redisWith = (tokens, asked = []) => ({
  env,
  getTokenFromRedisImpl: async (key) => {
    asked.push(key);
    return tokens[key] || null;
  },
});

test("account keys are lowercase words joined by hyphens", () => {
  assert.equal(normalizeAccountKey(undefined), "default");
  assert.equal(normalizeAccountKey("acme-recipes"), "acme-recipes");
  for (const key of ["", "Acme", "acme_recipes", "acme--recipes", 42]) {
    assert.throws(() => normalizeAccountKey(key), /lowercase kebab-case/);
  }
});

test("each account has its own Instagram and Facebook ids", () => {
  assert.deepEqual(getMetaAccountIds(undefined, env), {
    accountKey: "default",
    igUserId: "ig-default",
    fbPageId: "fb-default",
  });
  assert.deepEqual(getMetaAccountIds("acme-recipes", env), {
    accountKey: "acme-recipes",
    igUserId: "ig-recipes",
    fbPageId: "fb-recipes",
  });
});

test("a refreshed page token is used first, then a user token, then the setting", async () => {
  const page = { "token:meta_page_access:acme-recipes": "page-token" };
  const user = { "token:meta_access:acme-recipes": "user-token" };
  assert.equal(await getMetaToken("acme-recipes", redisWith({ ...page, ...user })), "page-token");
  assert.equal(await getMetaToken("acme-recipes", redisWith(user)), "user-token");
  assert.equal(await getMetaToken("acme-recipes", redisWith({})), "token-recipes");
  assert.equal(await getMetaToken(undefined, redisWith({})), "token-default");
});

test("an account without settings never falls back to the default account", async () => {
  const asked = [];
  const defaults = { "token:meta_page_access": "page-token", "token:meta_access": "user-token" };
  assert.equal(await getMetaToken("acme-offers", redisWith(defaults, asked)), "");
  assert.deepEqual(asked, ["token:meta_page_access:acme-offers", "token:meta_access:acme-offers"]);
  const { igUserId, fbPageId } = getMetaAccountIds("acme-offers", env);
  assert.deepEqual([igUserId, fbPageId], [undefined, undefined]);
});

test("only Instagram and Facebook can be posted to from another account", () => {
  for (const job of Object.values(JOBS)) {
    assert.equal(assertAccountJobsUseScopedCredentials("default", [job]), "default");
    const attempt = () => assertAccountJobsUseScopedCredentials("acme-recipes", [job]);
    if (/^(ig|fb)_/.test(job)) assert.equal(attempt(), "acme-recipes");
    else assert.throws(attempt, { code: "ACCOUNT_CREDENTIAL_SCOPE_UNSUPPORTED" }, job);
  }
  assert.throws(() => assertAccountJobsUseScopedCredentials("acme-recipes", ["a_new_platform"]), {
    code: "ACCOUNT_CREDENTIAL_SCOPE_UNSUPPORTED",
  });
});

test("the connection for tokens can be closed, so that a service can end", async () => {
  await closeTokenStore(); // never opened: nothing to do
  assert.equal(await getLinkedInToken(), "linkedin-token");
  assert.equal(connection.isOpen, true);
  await closeTokenStore();
  assert.equal(connection.isOpen, false);
});
