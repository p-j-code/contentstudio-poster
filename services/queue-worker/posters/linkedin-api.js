// Requests to LinkedIn, made with curl.
//
// Why curl: from inside Docker, Node's own connections to LinkedIn kept timing out while curl on
// the same machine worked. The token, the address and the body are passed to curl on its
// standard input, so they do not show up in the process list.

const { execFile } = require("child_process");
const { promisify } = require("util");
const { getLinkedInToken } = require("@contentstudio/shared/tokens");

const execFileAsync = promisify(execFile);

const DEFAULT_API_VERSION = "202604";
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

// Added to errors that another attempt cannot fix. isPermanentError looks for this text.
const PERMANENT_MARKER = "[linkedin permanent]";

// Bad request, bad login, missing permission, refused media, retired API version. Everything
// else, such as 429 or a server error, may work later.
const PERMANENT_STATUSES = new Set([400, 401, 403, 422, 426]);

const statusIsPermanent = (status) => PERMANENT_STATUSES.has(status);

// LinkedIn retires each version after about a year, so this has to be raised from time to time.
function apiVersion(env = process.env) {
  const version = String(env.LINKEDIN_API_VERSION || DEFAULT_API_VERSION).trim();
  if (!/^20\d{4}$/.test(version)) {
    throw new Error(
      `Invalid LINKEDIN_API_VERSION "${version}"; expected YYYYMM, for example ${DEFAULT_API_VERSION} ${PERMANENT_MARKER}`,
    );
  }
  return version;
}

// ── Keeping secrets out of messages ───────────────────────────────────────────

// Upload addresses are signed: whoever has the query string can use them.
function urlForLog(value) {
  try {
    const { origin, pathname } = new URL(String(value));
    return `${origin}${pathname}`;
  } catch {
    return String(value || "").replace(/[?#].*$/, "");
  }
}

function redactDetail(value, { url, token, body }) {
  let detail = String(value || "");
  if (token) detail = detail.split(token).join("[REDACTED]");
  if (body) detail = detail.split(body).join("[REDACTED]");
  if (url) detail = detail.split(url).join(urlForLog(url));
  return detail.slice(0, 400);
}

// ── Reading responses ─────────────────────────────────────────────────────────

// Splits curl's output into status, headers and body. A proxy or a "100 Continue" can put extra
// header blocks in front, so the last block counts.
function parseCurlResponse(rawValue) {
  let rest = String(rawValue || "");
  let status = null;
  let headers = {};
  while (rest.startsWith("HTTP/")) {
    const end = rest.match(/\r?\n\r?\n/);
    const statusLine = rest.match(/^HTTP\/\S+\s+(\d{3})\b/);
    if (!end || !statusLine) break;
    status = Number(statusLine[1]);
    headers = {};
    for (const line of rest.slice(0, end.index).split(/\r?\n/).slice(1)) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const name = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      headers[name] = headers[name] ? `${headers[name]}, ${value}` : value;
    }
    rest = rest.slice(end.index + end[0].length);
  }
  return { status, headers, body: rest };
}

function decodeJsonResponse(url, raw) {
  const { status, headers, body: rawBody } = parseCurlResponse(raw);
  const body = rawBody.trim();
  let data = {};
  if (body) {
    try {
      data = JSON.parse(body);
    } catch {
      if (status == null || status < 400) {
        throw new Error(`LinkedIn sent no JSON [${urlForLog(url)}]: ${body.slice(0, 200)}`);
      }
      data = { status, message: body.slice(0, 400) };
    }
  }

  // A new post is answered with 201, an empty body and its id in a header.
  if (!data.id && headers["x-restli-id"]) data.id = headers["x-restli-id"];

  const errorStatus = status ?? (typeof data.status === "number" ? data.status : null);
  const failed =
    errorStatus >= 400 ||
    data.status >= 400 ||
    data.serviceErrorCode != null ||
    (typeof data.code === "string" && data.code !== "");
  if (!failed) return data;

  const details = JSON.stringify(data);
  const permanent =
    statusIsPermanent(errorStatus) ||
    /ACCESS_DENIED|REVOKED_ACCESS_TOKEN|invalid_token|expired/i.test(details);
  throw new Error(
    `LinkedIn API error [${urlForLog(url)}]${permanent ? ` ${PERMANENT_MARKER}` : ""}: ${details}`,
  );
}

// ── Sending requests ──────────────────────────────────────────────────────────

const configValue = (value) =>
  `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n")}"`;

async function runCurl({ url, method, headers, body, file, timeoutSeconds }) {
  const config = [
    `url = ${configValue(url)}`,
    `request = ${configValue(method)}`,
    ...Object.entries(headers).map(
      ([name, value]) => `header = ${configValue(`${name}: ${value}`)}`,
    ),
    ...(body ? [`data-binary = ${configValue(body)}`] : []),
    ...(file ? [`data-binary = ${configValue(`@${file}`)}`] : []),
  ].join("\n");
  const args = [
    "--config",
    "-",
    "--silent",
    "--show-error",
    "--dump-header",
    "-",
    "--max-time",
    String(timeoutSeconds),
    ...(file ? ["--location", "--max-redirs", "3"] : []),
  ];
  const running = execFileAsync("curl", args, {
    encoding: "utf8",
    timeout: (timeoutSeconds + 5) * 1000,
    maxBuffer: MAX_OUTPUT_BYTES,
  });
  // If curl cannot start, writing to it fails too. The promise already reports the reason.
  running.child.stdin.on("error", () => {});
  running.child.stdin.end(config);
  return (await running).stdout;
}

// One call to the LinkedIn API. `getToken` can be replaced in tests.
async function requestJson(
  url,
  body = null,
  method = null,
  extraHeaders = {},
  { getToken = getLinkedInToken } = {},
) {
  const token = await getToken();
  const payload = body ? JSON.stringify(body) : "";
  let raw;
  try {
    raw = await runCurl({
      url,
      method: method || (body ? "POST" : "GET"),
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Restli-Protocol-Version": "2.0.0",
        "Content-Type": "application/json",
        ...extraHeaders,
      },
      body: payload,
      timeoutSeconds: 60,
    });
  } catch (error) {
    const detail = redactDetail(error.stderr || error.stdout || error.message, {
      url,
      token,
      body: payload,
    });
    throw new Error(`LinkedIn request failed [${urlForLog(url)}]: ${detail}`);
  }
  return decodeJsonResponse(url, raw);
}

