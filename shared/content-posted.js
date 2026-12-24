// Durable delivery of the `content-posted` webhook to the outreach agent.
//
// Moving a piece to PUBLISHED and telling the outreach agent about it are two steps,
// and a crash or a network error between them must not lose the second one. So:
//
//   1. the delivery is written to an outbox on disk BEFORE the piece is moved;
//   2. it is marked as committed right after the move and sent;
//   3. a background pump retries what failed, with a growing delay. After a restart it
//      also sends prepared deliveries whose piece did reach PUBLISHED.
//
// Receipts of successful deliveries are kept, so a repeated transition does not send
// the same event again.
//
// Delivery is at-least-once: when a reply is lost, no sender can know whether the
// receiver acted on it. The body therefore carries a `delivery_id` derived from its
// content, which the receiver uses to ignore repeats.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  CONTENT_ROOT,
  STATES,
  currentStateOf,
  parsePieceKey,
  normalizeAccountKey,
} = require("./index");
const { atomicWriteJsonFile, uniqueTempPath } = require("./atomic-file");

// Looked up on every call, so tests can replace the global.
const defaultFetch = (...args) => fetch(...args);

const OUTBOX_VERSION = 1;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_BASE_MS = 5_000;
const DEFAULT_RETRY_MAX_MS = 60 * 60 * 1_000;
const DEFAULT_POLL_MS = 30_000;
const DEFAULT_LOCK_STALE_MS = 2 * 60 * 1_000;
const OUTBOX_ERROR_MARKER = "[CONTENT_POSTED_OUTBOX]";

let pumpTimer = null;

class ContentPostedOutboxError extends Error {
  constructor(message, cause) {
    super(`${OUTBOX_ERROR_MARKER} ${message}`, { cause });
    this.name = "ContentPostedOutboxError";
    this.code = "CONTENT_POSTED_OUTBOX";
  }
}

function isContentPostedOutboxError(error) {
  return Boolean(
    error &&
    (error.code === "CONTENT_POSTED_OUTBOX" ||
      error.name === "ContentPostedOutboxError" ||
      String(error.message || "").startsWith(OUTBOX_ERROR_MARKER)),
  );
}

function positiveEnvMs(name, fallback) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function outboxRoot() {
  return process.env.CONTENT_POSTED_OUTBOX_DIR || path.join(CONTENT_ROOT, ".content-posted-outbox");
}

function outboxPaths(deliveryId) {
  const root = outboxRoot();
  return {
    root,
    pendingDir: path.join(root, "pending"),
    deliveredDir: path.join(root, "delivered"),
    locksDir: path.join(root, "locks"),
    pending: path.join(root, "pending", `${deliveryId}.json`),
    delivered: path.join(root, "delivered", `${deliveryId}.json`),
    lock: path.join(root, "locks", `${deliveryId}.lock`),
  };
}

