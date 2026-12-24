// Gets YOUTUBE_REFRESH_TOKEN for .env. Run it once, on a computer with a browser:
//
//   node scripts/setup-youtube-oauth.js

require("dotenv").config();
const { redeemCode, requireSettings, waitForCode } = require("./oauth-login");

const SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube", // playlists
  "https://www.googleapis.com/auth/youtubepartner", // thumbnails
];

async function main() {
  requireSettings("YOUTUBE_CLIENT_ID", "YOUTUBE_CLIENT_SECRET");
  const { YOUTUBE_CLIENT_ID: clientId, YOUTUBE_CLIENT_SECRET: clientSecret } = process.env;

  const code = await waitForCode("https://accounts.google.com/o/oauth2/v2/auth", {
    client_id: clientId,
    scope: SCOPES.join(" "),
    // Google only sends a refresh token when both of these are set.
    access_type: "offline",
    prompt: "consent",
  });
  const tokens = await redeemCode("https://oauth2.googleapis.com/token", code, {
    clientId,
    clientSecret,
  });
  console.log(`Add this line to .env:\n\nYOUTUBE_REFRESH_TOKEN=${tokens.refresh_token}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
