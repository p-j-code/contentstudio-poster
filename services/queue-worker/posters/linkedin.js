// Posts to LinkedIn: videos, text, single images, image galleries and article links. The author is
// a person or an organisation, see LINKEDIN_PERSON_URN.
//
// Uploaded media and the finished post are saved in the checkpoint as soon as they exist, so a job
// that runs again neither uploads nor posts twice.

const { PERMANENT_MARKER, apiVersion, requestJson, uploadFile } = require("./linkedin-api");
const { uploadVideo, waitForVideo } = require("./linkedin-video");

const NO_CHECKPOINT = {
  load: () => ({ childIds: [], publishedId: null }),
  saveChildIds: () => {},
  savePublishedId: () => {},
};

const versionHeader = () => ({ "LinkedIn-Version": apiVersion() });
const titleOf = (caption) => (caption || "").split("\n")[0].slice(0, 200);
const altTextOf = (caption) => titleOf(caption).slice(0, 120);

function linkedinAuthor(env = process.env) {
  const author = String(env.LINKEDIN_PERSON_URN || "").trim();
  if (!/^urn:li:(?:organization|person):\S+$/.test(author)) {
    throw new Error(
      `Invalid LINKEDIN_PERSON_URN; expected a person or organization URN ${PERMANENT_MARKER}`,
    );
  }
  return author;
}

// Tests replace `request` and `upload`, so nothing is sent.
function transport(deps) {
  return {
    request: deps.request || requestJson,
    upload: deps.upload || uploadFile,
    checkpoint: deps.checkpoint || NO_CHECKPOINT,
  };
}

function postResult(postId) {
  return { urn: postId, url: `https://www.linkedin.com/feed/update/${postId}` };
}

function savedPost(checkpoint) {
  const { publishedId } = checkpoint.load() || {};
  if (!publishedId) return null;
  console.log(`[linkedin] Already posted (${publishedId})`);
  return postResult(publishedId);
}

function savedMedia(checkpoint, type) {
  const { childIds } = checkpoint.load() || {};
  return (childIds || []).filter((id) => String(id).startsWith(`urn:li:${type}:`));
}

async function createPost(caption, content, { request, checkpoint }) {
  const post = await request(
    "https://api.linkedin.com/rest/posts",
    {
      author: linkedinAuthor(),
      commentary: caption,
      visibility: "PUBLIC",
      distribution: {
        feedDistribution: "MAIN_FEED",
        targetEntities: [],
        thirdPartyDistributionChannels: [],
      },
      ...(content ? { content } : {}),
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false,
    },
    null,
    versionHeader(),
  );
  const postId = post.id || post.activity;
  // The post may exist all the same. Trying again could create a second one, so give up here.
  if (!postId) throw new Error(`LinkedIn returned no post id ${PERMANENT_MARKER}`);
  checkpoint.savePublishedId(postId);
  console.log(`[linkedin] ✓ Published: ${postId}`);
  return postResult(postId);
}

async function uploadImage(imagePath, { request, upload }) {
  const { value } = await request(
    "https://api.linkedin.com/rest/images?action=initializeUpload",
    { initializeUploadRequest: { owner: linkedinAuthor() } },
    null,
    versionHeader(),
  );
  if (
    !/^https:\/\//i.test(String(value?.uploadUrl || "")) ||
    !/^urn:li:image:/.test(String(value?.image || ""))
  ) {
    throw new Error(`LinkedIn media response was not a valid image upload ${PERMANENT_MARKER}`);
  }
  await upload(value.uploadUrl, imagePath);
  return value.image;
}

async function postLinkedInVideo(videoPath, caption, thumbnailPath = null, deps = {}) {
  const { request, upload, checkpoint } = transport(deps);
  const done = savedPost(checkpoint);
  if (done) return done;

  let [video] = savedMedia(checkpoint, "video");
  if (!video) {
    video = await uploadVideo(
      { owner: linkedinAuthor(), videoPath, thumbnailPath },
      { request, upload },
    );
    checkpoint.saveChildIds([video]);
  }
  const status = await waitForVideo(video, { request, ...deps.poll });
  if (status !== "AVAILABLE") {
    console.log(`[linkedin] Video is ${status}; LinkedIn will show the post once it is ready`);
  }
  return createPost(
    caption,
    { media: { id: video, title: titleOf(caption) } },
    { request, checkpoint },
  );
}

async function postLinkedInText(caption, deps = {}) {
  const { request, checkpoint } = transport(deps);
  return savedPost(checkpoint) || createPost(caption, null, { request, checkpoint });
}

async function postLinkedInImage(imagePath, caption, deps = {}) {
  const { request, upload, checkpoint } = transport(deps);
  const done = savedPost(checkpoint);
  if (done) return done;

  let [image] = savedMedia(checkpoint, "image");
  if (!image) {
    image = await uploadImage(imagePath, { request, upload });
    checkpoint.saveChildIds([image]);
  }
  return createPost(
    caption,
    { media: { id: image, altText: altTextOf(caption) } },
    { request, checkpoint },
  );
}

// A gallery needs at least two images. A carousel with one is posted as a single image.
async function postLinkedInCarousel(imagePaths, caption, deps = {}) {
  if (imagePaths.length === 0) {
    throw new Error(`LinkedIn carousel has no images ${PERMANENT_MARKER}`);
  }
  if (imagePaths.length === 1) return postLinkedInImage(imagePaths[0], caption, deps);

  const { request, upload, checkpoint } = transport(deps);
  const done = savedPost(checkpoint);
  if (done) return done;

  const images = savedMedia(checkpoint, "image");
  for (let i = images.length; i < imagePaths.length; i++) {
    images.push(await uploadImage(imagePaths[i], { request, upload }));
    checkpoint.saveChildIds(images);
    console.log(`[linkedin] ✓ Uploaded image ${i + 1}/${imagePaths.length}`);
  }
  const altText = altTextOf(caption);
  return createPost(
    caption,
    { multiImage: { images: images.map((id) => ({ id, altText })) } },
    { request, checkpoint },
  );
}

// LinkedIn does not read the page behind the link, so the title and description come from the
// caption.
async function postLinkedInArticle(articleUrl, caption, deps = {}) {
  const { request, checkpoint } = transport(deps);
  const article = {
    source: articleUrl,
    title: titleOf(caption),
    description: (caption || "").slice(0, 256),
  };
  return savedPost(checkpoint) || createPost(caption, { article }, { request, checkpoint });
}

module.exports = {
  linkedinAuthor,
  postLinkedInVideo,
  postLinkedInText,
  postLinkedInImage,
  postLinkedInCarousel,
  postLinkedInArticle,
};