function normalizeEtag(value) {
  return String(value || "")
    .trim()
    .replace(/^W\/\s*/, "")
    .replace(/^"(.*)"$/, "$1");
}

// Sends a file to an upload address. Image uploads need the token; video parts and thumbnails go
// to signed addresses and must not get it.
async function uploadFile(
  uploadUrl,
  filePath,
  { withToken = true, extraHeaders = {}, getToken = getLinkedInToken } = {},
) {
  const token = withToken ? await getToken() : "";
  let raw;
  try {
    raw = await runCurl({
      url: uploadUrl,
      method: "PUT",
      headers: {
        ...(withToken ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/octet-stream",
        ...extraHeaders,
      },
      file: filePath,
      timeoutSeconds: 120,
    });
  } catch (error) {
    const detail = redactDetail(error.stderr || error.stdout || error.message, {
      url: uploadUrl,
      token,
    });
    throw new Error(`LinkedIn upload failed [${urlForLog(uploadUrl)}]: ${detail}`);
  }

  const { status, headers, body } = parseCurlResponse(raw);
  if (!(status >= 200 && status < 300)) {
    const marker = statusIsPermanent(status) ? ` ${PERMANENT_MARKER}` : "";
    const detail = redactDetail(body, { url: uploadUrl, token });
    throw new Error(
      `LinkedIn upload HTTP ${status ?? "unknown"} [${urlForLog(uploadUrl)}]${marker}${detail ? `: ${detail}` : ""}`,
    );
  }
  return { etag: normalizeEtag(headers.etag) };
}

module.exports = {
  PERMANENT_MARKER,
  apiVersion,
  statusIsPermanent,
  urlForLog,
  redactDetail,
  parseCurlResponse,
  decodeJsonResponse,
  normalizeEtag,
  requestJson,
  uploadFile,
};
