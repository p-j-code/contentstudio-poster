// Meta's login: from the login link to a page token.
//
//   login code → user token (1 hour) → user token (60 days) → page token
//
// A page token made from a 60-day user token does not expire. It only stops working when the owner
// changes their password or removes the app, so the posters use page tokens.

const { metaGraphBase } = require("@contentstudio/shared/platform-config");

// Facebook's own page for apps without a website. It shows nothing useful, but its address
// contains the login code, which the owner copies.
const REDIRECT_URI = "https://www.facebook.com/connect/login_success.html";

const PERMISSIONS = [
  "pages_show_list",
  "pages_manage_posts",
  "pages_read_engagement",
  "pages_read_user_content",
  "instagram_basic",
  "instagram_content_publish",
  "business_management", // needed to list the pages of a business account
];

const EXPIRED = 190;
const SIXTY_DAYS = 60 * 24 * 60 * 60;

function createMetaOAuth({ env = process.env, fetchImpl = fetch } = {}) {
  const get = async (path, params) => {
    const url = `${metaGraphBase(env)}/${path}?${new URLSearchParams(params)}`;
    return (await fetchImpl(url, { signal: AbortSignal.timeout(30_000) })).json();
  };
  const app = () => ({ client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET });

  function loginUrl() {
    const params = new URLSearchParams({
      client_id: env.META_APP_ID,
      redirect_uri: REDIRECT_URI,
      scope: PERMISSIONS.join(","),
      response_type: "code",
    });
    return `https://www.facebook.com/dialog/oauth?${params}`;
  }

  // "valid", "expired" or "unknown". Unknown means Meta did not say, so nothing should change.
  async function checkToken(token) {
    try {
      const { id, error } = await get("me", { fields: "id", access_token: token });
      if (id) return "valid";
      return error?.code === EXPIRED ? "expired" : "unknown";
    } catch {
      return "unknown";
    }
  }

  // Days until a token expires, or Infinity when it does not or Meta does not say.
  async function daysLeft(token) {
    const { data } = await get("debug_token", {
      input_token: token,
      access_token: `${env.META_APP_ID}|${env.META_APP_SECRET}`,
    });
    if (!data?.expires_at) return Infinity;
    return (data.expires_at * 1000 - Date.now()) / (24 * 60 * 60 * 1000);
  }

  async function requestToken(params) {
    const data = await get("oauth/access_token", { ...app(), ...params });
    if (!data.access_token) throw new Error(`Meta gave no token: ${JSON.stringify(data)}`);
    return { token: data.access_token, expiresIn: data.expires_in || SIXTY_DAYS };
  }

  // Works only while the token is still valid.
  function extendToken(token) {
    return requestToken({ grant_type: "fb_exchange_token", fb_exchange_token: token });
  }

  async function redeemCode(code) {
    const { token } = await requestToken({ redirect_uri: REDIRECT_URI, code });
    return extendToken(token);
  }

  // The token of one page, or null when the login has no access to it.
  async function pageToken(userToken, pageId) {
    const data = await get("me/accounts", { fields: "id,access_token", access_token: userToken });
    if (data.error) throw new Error(`Meta did not list the pages: ${JSON.stringify(data.error)}`);
    return data.data?.find((page) => page.id === pageId)?.access_token || null;
  }

  return { loginUrl, checkToken, daysLeft, extendToken, redeemCode, pageToken };
}

module.exports = { createMetaOAuth };
