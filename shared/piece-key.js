// Piece keys, brand names, account keys and queue job ids.
//
// A piece is one folder of content. Its key is the folder name: `<brand>__<folder>` for a
// named brand, or just `<folder>` for the default brand. Two brands can use the same folder
// name because the prefix keeps their keys apart. Always read the brand with parsePieceKey;
// never split on `__` elsewhere.

const path = require("path");

// Stands for "no brand prefix". It can never clash with a real brand, because `_` is not
// allowed in brand names.
const DEFAULT_BRAND = "__default__";
const PIECE_KEY_SEP = "__";
const BRAND_RE = /^[a-z0-9-]+$/;

// A brand can post through more than one connected account. Pieces that name no account use
// "default".
const DEFAULT_ACCOUNT_KEY = "default";
const ACCOUNT_KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Account keys become part of environment variable names, so the format is strict: two
// spellings must never resolve to the same credentials.
function normalizeAccountKey(value) {
  if (value == null) return DEFAULT_ACCOUNT_KEY;
  if (typeof value !== "string" || value.length > 64 || !ACCOUNT_KEY_RE.test(value)) {
    throw new Error(`Invalid account_key "${String(value)}" — expected lowercase kebab-case`);
  }
  return value;
}

// Prefixes a job id with the account. The default account keeps the plain id.
function accountQualifyJobId(accountKey, baseJobId) {
  const normalized = normalizeAccountKey(accountKey);
  return normalized === DEFAULT_ACCOUNT_KEY ? baseJobId : `${normalized}::${baseJobId}`;
}

// Splits a piece key into { brand, folder }. Never throws: anything that is not a clean
// `<brand>__<folder>` belongs to the default brand, with the whole key as the folder. Splits on
// the first `__` only.
function parsePieceKey(key) {
  const idx = key.indexOf(PIECE_KEY_SEP);
  if (idx > 0) {
    const brand = key.slice(0, idx);
    const folder = key.slice(idx + PIECE_KEY_SEP.length);
    if (folder.length > 0 && brand !== DEFAULT_BRAND && BRAND_RE.test(brand)) {
      return { brand, folder };
    }
  }
  return { brand: DEFAULT_BRAND, folder: key };
}

// Builds a piece key. It does not validate; check the parts with isValidBrand and
// isValidFolderSegment first.
function makePieceKey(brand, folder) {
  if (brand === DEFAULT_BRAND) return folder;
  return `${brand}${PIECE_KEY_SEP}${folder}`;
}

function isValidBrand(brand) {
  return typeof brand === "string" && brand !== DEFAULT_BRAND && BRAND_RE.test(brand);
}

function isValidFolderSegment(folder) {
  if (typeof folder !== "string" || folder.length === 0) return false;
  if (folder === "." || folder === "..") return false;
  if (folder.startsWith(".")) return false;
  if (folder.includes(PIECE_KEY_SEP)) return false;
  if (folder.includes("/") || folder.includes("\\")) return false;
  if (folder.includes("..")) return false;
  return true;
}

// A piece key is always one visible path segment, so it can never point outside a state folder.
// Backslashes are refused on every system, not only on Windows.
function isValidPieceKey(key) {
  return (
    typeof key === "string" &&
    key.length > 0 &&
    key !== "." &&
    key !== ".." &&
    !key.startsWith(".") &&
    !key.includes("/") &&
    !key.includes("\\") &&
    !key.includes("\0") &&
    path.basename(key) === key
  );
}

// Prefixes a job id with the brand. BullMQ ignores a job whose id already exists, so without the
// prefix two brands using the same `metadata.id` would silently lose one set of posts. The
// default brand keeps the plain id.
function brandQualifyJobId(folderName, baseJobId) {
  const { brand } = parsePieceKey(folderName);
  return brand === DEFAULT_BRAND ? baseJobId : `${brand}::${baseJobId}`;
}

module.exports = {
  DEFAULT_BRAND,
  DEFAULT_ACCOUNT_KEY,
  PIECE_KEY_SEP,
  normalizeAccountKey,
  accountQualifyJobId,
  parsePieceKey,
  makePieceKey,
  isValidBrand,
  isValidFolderSegment,
  isValidPieceKey,
  brandQualifyJobId,
};
