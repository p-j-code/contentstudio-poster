// Small helpers for telling API callers apart from browser form posts.

function requestExpectsJson(req) {
  return (
    req.path.startsWith("/api/") ||
    (req.path.startsWith("/factory/") &&
      (req.method === "GET" ||
        Boolean(req.is("application/json")) ||
        Boolean(req.headers["x-approval-secret"])))
  );
}

function isJsonApiCall(req) {
  return Boolean(req.is("application/json")) || Boolean(req.headers["x-approval-secret"]);
}

module.exports = { requestExpectsJson, isJsonApiCall };
