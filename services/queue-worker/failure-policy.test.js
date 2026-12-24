const test = require("node:test");
const assert = require("node:assert/strict");

const { isTerminalFailure, jobFailureIsTerminal } = require("./failure-policy");

test("terminal BullMQ failed state is recorded even before attempt limit", () => {
  assert.equal(
    isTerminalFailure({
      state: "failed",
      attemptsMade: 1,
      attempts: 5,
      err: new Error("content rejected"),
    }),
    true,
  );
});

test("UnrecoverableError and terminal stalled errors are recorded immediately", () => {
  const unrecoverable = new Error("bad media");
  unrecoverable.name = "UnrecoverableError";
  assert.equal(
    isTerminalFailure({
      state: "waiting",
      attemptsMade: 1,
      attempts: 5,
      err: unrecoverable,
    }),
    true,
  );
  assert.equal(
    isTerminalFailure({
      state: "unknown",
      attemptsMade: 4,
      attempts: 5,
      err: new Error("job stalled more than allowable limit"),
    }),
    true,
  );
});

test("ordinary retrying attempt is not recorded as permanent", () => {
  assert.equal(
    isTerminalFailure({
      state: "delayed",
      attemptsMade: 2,
      attempts: 5,
      err: new Error("socket timeout"),
    }),
    false,
  );
});

test("exhausted attempts remain a terminal fallback when state lookup fails", async () => {
  const job = {
    attemptsMade: 5,
    opts: { attempts: 5 },
    async getState() {
      throw new Error("redis unavailable");
    },
  };
  assert.equal(await jobFailureIsTerminal(job, new Error("timeout")), true);
});
