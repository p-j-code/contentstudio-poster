// Moves a piece out of IN_PROGRESS once every platform it targets has an outcome.

const { STATES, moveToState, summarizeCompletion } = require("@contentstudio/shared");
const {
  fireContentPostedBg,
  prepareContentPostedDelivery,
} = require("@contentstudio/shared/content-posted");
const { safePlatformErrorMessage } = require("@contentstudio/shared/redact");

// Returns null while platforms are still open. Otherwise returns the counts and whether
// this call moved the piece. Throws only when the webhook could not be saved; the piece
// then stays in IN_PROGRESS.
function finishPiece(folderName, log) {
  const { allResolved, successCount, failCount, targets } = summarizeCompletion(log);
  if (!allResolved) return null;

  // One live post is enough for PUBLISHED: the failed platforms can be retried from
  // there. FAILED means nothing was posted, and then no webhook is sent either.
  const state = successCount > 0 ? STATES.PUBLISHED : STATES.FAILED;
  const reason =
    failCount === 0
      ? `All ${targets.length} target platforms posted successfully`
      : successCount === 0
        ? `All ${targets.length} target platforms failed permanently`
        : `Partially posted (${successCount}/${targets.length} succeeded, ${failCount} failed)`;

  // Saved to disk before the move, so a crash in between cannot lose the event.
  if (state === STATES.PUBLISHED) prepareContentPostedDelivery(folderName, log);

  let moved = false;
  try {
    moved = Boolean(moveToState(folderName, state, reason));
  } catch (e) {
    // The dashboard's misplaced-piece check repairs a move that failed here.
    console.error(
      `[worker] Could not move "${folderName}" to ${state}: ${safePlatformErrorMessage(e)}`,
    );
  }
  // Sent only for a real transition, and not awaited: a slow receiver must not hold up
  // the next post.
  if (moved && state === STATES.PUBLISHED) fireContentPostedBg(folderName, log);

  return { state, moved, successCount, failCount, targetCount: targets.length };
}

module.exports = { finishPiece };
