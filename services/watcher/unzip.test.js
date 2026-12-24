const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const AdmZip = require("adm-zip");

const { extractZip, zipProblem } = require("./unzip");

const KEY = "acme__bread-storage";
const SYMLINK = (0o120777 << 16) >>> 0;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contentstudio-unzip-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// AdmZip cleans up the names it is given, so an unsafe name has to be set afterwards.
function writeZip(dir, files, change = () => {}) {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content));
  change(zip.getEntries());
  const zipPath = path.join(dir, `${KEY}.zip`);
  zip.writeZip(zipPath);
  return zipPath;
}

function assertRefused(dir, zipPath, reason) {
  assert.throws(() => extractZip(zipPath, dir), reason);
  assert.deepEqual(fs.readdirSync(dir), [`${KEY}.zip.rejected`], "only the kept ZIP is left");
}

test("a ZIP becomes a folder of the same name, without the files macOS adds", (t) => {
  const dir = tempDir(t);
  const zipPath = writeZip(dir, {
    [`${KEY}/`]: "",
    [`${KEY}/_metadata.json`]: '{"id":"1"}',
    [`${KEY}/captions/instagram.txt`]: "Fresh bread",
    [`${KEY}/.DS_Store`]: "x",
    [`__MACOSX/${KEY}/._metadata.json`]: "x",
  });
  assert.equal(extractZip(zipPath, dir), path.join(dir, KEY));
  assert.deepEqual(fs.readdirSync(dir), [KEY]);
  assert.deepEqual(fs.readdirSync(path.join(dir, KEY)).sort(), ["_metadata.json", "captions"]);
  assert.equal(
    fs.readFileSync(path.join(dir, KEY, "captions", "instagram.txt"), "utf8"),
    "Fresh bread",
  );
});

test("a path that leaves the folder is refused", (t) => {
  const dir = tempDir(t);
  const zipPath = writeZip(dir, { [`${KEY}/file.txt`]: "x" }, ([entry]) => {
    entry.entryName = `${KEY}/../../escape.txt`;
  });
  assertRefused(dir, zipPath, /unsafe zip entry path/);
});

test("a second folder in the ZIP is refused", (t) => {
  const dir = tempDir(t);
  const zipPath = writeZip(dir, {
    [`${KEY}/_metadata.json`]: "{}",
    "acme__other/file.txt": "x",
  });
  assertRefused(dir, zipPath, /outside the named piece folder/);
});

test("a symbolic link in the ZIP is refused", (t) => {
  const dir = tempDir(t);
  const zipPath = writeZip(dir, { [`${KEY}/link`]: "../../outside" }, ([entry]) => {
    entry.header.attr = SYMLINK;
    entry.header.made = (3 << 8) | 20; // written by Unix
  });
  assertRefused(dir, zipPath, /special zip entry/);
});

test("an existing piece is never overwritten", (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, KEY));
  fs.writeFileSync(path.join(dir, KEY, "_metadata.json"), "original");
  const zipPath = writeZip(dir, { [`${KEY}/_metadata.json`]: "replacement" });
  assert.throws(() => extractZip(zipPath, dir), /already exists/);
  assert.equal(fs.readFileSync(path.join(dir, KEY, "_metadata.json"), "utf8"), "original");
  assert.ok(fs.existsSync(`${zipPath}.rejected`));
});

test("a damaged ZIP is refused and kept", (t) => {
  const dir = tempDir(t);
  const zipPath = path.join(dir, `${KEY}.zip`);
  fs.writeFileSync(zipPath, "not a zip");
  assertRefused(dir, zipPath, /was not unpacked/);
});

test("entry names are checked in detail", () => {
  const file = (entryName) => ({ entryName, isDirectory: false });
  assert.equal(zipProblem([file(`${KEY}/a.txt`)], KEY), null);
  assert.equal(zipProblem([{ entryName: `${KEY}/`, isDirectory: true }], KEY), null);
  for (const name of [
    "",
    "/etc/passwd",
    "C:/file",
    `${KEY}\\file`,
    `${KEY}//file`,
    `${KEY}/./file`,
    `${KEY}/a\u0000b`,
  ]) {
    assert.match(zipProblem([file(name)], KEY), /unsafe/, JSON.stringify(name));
  }
  assert.match(zipProblem([file(KEY)], KEY), /must be a folder/);
  assert.match(zipProblem([], KEY), /empty/);
  assert.match(zipProblem([file("../a/b")], "../a"), /filename/);
});
