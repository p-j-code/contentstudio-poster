// Checks the Cloudflare R2 settings with a small test image: upload it, read it from its public
// address as Instagram would, and delete it again.
//
//   node scripts/check-r2.js

require("dotenv").config();
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { deleteImage, uploadImage } = require("../services/queue-worker/posters/r2");

// A transparent PNG of one pixel.
const IMAGE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contentstudio-r2-check-"));
  const file = path.join(dir, "check.png");
  fs.writeFileSync(file, IMAGE);
  try {
    const url = await uploadImage(file);
    console.log(`✓ Uploaded: ${url}`);
    const response = await fetch(url);
    const body = Buffer.from(await response.arrayBuffer());
    await deleteImage(file);
    if (!response.ok || !body.equals(IMAGE)) {
      throw new Error(
        `The public address answered HTTP ${response.status}. Turn on public access for the bucket and check CLOUDFLARE_R2_PUBLIC_DOMAIN.`,
      );
    }
    console.log("✓ The public address works. Instagram can fetch images from it.");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`✗ ${error.message}`);
  process.exit(1);
});
