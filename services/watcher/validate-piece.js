// Checks a new piece in PENDING. A good one gets its publish log and waits for approval. A bad one
// moves to FAILED with the reason, so the dashboard can show it.

const fs = require("fs");
const path = require("path");
const {
  STATES,
  addStateHistory,
  currentStateOf,
  getCaptions,
  getFormat,
  getThumbnailPath,
  mediaPresent,
  moveToState,
  parsePieceKey,
  readIntegrationFields,
  readMetadata,
  readPublishLog,
  resolveMedia,
  stateDir,
  writePublishLog,
} = require("@contentstudio/shared");
const { preflightImages } = require("./image-preflight");

const MAX_ID_LENGTH = 200;
const MAX_ERRORS = 50;

// Returns what is wrong with a metadata id, or null. The id becomes part of the queue's job ids.
function metadataIdProblem(id) {
  if (typeof id !== "string" || id.trim() === "") return '"id" must be a non-empty string';
  if (id !== id.trim()) return '"id" must not have leading or trailing whitespace';
  if (id.length > MAX_ID_LENGTH) return `"id" must be at most ${MAX_ID_LENGTH} characters`;
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(id)) {
    return '"id" must not contain control characters';
  }
  return null;
}

function listFolders(state) {
  try {
    return fs
      .readdirSync(stateDir(state), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function hasMetadataId(folderPath, id) {
  try {
    return readMetadata(folderPath).id === id;
  } catch {
    return false;
  }
}

// The queue drops a job whose id it already knows, so a second piece with the same metadata id
// would silently never be posted. Returns the piece that owns the id, or null if this one does.
//
// A piece that is past PENDING comes first. Among new pieces the first name wins, so two copies
// that are checked at the same time cannot both be refused.
function findIdOwner(folderPath, id) {
  const folderName = path.basename(folderPath);
  const { brand } = parsePieceKey(folderName);
  const pendingLast = [
    ...Object.values(STATES).filter((state) => state !== STATES.PENDING),
    STATES.PENDING,
  ];
  for (const state of pendingLast) {
    for (const name of listFolders(state)) {
      const candidate = path.join(stateDir(state), name);
      if (parsePieceKey(name).brand !== brand || !hasMetadataId(candidate, id)) continue;
      // A piece that was refused here never used its id.
      if (state === STATES.FAILED && readPublishLog(candidate)?.status === "ingest_failed")
        continue;
      return state === STATES.PENDING && name === folderName ? null : { folderName: name, state };
    }
  }
  return null;
}

// True when every file the format needs is there and not empty.
function mediaComplete(folderPath, metadata) {
  if (!mediaPresent(folderPath, metadata)) return false;
  const { video, images } = resolveMedia(folderPath, metadata);
  return [video, ...images]
    .filter(Boolean)
    .every((file) => fs.statSync(file, { throwIfNoEntry: false })?.size > 0);
}

// Cuts at whole characters, so that an emoji or an accented letter is not split.
function truncatePreview(value, max = 100) {
  const text = String(value || "");
  const characters = Array.from(new Intl.Segmenter().segment(text), (part) => part.segment);
  return characters.length > max ? `${characters.slice(0, max).join("")}…` : text;
}

async function findProblem(folderPath, metadata) {
  const idProblem = metadataIdProblem(metadata.id);
  if (idProblem) return `Invalid _metadata.json: ${idProblem}`;

  const owner = findIdOwner(folderPath, metadata.id);
  if (owner) {
    return `Duplicate metadata.id "${metadata.id}" already belongs to ${owner.state}/${owner.folderName} in this brand`;
  }
  if (!mediaComplete(folderPath, metadata)) {
    return `Required media not found or empty for format ${getFormat(metadata)}`;
  }
  const { images } = resolveMedia(folderPath, metadata);
  const imageProblem = await preflightImages(images);
  return imageProblem ? `Image preflight failed: ${imageProblem}` : null;
}

function reject(folderPath, reason, metadata) {
  const folderName = path.basename(folderPath);
  const now = new Date().toISOString();
  const log = readPublishLog(folderPath) || {};
  writePublishLog(folderPath, {
    ...log,
    piece_id: metadata?.id ?? log.piece_id ?? null,
    title: metadata?.title ?? log.title ?? folderName,
    pillar: metadata?.pillar ?? log.pillar ?? null,
    created_at: metadata?.createdAt ?? log.created_at ?? now,
    ...(metadata ? readIntegrationFields(metadata) : {}),
    status: "ingest_failed",
    validation_error: reason,
    published: log.published || {},
    can_republish: false,
    errors: [
      ...(log.errors || []).slice(1 - MAX_ERRORS),
      { job: "ingest_validation", error: reason, at: now },
    ],
  });
  if (currentStateOf(folderName) === STATES.PENDING) {
    moveToState(folderName, STATES.FAILED, `Ingest validation failed: ${reason}`);
  }
  console.error(`[watcher] ✗ ${folderName}: ${reason}`);
}

function createPublishLog(folderPath, metadata) {
  const captions = getCaptions(folderPath, metadata);
  const now = new Date().toISOString();
  writePublishLog(folderPath, {
    piece_id: metadata.id,
    title: metadata.title,
    pillar: metadata.pillar,
    created_at: metadata.createdAt,
    ...readIntegrationFields(metadata),
    status: "pending_approval",
    is_republish: false,
    republish_count: 0,
    published: {},
    can_republish: false,
    has_thumbnail: Boolean(getThumbnailPath(folderPath)),
    captions_preview: {
      instagram: truncatePreview(captions.instagram),
      youtube_title: captions.youtube_title,
    },
    group_assignments: [],
    state_history: [{ from: null, to: STATES.PENDING, reason: "New content uploaded", at: now }],
  });
}

// Resolves to true when the piece is ready for approval.
async function validatePiece(folderPath) {
  let metadata;
  try {
    metadata = readMetadata(folderPath);
  } catch {
    reject(folderPath, "Missing or unreadable _metadata.json", null);
    return false;
  }
  const problem = await findProblem(folderPath, metadata);
  if (problem) {
    reject(folderPath, problem, metadata);
    return false;
  }

  const log = readPublishLog(folderPath);
  if (!log) {
    createPublishLog(folderPath, metadata);
  } else if (log.republish_count > 0) {
    addStateHistory(
      folderPath,
      null,
      STATES.PENDING,
      `Republish #${log.republish_count} — checked again by the watcher`,
    );
  }
  console.log(`[watcher] ✓ Ready for approval: "${metadata.title}"`);
  return true;
}

module.exports = {
  MAX_ID_LENGTH,
  findIdOwner,
  mediaComplete,
  metadataIdProblem,
  truncatePreview,
  validatePiece,
};
