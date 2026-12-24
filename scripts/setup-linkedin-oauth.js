// Gets the LinkedIn tokens for .env. Run it on a computer with a browser:
//
//   node scripts/setup-linkedin-oauth.js
//
// Posting as an organisation needs the permission w_organization_social, which LinkedIn only gives
// to apps with access to its Community Management API.

require("dotenv").config();
const { redeemCode, requireSettings, waitForCode } = require("./oauth-login");

const SCOPES = ["openid", "profile", "w_organization_social", "r_organization_social"];

const inDays = (seconds) => Math.round((seconds || 0) / 86400);

async function main() {
  requireSettings("LINKEDIN_CLIENT_ID", "LINKEDIN_CLIENT_SECRET");
  const { LINKEDIN_CLIENT_ID: clientId, LINKEDIN_CLIENT_SECRET: clientSecret } = process.env;

  const code = await waitForCode("https://www.linkedin.com/oauth/v2/authorization", {
    client_id: clientId,
    scope: SCOPES.join(" "),
  });
  const tokens = await redeemCode("https://www.linkedin.com/oauth/v2/accessToken", code, {
    clientId,
    clientSecret,
  });
  const profile = await fetch("https://api.linkedin.com/v2/userinfo", {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  }).then((response) => response.json());

  console.log("Add these lines to .env:\n");
  console.log(`LINKEDIN_ACCESS_TOKEN=${tokens.access_token}`);
  if (tokens.refresh_token) console.log(`LINKEDIN_REFRESH_TOKEN=${tokens.refresh_token}`);
  if (!process.env.LINKEDIN_PERSON_URN && profile.sub) {
    console.log(`LINKEDIN_PERSON_URN=urn:li:person:${profile.sub}`);
    console.log("\nTo post as an organisation, use urn:li:organization:<id> instead.");
  }

  console.log(`\nThe access token works for ${inDays(tokens.expires_in)} days.`);
  console.log(
    tokens.refresh_token
      ? `The token refresher renews it for ${inDays(tokens.refresh_token_expires_in)} days.`
      : "LinkedIn sent no refresh token, so run this script again before it expires.",
  );
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
