const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "poster-folders-")));
process.env.CONTENT_ROOT = ROOT;
const {
  STATES,
  currentStateOf,
  ensureStateDirs,
  getFolderPath,
  moveToState,
  readPublishLog,
  stateDir,
  transitionStateAtomic,
  updatePublishLogAtomic,
  withPieceLock,
  writePublishLog,
} = require("./index");

ensureStateDirs();
test.before(() => test.mock.method(console, "log", () => {}));
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

function makePiece(name, state = STATES.PENDING, log = { published: {} }) {
  const folder = path.join(stateDir(state), name);
  fs.mkdirSync(folder, { recursive: true });
  writePublishLog(folder, log);
  return folder;
}

// Runs code in a second process that shares the content folder.
function inOtherProcess(code, ...args) {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const shared = require(${JSON.stringify(require.resolve("./index"))}); ${code}`,
      ...args,
    ],
    { env: { ...process.env, CONTENT_ROOT: ROOT }, stdio: ["ignore", "pipe", "inherit"] },
  );
  let output = "";
  return {
    ready: new Promise((resolve) => {
      child.stdout.on("data", (chunk) => {
        output += chunk;
        resolve();
      });
    }),
    done: new Promise((resolve) => child.on("exit", () => resolve(output.trim()))),
  };
}

test("a piece is found in whichever state it is, by its full key", () => {
  const acme = makePiece("acme__bread", STATES.PENDING);
  const globex = makePiece("globex__bread", STATES.PUBLISHED);
  const plain = makePiece("bread", STATES.FAILED);
  assert.equal(getFolderPath("acme__bread"), acme);
  assert.equal(getFolderPath("globex__bread"), globex);
  assert.equal(getFolderPath("bread"), plain);
  assert.equal(currentStateOf("globex__bread"), STATES.PUBLISHED);
  assert.equal(currentStateOf("missing"), null);
});

test("keys that are not a plain folder name are refused", () => {
  for (const key of ["../outside", "a/b", "acme__bread/x", ".", ".."]) {
    assert.equal(getFolderPath(key), null, key);
    assert.throws(() => moveToState(key, STATES.PUBLISHED), { code: "INVALID_PIECE_KEY" }, key);
  }
});

test("a move keeps the log and records the reason", () => {
  const source = makePiece("moved", STATES.IN_PROGRESS, { piece_id: "p1", published: {} });
  const target = moveToState("moved", STATES.PUBLISHED, "Everything was posted");
  assert.equal(target, path.join(stateDir(STATES.PUBLISHED), "moved"));
  assert.equal(fs.existsSync(source), false);
  const log = readPublishLog(target);
  assert.equal(log.piece_id, "p1");
  const { at, ...entry } = log.state_history.at(-1);
  assert.ok(at);
  assert.deepEqual(entry, {
    from: STATES.IN_PROGRESS,
    to: STATES.PUBLISHED,
    reason: "Everything was posted",
  });
});

test("a move is refused when the piece is not where the caller expects it", () => {
  makePiece("expected", STATES.PUBLISHED);
  assert.throws(
    () => transitionStateAtomic("expected", STATES.FAILED, { expectedState: STATES.PENDING }),
    { code: "STATE_CONFLICT", actualState: STATES.PUBLISHED },
  );
  assert.equal(currentStateOf("expected"), STATES.PUBLISHED);
});

test("of two processes that move the same piece, one wins", async () => {
  makePiece("contested");
  const code = `
    try {
      shared.moveToState("contested", process.argv[1], "", { expectedState: "PENDING" });
    } catch (error) { console.log(error.code); }`;
  const outputs = await Promise.all(
    [STATES.PUBLISHED, STATES.FAILED].map((state) => inOtherProcess(code, state).done),
  );
  assert.equal(outputs.filter((output) => output === "STATE_CONFLICT").length, 1);
  assert.ok([STATES.PUBLISHED, STATES.FAILED].includes(currentStateOf("contested")));
});

test("a move waits for the lock, and a late log update follows the piece", async () => {
  const oldPath = makePiece("locked", STATES.PENDING, { count: 0 });
  const holder = inOtherProcess(`
    shared.withPieceLock("locked", () => {
      require("fs").writeSync(1, "locked");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    });`);
  await holder.ready;
  const started = Date.now();
  const newPath = moveToState("locked", STATES.PUBLISHED);
  assert.ok(Date.now() - started >= 150, "the move did not wait for the other process");
  await holder.done;

  updatePublishLogAtomic(oldPath, (log) => ({ ...log, count: log.count + 1 }));
  assert.equal(readPublishLog(newPath).count, 1);
  assert.equal(fs.existsSync(oldPath), false);
});

test("updates from several processes are all kept", async () => {
  const folder = makePiece("counter", STATES.PENDING, { count: 0 });
  const code = `
    for (let i = 0; i < 20; i++) {
      shared.updatePublishLogAtomic(process.argv[1], (log) => ({ ...log, count: log.count + 1 }));
    }`;
  await Promise.all([1, 2, 3, 4].map(() => inOtherProcess(code, folder).done));
  assert.equal(readPublishLog(folder).count, 80);
  assert.deepEqual(fs.readdirSync(folder), ["publish_log.json"]);
  assert.deepEqual(fs.readdirSync(path.join(ROOT, ".piece-locks")), []);
});

test("an update that returns nothing leaves the log alone", () => {
  const folder = makePiece("unchanged", STATES.PENDING, { value: 1 });
  assert.deepEqual(
    updatePublishLogAtomic(folder, () => undefined),
    { value: 1 },
  );
  assert.deepEqual(readPublishLog(folder), { value: 1 });
});

test("the lock cannot be held across asynchronous work", () => {
  assert.throws(() => withPieceLock("async", async () => {}), /must be synchronous/);
});
