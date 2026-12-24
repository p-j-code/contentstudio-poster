// Progress of a multi-step upload, stored in publish_log.json under
// `upload_progress[<logKey>]`.
//
// Posting takes several API calls, and a worker can stop between any two of them. A job
// that is delivered again loads its checkpoint and continues: it reuses media that was
// already uploaded and, above all, returns the saved id when the post is already live.
//
// One gap cannot be closed from this side: if a platform publishes the post and the
// reply is lost, there is nothing to save, and a retry may post twice.

const { readPublishLog, updatePublishLogAtomic } = require("@contentstudio/shared");

function makeUploadCheckpoint(folderPath, logKey) {
  const update = (change) =>
    updatePublishLogAtomic(folderPath, (current) => {
      const log = current || {};
      const progress = log.upload_progress?.[logKey] || {};
      log.upload_progress = {
        ...log.upload_progress,
        [logKey]: { ...progress, ...change(progress) },
      };
      return log;
    });

  return {
    load() {
      const progress = readPublishLog(folderPath)?.upload_progress?.[logKey] || {};
      return {
        childIds: Array.isArray(progress.child_ids) ? progress.child_ids : [],
        parentId: progress.parent_id || null,
        publishedId: progress.published_id || null,
        postActions: { ...progress.post_actions },
      };
    },
    saveChildIds: (ids) => update(() => ({ child_ids: ids })),
    saveParentId: (id) => update(() => ({ parent_id: id })),
    savePublishedId: (id) => update(() => ({ published_id: id })),
    // Follow-ups after publishing, such as setting a thumbnail.
    savePostAction: (name) =>
      update(({ post_actions: done }) => ({
        post_actions: { ...done, [name]: new Date().toISOString() },
      })),
  };
}

module.exports = { makeUploadCheckpoint };