function ensureOutboxDirs(paths = outboxPaths("placeholder")) {
  fs.mkdirSync(paths.pendingDir, { recursive: true });
  fs.mkdirSync(paths.deliveredDir, { recursive: true });
  fs.mkdirSync(paths.locksDir, { recursive: true });
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function fsyncDir(dirPath) {
  let fd = null;
  try {
    fd = fs.openSync(dirPath, "r");
    fs.fsyncSync(fd);
  } catch (error) {
    // Some filesystems cannot fsync a directory. The record itself is already on
    // disk, so that is not a failure.
    if (!["EINVAL", "ENOTSUP", "EISDIR"].includes(error.code)) throw error;
  } finally {
    if (fd != null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function writeRecord(filePath, value) {
  atomicWriteJsonFile(filePath, value);
  fsyncDir(path.dirname(filePath));
}

// Create a record without ever replacing an existing receipt. linkSync gives us
// an atomic "publish if absent" step after the temp file itself has been fsynced.
// When two processes prepare the same delivery, one wins and the other reads the
// winner's identical record.
function createJsonExclusive(filePath, value) {
  const tmp = uniqueTempPath(filePath);
  let fd = null;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(value, null, 2), "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.linkSync(tmp, filePath);
    fsyncDir(path.dirname(filePath));
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  } finally {
    if (fd != null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(tmp);
    } catch {}
  }
}

function platformPostId(entry) {
  return (
    entry.media_id ??
    entry.post_id ??
    entry.story_id ??
    entry.urn ??
    entry.video_id ??
    entry.id ??
    null
  );
}

// The webhook body, without the delivery_id that is derived from it. The format is
// described in docs/integration.md.
function buildContentPostedPayload(folderName, log) {
  const { brand } = parsePieceKey(folderName);
  const published = (log && log.published) || {};

  const posts = [];
  for (const [platform, entry] of Object.entries(published)) {
    if (!entry || !entry.posted_at) continue;
    posts.push({
      platform,
      platform_post_id: platformPostId(entry),
      permalink: entry.url ?? null,
      posted_at: entry.posted_at,
    });
  }
  posts.sort((a, b) => a.platform.localeCompare(b.platform));

  return {
    brand,
    account_key: normalizeAccountKey(log?.account_key),
    content_id: log?.content_id ?? null,
    pillar: log?.pillar ?? null,
    format: log?.format ?? null,
    cta_token: log?.cta_token ?? null,
    posts,
  };
}

function canonicalDeliveryIdentity(folderName, payload) {
  const posts = payload.posts
    .map((post) => ({
      platform: post.platform,
      platform_post_id: post.platform_post_id,
      permalink: post.permalink,
      posted_at: post.posted_at,
    }))
    .sort((a, b) =>
      `${a.platform}\u0000${a.platform_post_id ?? ""}`.localeCompare(
        `${b.platform}\u0000${b.platform_post_id ?? ""}`,
      ),
    );
  return JSON.stringify({
    folder_name: folderName,
    brand: payload.brand,
    account_key: payload.account_key,
    content_id: payload.content_id,
    pillar: payload.pillar,
    format: payload.format,
    cta_token: payload.cta_token,
    posts,
  });
}

function deliveryIdFor(folderName, payload) {
  const digest = crypto
    .createHash("sha256")
    .update(canonicalDeliveryIdentity(folderName, payload))
    .digest("hex");
  return `content-posted-v1-${digest}`;
}

function signBody(rawBody, secret) {
  return crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
}

// Synchronous on purpose: callers run this before they move the piece to PUBLISHED, so
// a full or failing disk stops the move instead of losing the event.
function prepareContentPostedDeliveryUnsafe(folderName, log) {
  if (!process.env.CONTENT_POSTED_WEBHOOK_URL) return null;

  const payload = buildContentPostedPayload(folderName, log);
  if (payload.posts.length === 0) {
    console.log(`[content-posted] ${folderName}: skipping outbox — posts[] is empty`);
    return null;
  }

  const deliveryId = deliveryIdFor(folderName, payload);
  const paths = outboxPaths(deliveryId);
  ensureOutboxDirs(paths);

  if (fs.existsSync(paths.delivered)) return readJson(paths.delivered);
  if (fs.existsSync(paths.pending)) {
    const existing = readJson(paths.pending);
    const expectedRaw = JSON.stringify({ ...payload, delivery_id: deliveryId });
    if (existing.raw_body !== expectedRaw) {
      throw new Error(`content-posted outbox identity collision: ${deliveryId}`);
    }
    return existing;
  }

  const now = new Date().toISOString();
  const rawBody = JSON.stringify({ ...payload, delivery_id: deliveryId });
  const record = {
    version: OUTBOX_VERSION,
    delivery_id: deliveryId,
    folder_name: folderName,
    status: "prepared",
    raw_body: rawBody,
    created_at: now,
    committed_at: null,
    delivered_at: null,
    attempts: 0,
    next_attempt_at: null,
    last_error: null,
    last_http_status: null,
  };

  if (!createJsonExclusive(paths.pending, record)) {
    if (fs.existsSync(paths.delivered)) return readJson(paths.delivered);
    const winner = readJson(paths.pending);
    if (winner.raw_body !== rawBody) {
      throw new Error(`content-posted outbox identity collision: ${deliveryId}`);
    }
    return winner;
  }
  return record;
}

function prepareContentPostedDelivery(folderName, log) {
  try {
    return prepareContentPostedDeliveryUnsafe(folderName, log);
  } catch (error) {
    if (isContentPostedOutboxError(error)) throw error;
    throw new ContentPostedOutboxError(error.message || String(error), error);
  }
}

function resolveDeliveryId(delivery) {
  return typeof delivery === "string" ? delivery : delivery?.delivery_id;
}

function markCommitted(delivery) {
  const deliveryId = resolveDeliveryId(delivery);
  if (!deliveryId) return null;
  const paths = outboxPaths(deliveryId);
  if (fs.existsSync(paths.delivered)) return readJson(paths.delivered);
  if (!fs.existsSync(paths.pending)) return null;
  const record = readJson(paths.pending);
  if (record.status !== "pending") {
    record.status = "pending";
    record.committed_at = record.committed_at || new Date().toISOString();
    record.next_attempt_at = new Date().toISOString();
    writeRecord(paths.pending, record);
  }
  return record;
}

function acquireDeliveryLock(deliveryId, nowMs = Date.now()) {
  const paths = outboxPaths(deliveryId);
  ensureOutboxDirs(paths);
  const staleMs = positiveEnvMs("CONTENT_POSTED_LOCK_STALE_MS", DEFAULT_LOCK_STALE_MS);
  for (let pass = 0; pass < 2; pass++) {
    try {
      const fd = fs.openSync(paths.lock, "wx", 0o600);
      fs.writeFileSync(
        fd,
        JSON.stringify({ pid: process.pid, acquired_at: new Date(nowMs).toISOString() }),
      );
      fs.closeSync(fd);
      return () => {
        try {
          fs.unlinkSync(paths.lock);
        } catch {}
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        if (nowMs - fs.statSync(paths.lock).mtimeMs > staleMs) {
          fs.unlinkSync(paths.lock);
          continue;
        }
      } catch (statError) {
        if (statError.code === "ENOENT") continue;
        throw statError;
      }
      return null;
    }
  }
  return null;
}

function retryDelayMs(attempts) {
  const base = positiveEnvMs("CONTENT_POSTED_RETRY_BASE_MS", DEFAULT_RETRY_BASE_MS);
  const cap = positiveEnvMs("CONTENT_POSTED_RETRY_MAX_MS", DEFAULT_RETRY_MAX_MS);
  return Math.min(cap, base * 2 ** Math.max(0, attempts - 1));
}

async function responseRejection(res) {
  if (!res || !res.ok) {
    return `HTTP ${res ? res.status : "no-response"}`;
  }
  if (typeof res.json !== "function") return null;
  try {
    const body = await res.json();
    if (body && (body.ok === false || body.skipped || body.rejected)) {
      return `HTTP ${res.status}: receiver did not accept delivery`;
    }
  } catch {
    // An empty or non-JSON 2xx reply is accepted too.
  }
  return null;
}

async function deliverOne(deliveryId, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const paths = outboxPaths(deliveryId);
  if (!fs.existsSync(paths.pending)) return "absent";

  const release = acquireDeliveryLock(deliveryId, nowMs);
  if (!release) return "locked";
  try {
    if (fs.existsSync(paths.delivered)) {
      try {
        fs.unlinkSync(paths.pending);
      } catch {}
      return "delivered_receipt";
    }
    if (!fs.existsSync(paths.pending)) return "absent";
    let record = readJson(paths.pending);

    // A crash can occur after the delivered status is fsynced but before the
    // pending→delivered receipt rename. Finish that local bookkeeping without
    // issuing another HTTP request.
    if (record.status === "delivered") {
      fs.renameSync(paths.pending, paths.delivered);
      fsyncDir(paths.pendingDir);
      fsyncDir(paths.deliveredDir);
      return "delivered_receipt";
    }

    if (record.status === "prepared") {
      const isPublished = options.isPublished
        ? options.isPublished(record.folder_name)
        : currentStateOf(record.folder_name) === STATES.PUBLISHED;
      if (!isPublished) return "uncommitted";
      record.status = "pending";
      record.committed_at = record.committed_at || new Date(nowMs).toISOString();
      record.next_attempt_at = new Date(nowMs).toISOString();
      writeRecord(paths.pending, record);
    }

    if (record.next_attempt_at && Date.parse(record.next_attempt_at) > nowMs) {
      return "deferred";
    }

    const base = process.env.CONTENT_POSTED_WEBHOOK_URL;
    const secret = process.env.CONTENT_POSTED_WEBHOOK_SECRET;
    if (!base || !secret) {
      record.last_error = !base
        ? "CONTENT_POSTED_WEBHOOK_URL is not configured"
        : "CONTENT_POSTED_WEBHOOK_SECRET is not configured";
      record.next_attempt_at = new Date(
        nowMs + positiveEnvMs("CONTENT_POSTED_POLL_MS", DEFAULT_POLL_MS),
      ).toISOString();
      writeRecord(paths.pending, record);
      return "unconfigured";
    }

    const fetchImpl = options.fetchImpl || defaultFetch;
    const rawBody = record.raw_body;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      positiveEnvMs("CONTENT_POSTED_TIMEOUT_MS", DEFAULT_TIMEOUT_MS),
    );
    try {
      const response = await fetchImpl(base.replace(/\/+$/, "") + "/webhook/content-posted", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-ContentStudio-Signature": "sha256=" + signBody(rawBody, secret),
        },
        body: rawBody,
        signal: controller.signal,
      });
      const rejection = await responseRejection(response);
      if (rejection) throw new Error(rejection);

      record.status = "delivered";
      record.delivered_at = new Date(nowMs).toISOString();
      record.last_error = null;
      record.next_attempt_at = null;
      record.last_http_status = response?.status ?? null;
      writeRecord(paths.pending, record);
      fs.renameSync(paths.pending, paths.delivered);
      fsyncDir(paths.pendingDir);
      fsyncDir(paths.deliveredDir);
      console.log(`[content-posted] ${record.folder_name}: delivered ${deliveryId}`);
      return "delivered";
    } catch (error) {
      record.attempts = Number(record.attempts || 0) + 1;
      record.last_error = String(error?.message || error).slice(0, 1000);
      record.last_http_status = null;
      record.next_attempt_at = new Date(nowMs + retryDelayMs(record.attempts)).toISOString();
      writeRecord(paths.pending, record);
      console.warn(
        `[content-posted] ${record.folder_name}: delivery ${deliveryId} failed; retry scheduled: ${record.last_error}`,
      );
      return "failed";
    } finally {
      clearTimeout(timer);
    }
  } finally {
    release();
  }
}

