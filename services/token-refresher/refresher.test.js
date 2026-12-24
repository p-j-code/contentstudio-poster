const test = require("node:test");
const assert = require("node:assert/strict");

const { createRefresher, loginCode } = require("./refresher");
const { createMetaOAuth } = require("./meta-oauth");

const DAY = 24 * 60 * 60;
const USER = "token:meta_access";
const PAGE = "token:meta_page_access";
const CODE = "AQ".padEnd(80, "x");

test.beforeEach((t) => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
});

// A small stand-in for Meta's API. `tokens` maps each token to the days it has left.
function setup({ stored = {}, env = {}, tokens = {}, pages = [], linkedin = {} } = {}) {
  const store = new Map(Object.entries(stored));
  const messages = [];
  const requests = [];
  const settings = {
    META_APP_ID: "app",
    META_APP_SECRET: "app-secret",
    META_FB_PAGE_ID: "page-1",
    ...env,
  };
  const answers = {
    me: ({ access_token: token }) =>
      tokens[token] > 0 ? { id: "1" } : { error: { code: 190, message: "expired" } },
    debug_token: ({ input_token: token }) => ({
      data: { expires_at: Date.now() / 1000 + tokens[token] * DAY },
    }),
    "oauth/access_token": ({ code, fb_exchange_token: token }) => {
      if (code)
        return code === CODE ? { access_token: "short" } : { error: { message: "bad code" } };
      return { access_token: `${token}-extended`, expires_in: 60 * DAY };
    },
    "me/accounts": () => ({ data: pages }),
  };
  const fetchImpl = async (url) => {
    const { hostname, pathname, searchParams } = new URL(url);
    requests.push(hostname + pathname);
    if (hostname === "www.linkedin.com") return new Response(JSON.stringify(linkedin));
    const path = pathname.replace(/^\/v\d+\.0\//, "");
    return new Response(JSON.stringify(answers[path](Object.fromEntries(searchParams))));
  };
  const refresher = createRefresher({
    redis: {
      get: async (key) => store.get(key) ?? null,
      set: async (key, value) => store.set(key, value),
      del: async (key) => store.delete(key),
    },
    notify: async (message) => messages.push(message),
    meta: createMetaOAuth({ env: settings, fetchImpl }),
    env: settings,
    fetchImpl,
  });
  return { refresher, store, messages, requests, settings };
}

test("nothing is requested without credentials", async () => {
  const { refresher, requests, messages } = setup({
    env: { META_APP_ID: "", META_APP_SECRET: "" },
  });
  await refresher.checkAll();
  assert.deepEqual(requests, []);
  assert.deepEqual(messages, []);
});

test("tokens that work are left alone", async () => {
  const { refresher, store, messages } = setup({
    stored: { [USER]: "user", [PAGE]: "page" },
    tokens: { user: 50, page: 999 },
  });
  await refresher.checkAll();
  assert.deepEqual(Object.fromEntries(store), { [USER]: "user", [PAGE]: "page" });
  assert.deepEqual(messages, []);
});

test("a user token is extended before it expires", async () => {
  const { refresher, store } = setup({
    env: { META_ACCESS_TOKEN: "user" },
    tokens: { user: 5 },
  });
  await refresher.checkAll();
  assert.equal(store.get(USER), "user-extended");
});

test("an expired login leads to one login link a day", async () => {
  const { refresher, store, messages } = setup({ stored: { [USER]: "old" }, tokens: { old: 0 } });
  await refresher.checkAll();
  store.set("signal:meta_reauth_needed", "1");
  await refresher.checkSignal();
  assert.equal(store.has("signal:meta_reauth_needed"), false);
  assert.equal(messages.length, 1);
  assert.match(
    messages[0],
    /href="https:\/\/www\.facebook\.com\/dialog\/oauth\?client_id=app&amp;/,
  );
  assert.doesNotMatch(messages[0], /app-secret/);
});

test("an expired user token does not matter while the page token works", async () => {
  const { refresher, messages } = setup({
    stored: { [USER]: "old", [PAGE]: "page" },
    tokens: { old: 0, page: 999 },
  });
  await refresher.checkAll();
  assert.deepEqual(messages, []);
});

test("a pasted login address stores the user token and the token of the configured page", async () => {
  const { refresher, store, messages } = setup({
    pages: [
      { id: "page-0", access_token: "other-page" },
      { id: "page-1", access_token: "right-page" },
    ],
  });
  await refresher.handleMessage(
    `https://www.facebook.com/connect/login_success.html?code=${CODE}#_=_`,
  );
  assert.equal(store.get(USER), "short-extended");
  assert.equal(store.get(PAGE), "right-page");
  assert.match(messages.at(-1), /works again/);
});

test("the token of another page is never used", async () => {
  const { refresher, store, messages } = setup({
    stored: { [PAGE]: "old-page" },
    pages: [{ id: "page-0", access_token: "other-page" }],
  });
  await refresher.handleMessage(`code=${CODE}`);
  assert.equal(store.has(PAGE), false);
  assert.match(messages.at(-1), /without the page/);
});

test("a login that fails changes nothing and is explained", async () => {
  const { refresher, store, messages } = setup({ stored: { [PAGE]: "old-page" } });
  await refresher.handleMessage("code=wrong");
  assert.deepEqual(Object.fromEntries(store), { [PAGE]: "old-page" });
  assert.match(messages[0], /Meta login failed[\s\S]*bad code/);
});

test("the login code is found in whatever was pasted", () => {
  assert.equal(loginCode("https://www.facebook.com/x?code=abc&state=1#_=_"), "abc");
  assert.equal(loginCode("facebook.com/x?state=1&code=a%2Bb"), "a+b");
  assert.equal(loginCode(" code=abc "), "abc");
  assert.equal(loginCode(CODE), CODE);
  for (const other of ["hello", "what does the promo code=mean?", "", undefined]) {
    assert.equal(loginCode(other), null, String(other));
  }
});

test("LinkedIn's token is refreshed, and a changed refresh token is reported", async () => {
  const { refresher, store, messages, settings } = setup({
    env: { META_APP_ID: "", LINKEDIN_REFRESH_TOKEN: "first" },
    linkedin: { access_token: "fresh", refresh_token: "second" },
  });
  await refresher.checkAll();
  assert.equal(store.get("token:linkedin_access"), "fresh");
  assert.equal(settings.LINKEDIN_REFRESH_TOKEN, "second");
  assert.match(messages[0], /changed its refresh token/);
});

test("a refused LinkedIn refresh is reported without secrets", async () => {
  const { refresher, store, messages } = setup({
    env: { META_APP_ID: "", LINKEDIN_REFRESH_TOKEN: "refresh-secret" },
    linkedin: { error: "invalid_grant", error_description: "refresh-secret is not valid" },
  });
  await refresher.checkAll();
  assert.equal(store.size, 0);
  assert.match(messages[0], /invalid_grant/);
  assert.doesNotMatch(messages[0], /refresh-secret/);
});
