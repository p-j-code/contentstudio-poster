const test = require("node:test");
const assert = require("node:assert/strict");
const {
  DEFAULT_BRAND,
  accountQualifyJobId,
  brandQualifyJobId,
  isValidBrand,
  isValidFolderSegment,
  isValidPieceKey,
  makePieceKey,
  parsePieceKey,
} = require("./index");

test("a key is split at the first separator", () => {
  assert.deepEqual(parsePieceKey("acme__bread-storage"), {
    brand: "acme",
    folder: "bread-storage",
  });
  assert.deepEqual(parsePieceKey("acme__bread__storage"), {
    brand: "acme",
    folder: "bread__storage",
  });
});

test("everything else belongs to the default brand, with the whole key as the folder", () => {
  const names = ["bread-storage", "Acme__bread", "ac_me__bread", "acme__", "__bread", "__", ""];
  for (const name of [...names, `${DEFAULT_BRAND}__bread`]) {
    assert.deepEqual(parsePieceKey(name), { brand: DEFAULT_BRAND, folder: name });
  }
});

test("keys are built so that they can be split again", () => {
  assert.equal(makePieceKey("acme", "bread"), "acme__bread");
  assert.equal(makePieceKey(DEFAULT_BRAND, "bread"), "bread");
  for (const brand of ["acme", DEFAULT_BRAND]) {
    assert.deepEqual(parsePieceKey(makePieceKey(brand, "bread")), { brand, folder: "bread" });
  }
});

test("brands are lowercase letters, digits and hyphens", () => {
  for (const brand of ["acme", "acme-2", "a"]) assert.equal(isValidBrand(brand), true, brand);
  for (const brand of ["", DEFAULT_BRAND, "Acme", "ac_me", "ac/me", "ac.me", "acme ", null, 42]) {
    assert.equal(isValidBrand(brand), false, String(brand));
  }
});

test("folder names cannot hide a separator or a path", () => {
  for (const folder of ["bread", "bread_01", "bread.v2", "2026-01-15-bread"]) {
    assert.equal(isValidFolderSegment(folder), true, folder);
  }
  for (const folder of ["", ".", "..", ".hidden", "a__b", "a/b", "a\\b", "a..b", null]) {
    assert.equal(isValidFolderSegment(folder), false, String(folder));
  }
});

test("a piece key is always one visible folder name", () => {
  assert.equal(isValidPieceKey("acme__bread"), true);
  for (const key of ["", ".", "..", ".hidden", "../bread", "a/b", "a\\b", "a\0b", null]) {
    assert.equal(isValidPieceKey(key), false, String(key));
  }
});

test("job ids carry the brand and the account, unless they are the default ones", () => {
  assert.equal(brandQualifyJobId("acme__bread", "id-1::ig_reel"), "acme::id-1::ig_reel");
  assert.equal(brandQualifyJobId("globex__bread", "id-1::ig_reel"), "globex::id-1::ig_reel");
  assert.equal(brandQualifyJobId("bread", "id-1::ig_reel"), "id-1::ig_reel");
  assert.equal(accountQualifyJobId("acme-recipes", "id-1::ig_reel"), "acme-recipes::id-1::ig_reel");
  assert.equal(accountQualifyJobId("default", "id-1::ig_reel"), "id-1::ig_reel");
});
