// Shared by the setup scripts: prints a login link and waits on this computer for the code that
// the login page sends back.

const crypto = require("node:crypto");
const http = require("node:http");

const PORT = 8765;
const REDIRECT_URI = `http://localhost:${PORT}/callback`;

function requireSettings(...names) {
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length === 0) return;
  console.error(`Set ${missing.join(" and ")} in .env first`);
  process.exit(1);
}

// Resolves to the login code. The random state makes sure that the answer belongs to this login.
function waitForCode(loginUrl, params) {
  const state = crypto.randomUUID();
  const query = new URLSearchParams({
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    state,
    ...params,
  });
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, REDIRECT_URI);
      if (url.pathname !== "/callback") return res.writeHead(404).end();
      const code = url.searchParams.get("code");
      const accepted = Boolean(code) && url.searchParams.get("state") === state;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(accepted ? "Done. You can close this tab." : "The login failed. See the terminal.");
      server.close();
      if (accepted) resolve(code);
      else reject(new Error(`Login refused: ${url.searchParams.get("error") || "no valid code"}`));
    });
    server.on("error", reject);
    server.listen(PORT, "127.0.0.1", () => {
      console.log(`Open this address, sign in and allow access:\n\n${loginUrl}?${query}\n`);
    });
  });
}

async function redeemCode(tokenUrl, code, { clientId, clientSecret }) {
  const response = await fetch(tokenUrl, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  const tokens = await response.json();
  if (!tokens.access_token) throw new Error(`No token received: ${JSON.stringify(tokens)}`);
  return tokens;
}

module.exports = { redeemCode, requireSettings, waitForCode };