async function drainContentPostedOutbox(options = {}) {
  const sample = outboxPaths("placeholder");
  ensureOutboxDirs(sample);
  const requested = Array.isArray(options.deliveryIds)
    ? options.deliveryIds
    : fs
        .readdirSync(sample.pendingDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map((entry) => entry.name.slice(0, -5))
        .sort();

  const stats = {};
  for (const deliveryId of requested) {
    let result;
    try {
      result = await deliverOne(deliveryId, options);
    } catch (error) {
      result = "error";
      console.warn(`[content-posted] ${deliveryId}: outbox record error: ${error.message}`);
    }
    stats[result] = (stats[result] || 0) + 1;
  }
  return stats;
}

function commitContentPostedDelivery(delivery, fetchImpl = defaultFetch) {
  const record = markCommitted(delivery);
  if (!record || record.status === "delivered") return Promise.resolve();
  return drainContentPostedOutbox({
    deliveryIds: [record.delivery_id],
    fetchImpl,
  }).catch((error) => {
    // Failed deliveries are recorded by deliverOne and retried by the pump. This is
    // only for an unexpected fault in the outbox itself.
    console.warn(
      `[content-posted] ${record.folder_name}: outbox drain failed (non-fatal): ${error.message}`,
    );
  });
}

// Prepare and commit in one call, for use after the move. Preparing is idempotent, so
// a delivery that was already prepared before the move is reused.
function fireContentPostedBg(folderName, log, fetchImpl = defaultFetch) {
  try {
    const delivery = prepareContentPostedDelivery(folderName, log);
    if (!delivery) return;
    return commitContentPostedDelivery(delivery, fetchImpl);
  } catch (error) {
    console.warn(
      `[content-posted] ${folderName}: could not persist webhook outbox: ${error.message}`,
    );
    return Promise.resolve();
  }
}

function startContentPostedOutboxPump() {
  if (pumpTimer) return () => stopContentPostedOutboxPump();
  const run = () => {
    drainContentPostedOutbox().catch((error) =>
      console.warn(`[content-posted] outbox pump failed: ${error.message}`),
    );
  };
  run();
  pumpTimer = setInterval(run, positiveEnvMs("CONTENT_POSTED_POLL_MS", DEFAULT_POLL_MS));
  pumpTimer.unref?.();
  return () => stopContentPostedOutboxPump();
}

function stopContentPostedOutboxPump() {
  if (!pumpTimer) return;
  clearInterval(pumpTimer);
  pumpTimer = null;
}

module.exports = {
  buildContentPostedPayload,
  canonicalDeliveryIdentity,
  commitContentPostedDelivery,
  ContentPostedOutboxError,
  deliveryIdFor,
  drainContentPostedOutbox,
  fireContentPostedBg,
  isContentPostedOutboxError,
  outboxPaths,
  platformPostId,
  prepareContentPostedDelivery,
  signBody,
  startContentPostedOutboxPump,
  stopContentPostedOutboxPump,
};
