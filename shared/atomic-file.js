const fs = require("fs");
const path = require("path");

function uniqueTempPath(filePath) {
  return `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function fsyncDirectory(directoryPath) {
  let fd = null;
  try {
    fd = fs.openSync(directoryPath, "r");
    fs.fsyncSync(fd);
  } catch (error) {
    // Some non-POSIX/network filesystems do not support fsync on directories.
    // The file itself is still fsynced; only ignore that explicit capability
    // limitation, not ordinary IO failures.
    if (!["EINVAL", "ENOTSUP", "EISDIR"].includes(error.code)) throw error;
  } finally {
    if (fd != null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function atomicWriteJsonFile(filePath, value) {
  const tmpPath = uniqueTempPath(filePath);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(value, null, 2), "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
    fsyncDirectory(path.dirname(filePath));
  } catch (error) {
    if (fd != null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw error;
  }
}

module.exports = { uniqueTempPath, atomicWriteJsonFile, fsyncDirectory };
