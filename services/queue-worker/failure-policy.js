// Tells whether a failed job is finished or will be tried again. BullMQ reports both with the
// same event. Counting attempts is not enough: a job that throws UnrecoverableError or stalls too
// often ends before its attempts are used up.

function isTerminalFailure({ state, attemptsMade, attempts, err } = {}) {
  const message = String((err && err.message) || "");
  const name = String((err && err.name) || "");

  return (
    state === "failed" ||
    name === "UnrecoverableError" ||
    /stalled more than allowable limit/i.test(message) ||
    (Number.isFinite(attemptsMade) &&
      Number.isFinite(attempts) &&
      attempts > 0 &&
      attemptsMade >= attempts)
  );
}

async function jobFailureIsTerminal(job, err) {
  if (!job) return false;

  let state = null;
  try {
    state = typeof job.getState === "function" ? await job.getState() : null;
  } catch {
    // Redis may be down right now. The error and the attempt count still give an answer.
  }

  return isTerminalFailure({
    state,
    attemptsMade: Number(job.attemptsMade),
    attempts: Number(job.opts && job.opts.attempts),
    err,
  });
}

module.exports = { isTerminalFailure, jobFailureIsTerminal };
