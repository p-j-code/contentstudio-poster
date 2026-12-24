// Decides whether a failed post is worth another try. Kept apart from index.js so that it can be
// tested without connecting to Redis.

// Several of these texts are written by the posters themselves. When you change a message there,
// change it here too.
const PERMANENT = [
  // Meta: the daily limit is used up, or the login is no longer valid.
  /uploadLimitExceeded/,
  /code 190|Session has expired/i,
  // Meta: the file was refused, and it will not change between attempts.
  /Container encoding failed/,
  /FB video encoding error:/,
  /carousel child container/i,
  // Meta: sometimes the "do not retry" flag only appears inside the message.
  /["']?retriable["']?\s*:\s*false/i,
  /\[facebook groups disabled\]/i,
  // YouTube: more attempts only use up more of the quota. Other 403 answers may pass.
  /quotaExceeded|dailyLimitExceeded/i,
  // LinkedIn: 400, 401, 403 or 422.
  /\[linkedin permanent\]/i,
];

function isPermanentError(error) {
  if (error?.retriable === false || error?.metaError?.retriable === false) return true;
  const message = error?.message || "";
  return PERMANENT.some((pattern) => pattern.test(message));
}

module.exports = { isPermanentError };
