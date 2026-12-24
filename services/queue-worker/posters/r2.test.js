const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { makeImages } = require("./fakes");
const { r2Key, uploadImage, deleteImage } = require("./r2");

const SETTINGS = {
  CLOUDFLARE_R2_ACCESS_KEY_ID: "test-key",
  CLOUDFLARE_R2_PUBLIC_DOMAIN: "https://media.example.com/",
  CLOUDFLARE_R2_BUCKET_NAME: "test-bucket",
};

test.beforeEach(() => Object.assign(process.env, SETTINGS));
test.after(() => {
  for (const name of Object.keys(SETTINGS)) delete process.env[name];
});

function withImage(t) {
  const { dir, paths } = makeImages(1);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return paths[0];
}

test("an image gets a public address and is removed under the same name", async (t) => {
  const image = withImage(t);
  const sent = [];
  const s3Client = { send: async (command) => sent.push(command.input) };

  assert.equal(await uploadImage(image, { s3Client }), `https://media.example.com/${r2Key(image)}`);
  await deleteImage(image, { s3Client });

  assert.equal(sent[0].ContentType, "image/jpeg");
  assert.deepEqual(
    sent.map(({ Bucket, Key }) => ({ Bucket, Key })),
    [
      { Bucket: "test-bucket", Key: r2Key(image) },
      { Bucket: "test-bucket", Key: r2Key(image) },
    ],
  );
});

test("missing settings are named in the error", async (t) => {
  const image = withImage(t);
  process.env.CLOUDFLARE_R2_PUBLIC_DOMAIN = "";
  await assert.rejects(uploadImage(image), /CLOUDFLARE_R2_PUBLIC_DOMAIN/);
  process.env.CLOUDFLARE_R2_ACCESS_KEY_ID = "";
  await assert.rejects(uploadImage(image), /CLOUDFLARE_R2_ACCESS_KEY_ID/);
});

test("a failed clean-up does not fail the post", async (t) => {
  const image = withImage(t);
  const s3Client = {
    send: async () => {
      throw new Error("R2 is down");
    },
  };
  await deleteImage(image, { s3Client });
});
