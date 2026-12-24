// Serves a piece's video, thumbnail, images and captions to the dashboard.

const fs = require("node:fs");
const path = require("node:path");
const { getCaptions, getImagePaths, readMetadata } = require("@contentstudio/shared");
const { resolvePiecePath } = require("../lib/pieces");

// Parses a single-range `Range` header, which browsers need for seeking in a video.
// Returns null for anything unsatisfiable or malformed.
function parseByteRange(header, fileSize) {
  if (typeof header !== "string" || !Number.isSafeInteger(fileSize) || fileSize <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;

  let start;
  let end;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
    start = Math.max(0, fileSize - suffixLength);
    end = fileSize - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : fileSize - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
    if (start >= fileSize || start > end) return null;
    end = Math.min(end, fileSize - 1);
  }
  return { start, end };
}

function mountPreviewRoutes(app) {
  app.get("/api/piece/:folderName/captions", (req, res) => {
    const folderPath = resolvePiecePath(req.params.folderName);
    if (!folderPath) return res.status(404).json({ error: "Piece not found" });
    let metadata = null;
    try {
      metadata = readMetadata(folderPath);
    } catch (_) {}
    try {
      res.setHeader("Cache-Control", "no-store");
      return res.json({ ok: true, captions: getCaptions(folderPath, metadata) });
    } catch (e) {
      console.error("[ui] captions read error:", e.message);
      return res.status(500).json({ error: "Could not read captions" });
    }
  });

  app.get("/preview/:folderName/video", (req, res) => {
    const folderPath = resolvePiecePath(req.params.folderName);
    if (!folderPath) return res.status(404).send("Not found");
    const videoPath = path.join(folderPath, "video.mp4");
    if (!fs.existsSync(videoPath)) return res.status(404).send("video.mp4 not found");

    const stat = fs.statSync(videoPath);
    const fileSize = stat.size;
    const range = req.headers.range;

    if (range) {
      const parsed = parseByteRange(range, fileSize);
      if (!parsed) {
        res.setHeader("Content-Range", `bytes */${fileSize}`);
        return res.status(416).end();
      }
      const { start, end } = parsed;
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${fileSize}`,
        "Accept-Ranges": "bytes",
        "Content-Length": end - start + 1,
        "Content-Type": "video/mp4",
      });
      fs.createReadStream(videoPath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        "Content-Length": fileSize,
        "Content-Type": "video/mp4",
        "Accept-Ranges": "bytes",
      });
      fs.createReadStream(videoPath).pipe(res);
    }
  });

  app.get("/preview/:folderName/thumb", (req, res) => {
    const folderPath = resolvePiecePath(req.params.folderName);
    if (!folderPath) return res.status(404).send("Not found");
    const thumbPath = path.join(folderPath, "thumbnail.png");
    if (!fs.existsSync(thumbPath)) return res.status(404).send("thumbnail.png not found");
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "max-age=3600");
    fs.createReadStream(thumbPath).pipe(res);
  });

  // Images are addressed by position in the piece's own list. The URL never carries a
  // file name, so there is nothing to point outside the folder with.
  app.get("/preview/:folderName/image/:index", (req, res) => {
    const folderPath = resolvePiecePath(req.params.folderName);
    if (!folderPath) return res.status(404).send("Not found");

    let metadata;
    try {
      metadata = readMetadata(folderPath);
    } catch {
      return res.status(404).send("_metadata.json not found");
    }

    const images = getImagePaths(folderPath, metadata);
    const i = parseInt(req.params.index, 10);
    if (!Number.isInteger(i) || i < 0 || i >= images.length) {
      return res.status(404).send("Image index out of range");
    }
    const p = images[i];
    if (!p || !fs.existsSync(p)) return res.status(404).send("Image not found");

    const ext = path.extname(p).toLowerCase();
    const contentType =
      ext === ".png"
        ? "image/png"
        : ext === ".webp"
          ? "image/webp"
          : ext === ".gif"
            ? "image/gif"
            : "image/jpeg";
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "max-age=3600");
    fs.createReadStream(p).pipe(res);
  });
}

module.exports = { mountPreviewRoutes, parseByteRange };
