// Checks images before a piece can be approved. Without this, a bad image would only be noticed
// during posting, when the piece may already be live on another platform.

const fs = require("fs");
const path = require("path");

// The stricter of Instagram's and Facebook's limits for feed images.
const LIMITS = {
  maxBytes: 8 * 1024 * 1024,
  minSide: 320,
  minAspect: 0.8, // 4:5 portrait
  maxAspect: 1.91, // 1.91:1 landscape
};

const megabytes = (bytes) => (bytes / 1024 / 1024).toFixed(1);

async function imageProblem(imagePath, sharp, limits) {
  const { size } = fs.statSync(imagePath);
  if (size > limits.maxBytes) {
    return `file size ${megabytes(size)}MB exceeds ${megabytes(limits.maxBytes)}MB limit`;
  }
  const { width, height } = await sharp(imagePath).metadata();
  if (!width || !height) return "unreadable image, it has no dimensions";
  if (Math.min(width, height) < limits.minSide) {
    return `${width}x${height} below minimum ${limits.minSide}px`;
  }
  const aspect = width / height;
  if (aspect < limits.minAspect || aspect > limits.maxAspect) {
    return `aspect ratio ${aspect.toFixed(2)} outside ${limits.minAspect} to ${limits.maxAspect}`;
  }
  return null;
}

// Returns the first problem with the file's name in front, or null.
//
// sharp needs a binary for the machine it runs on. If that is missing, images are let through with
// a warning: refusing every image would be worse than checking none.
async function preflightImages(
  imagePaths,
  { loadSharp = () => require("sharp"), limits = LIMITS } = {},
) {
  if (imagePaths.length === 0) return null;
  let sharp;
  try {
    sharp = loadSharp();
  } catch (error) {
    console.warn(`[watcher] sharp is not available, images are not checked: ${error.message}`);
    return null;
  }

  for (const imagePath of imagePaths) {
    let problem;
    try {
      problem = await imageProblem(imagePath, sharp, limits);
    } catch (error) {
      problem = `unreadable (${error.message})`;
    }
    if (problem) return `${path.basename(imagePath)}: ${problem}`;
  }
  return null;
}

module.exports = { LIMITS, preflightImages };
