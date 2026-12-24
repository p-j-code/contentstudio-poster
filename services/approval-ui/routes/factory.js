// Proxy to the content factory's control API. See ../lib/factory-client.js.
//
// Everything answers with JSON, except that a plain HTML form post to /generate or
// /series is redirected back to the dashboard.

const crypto = require("node:crypto");
const {
  FACTORY_GENERATE_TIMEOUT_MS,
  FACTORY_SERIES_RUN_TIMEOUT_MS,
  factoryFetch,
  factoryProxyStatus,
  validateFactoryResult,
} = require("../lib/factory-client");
const { isJsonApiCall } = require("../lib/http");
const {
  parseBrandId,
  parseFactoryId,
  parseGenerateInput,
  parseIdempotencyKey,
  parsePaused,
  parsePiecesLimit,
  parseSeriesInput,
} = require("../lib/input");

function sendFactoryJson(res, result) {
  return res.status(factoryProxyStatus(result)).json(result.body);
}

function rejectFactoryInput(req, res, scope, error) {
  if (isJsonApiCall(req)) return res.status(400).json({ error });
  return res.redirect(303, `/?${scope}=invalid`);
}

function mountFactoryRoutes(app) {
  app.get("/factory/brands", async (_req, res) => {
    const r = validateFactoryResult(
      await factoryFetch("/brands"),
      (body) =>
        Array.isArray(body.brands) &&
        body.brands.every(
          (brand) =>
            brand &&
            typeof brand === "object" &&
            parseBrandId(brand.id).ok &&
            typeof brand.name === "string" &&
            Boolean(brand.name.trim()),
        ),
      "brands",
    );
    sendFactoryJson(res, r);
  });

  app.get("/factory/pillars", async (req, res) => {
    const brandId = parseBrandId(req.query.brandId, "brandId", { optional: true });
    if (!brandId.ok) return res.status(400).json({ error: brandId.error });
    const query = brandId.value ? `?brandId=${encodeURIComponent(brandId.value)}` : "";
    const r = validateFactoryResult(
      await factoryFetch("/pillars" + query),
      (body) =>
        Array.isArray(body.pillars) && body.pillars.every((p) => p && typeof p === "object"),
      "pillars",
    );
    sendFactoryJson(res, r);
  });

  app.get("/factory/series", async (_req, res) => {
    const r = validateFactoryResult(
      await factoryFetch("/series"),
      (body) => Array.isArray(body.series) && body.series.every((s) => s && typeof s === "object"),
      "series",
    );
    sendFactoryJson(res, r);
  });

  app.get("/factory/pieces", async (req, res) => {
    const parsedLimit = parsePiecesLimit(req.query.limit);
    if (!parsedLimit.ok) return res.status(400).json({ error: parsedLimit.error });
    const r = validateFactoryResult(
      await factoryFetch("/pieces?limit=" + parsedLimit.value),
      (body) => Array.isArray(body.pieces) && body.pieces.every((p) => p && typeof p === "object"),
      "pieces",
    );
    sendFactoryJson(res, r);
  });

  app.post("/factory/pieces/:id/retry", async (req, res) => {
    const parsedId = parseFactoryId(req.params.id, "piece id");
    if (!parsedId.ok) return res.status(400).json({ error: parsedId.error });
    const r = validateFactoryResult(
      await factoryFetch(`/pieces/${encodeURIComponent(parsedId.value)}/retry`, {
        method: "POST",
        body: "{}",
      }),
      (body) => body.ok === true,
      "retry",
    );
    sendFactoryJson(res, r);
  });

  app.post("/factory/generate", async (req, res) => {
    const parsed = parseGenerateInput(req.body);
    if (!parsed.ok) return rejectFactoryInput(req, res, "gen", parsed.error);
    const headerKey = parseIdempotencyKey(req.headers["idempotency-key"]);
    if (!headerKey.ok) return rejectFactoryInput(req, res, "gen", headerKey.error);
    if (headerKey.value && parsed.value.requestId && headerKey.value !== parsed.value.requestId) {
      return rejectFactoryInput(req, res, "gen", "requestId and idempotency-key must match");
    }
    const requestId = headerKey.value || parsed.value.requestId || crypto.randomUUID();
    const payload = { ...parsed.value, requestId };

    // Wait for the factory's real answer instead of assuming the request was accepted.
    // This can take minutes, so the page disables the button and says so.
    const r = validateFactoryResult(
      await factoryFetch("/generate", {
        method: "POST",
        headers: { "idempotency-key": requestId },
        body: JSON.stringify(payload),
        timeoutMs: FACTORY_GENERATE_TIMEOUT_MS,
      }),
      (body) => Array.isArray(body.pieceIds),
      "generation",
    );
    // Return the key even after a failure, so the same operation can be retried safely.
    r.body.requestId = requestId;

    if (isJsonApiCall(req)) return sendFactoryJson(res, r);
    if (!r.ok) {
      console.error("[factory-generate] failed:", r.body?.error || r.status);
      return res.redirect(303, `/?gen=err&rid=${encodeURIComponent(requestId)}`);
    }
    res.redirect(303, `/?gen=ok&n=${r.body.pieceIds.length}`);
  });

  app.post("/factory/series", async (req, res) => {
    const parsed = parseSeriesInput(req.body);
    if (!parsed.ok) return rejectFactoryInput(req, res, "series", parsed.error);
    const headerKey = parseIdempotencyKey(req.headers["idempotency-key"]);
    if (!headerKey.ok) return rejectFactoryInput(req, res, "series", headerKey.error);
    if (headerKey.value && parsed.value.requestId && headerKey.value !== parsed.value.requestId) {
      return rejectFactoryInput(req, res, "series", "requestId and idempotency-key must match");
    }
    const requestId = headerKey.value || parsed.value.requestId || crypto.randomUUID();
    const payload = { ...parsed.value, requestId };
    const r = validateFactoryResult(
      await factoryFetch("/series", {
        method: "POST",
        headers: { "idempotency-key": requestId },
        body: JSON.stringify(payload),
      }),
      (body) => typeof body.id === "string" && Boolean(body.id),
      "series creation",
    );
    r.body.requestId = requestId;
    if (isJsonApiCall(req)) return sendFactoryJson(res, r);
    res.redirect(303, "/?series=" + (r.ok ? "ok" : "err"));
  });

  app.post("/factory/series/:id/pause", async (req, res) => {
    const parsedId = parseFactoryId(req.params.id, "series id");
    if (!parsedId.ok) return res.status(400).json({ error: parsedId.error });
    const parsedPaused = parsePaused(req.body?.paused);
    if (!parsedPaused.ok) return res.status(400).json({ error: parsedPaused.error });
    const r = validateFactoryResult(
      await factoryFetch(`/series/${encodeURIComponent(parsedId.value)}/pause`, {
        method: "POST",
        body: JSON.stringify({ paused: parsedPaused.value }),
      }),
      (body) => body.ok === true,
      "series pause",
    );
    sendFactoryJson(res, r);
  });

  app.post("/factory/series/:id/run", async (req, res) => {
    const parsedId = parseFactoryId(req.params.id, "series id");
    if (!parsedId.ok) return res.status(400).json({ error: parsedId.error });
    const headerKey = parseIdempotencyKey(req.headers["idempotency-key"]);
    if (!headerKey.ok) return res.status(400).json({ error: headerKey.error });
    const bodyKey = parseIdempotencyKey(req.body?.requestId);
    if (!bodyKey.ok) return res.status(400).json({ error: bodyKey.error });
    if (headerKey.value && bodyKey.value && headerKey.value !== bodyKey.value) {
      return res.status(400).json({ error: "requestId and idempotency-key must match" });
    }
    const requestId = headerKey.value || bodyKey.value || crypto.randomUUID();
    const r = validateFactoryResult(
      await factoryFetch(`/series/${encodeURIComponent(parsedId.value)}/run`, {
        method: "POST",
        headers: { "idempotency-key": requestId },
        body: JSON.stringify({ requestId }),
        timeoutMs: FACTORY_SERIES_RUN_TIMEOUT_MS,
      }),
      (body) => body.ok === true,
      "series run",
    );
    r.body.requestId = requestId;
    sendFactoryJson(res, r);
  });

  app.post("/factory/series/:id/delete", async (req, res) => {
    const parsedId = parseFactoryId(req.params.id, "series id");
    if (!parsedId.ok) return res.status(400).json({ error: parsedId.error });
    const r = validateFactoryResult(
      await factoryFetch(`/series/${encodeURIComponent(parsedId.value)}/delete`, {
        method: "POST",
        body: "{}",
      }),
      (body) => body.ok === true,
      "series delete",
    );
    sendFactoryJson(res, r);
  });
}

module.exports = { mountFactoryRoutes };
