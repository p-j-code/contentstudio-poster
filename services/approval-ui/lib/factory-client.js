// Server-side client for the content factory's control API.
//
// The browser never talks to the factory directly: the dashboard proxies its calls
// so FACTORY_CONTROL_SECRET stays on the server. When the factory is down, callers
// get a normal { ok: false } result and the rest of the dashboard keeps working.

const controlUrl = () =>
  (process.env.FACTORY_CONTROL_URL || "http://localhost:4700").replace(/\/+$/, "");
const FACTORY_CONTROL_SECRET = process.env.FACTORY_CONTROL_SECRET || "";

function timeoutFromEnv(name, fallback) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed >= 25 ? Math.floor(parsed) : fallback;
}

const FACTORY_PROXY_TIMEOUT_MS = timeoutFromEnv("FACTORY_PROXY_TIMEOUT_MS", 15_000);
// Picking topics for a batch can take minutes. A generous window avoids reporting
// "timed out" for work the factory did accept; every generate call also carries an
// idempotency key, so a retry after a real timeout is safe.
const FACTORY_GENERATE_TIMEOUT_MS = timeoutFromEnv("FACTORY_GENERATE_TIMEOUT_MS", 300_000);
const FACTORY_SERIES_RUN_TIMEOUT_MS = timeoutFromEnv("FACTORY_SERIES_RUN_TIMEOUT_MS", 300_000);

async function factoryFetch(p, init = {}) {
  const {
    timeoutMs = FACTORY_PROXY_TIMEOUT_MS,
    signal: callerSignal,
    headers: rawHeaders,
    ...rest
  } = init;
  if (typeof p !== "string" || !p.startsWith("/")) {
    return { ok: false, status: 0, body: { error: "Invalid content factory API path" } };
  }
  const headers = new Headers(rawHeaders || {});
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  // Always overwrite this header: no caller may choose which secret is sent.
  if (FACTORY_CONTROL_SECRET) headers.set("x-contentstudio-control-secret", FACTORY_CONTROL_SECRET);
  const controller = new AbortController();
  const safeTimeoutMs =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 25
      ? Math.floor(Number(timeoutMs))
      : FACTORY_PROXY_TIMEOUT_MS;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, safeTimeoutMs);
  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }
  try {
    const res = await fetch(`${controlUrl()}${p}`, {
      ...rest,
      headers,
      // Refusing redirects keeps the control secret from being forwarded to another origin.
      redirect: "error",
      signal: controller.signal,
    });
    const text = await res.text();
    let body;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      return {
        ok: false,
        status: res.status,
        body: { error: `Content factory API returned a non-JSON response (HTTP ${res.status})` },
      };
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return {
        ok: false,
        status: res.status,
        body: {
          error: `Content factory API returned an invalid JSON response (HTTP ${res.status})`,
        },
      };
    }
    return { ok: res.ok, status: res.status, body };
  } catch (e) {
    const error = timedOut
      ? `Content factory API timed out after ${safeTimeoutMs}ms`
      : callerSignal?.aborted
        ? "Content factory API request was cancelled"
        : `Content factory API unreachable: ${e instanceof Error ? e.message : String(e)}`;
    return { ok: false, status: 0, body: { error } };
  } finally {
    clearTimeout(timer);
    if (callerSignal) callerSignal.removeEventListener("abort", onCallerAbort);
  }
}

// A successful HTTP status is not enough: check the body has the promised shape
// before the browser code relies on it.
function validateFactoryResult(result, predicate, label) {
  if (!result.ok || predicate(result.body)) return result;
  return {
    ok: false,
    status: result.status,
    body: { error: `Content factory API returned an invalid ${label} response` },
  };
}

function factoryProxyStatus(result) {
  if (result.ok) return 200;
  // A 401/403 from the factory means the two services are misconfigured, not that
  // the person using the dashboard is signed out, so it is reported as 502.
  if ([400, 404, 409, 422, 429].includes(result.status)) return result.status;
  return 502;
}

module.exports = {
  FACTORY_GENERATE_TIMEOUT_MS,
  FACTORY_SERIES_RUN_TIMEOUT_MS,
  factoryFetch,
  factoryProxyStatus,
  validateFactoryResult,
};
