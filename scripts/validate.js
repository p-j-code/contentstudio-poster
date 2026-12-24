// Checks that the parts of the repository fit together: things that the tests do not see.
//
//   npm run validate

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const { isBuiltin } = require("node:module");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const problems = [];
let checks = 0;

function check(ok, problem) {
  checks += 1;
  if (!ok) problems.push(problem);
}

const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const readJson = (file) => JSON.parse(read(file));
const exists = (file) => fs.existsSync(path.join(ROOT, file));

function filesIn(dir, extension) {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : filesIn(file, extension);
    return entry.name.endsWith(extension) ? [file] : [];
  });
}

const matches = (text, pattern) => [...text.matchAll(pattern)].map((match) => match[1]);

const PACKAGES = [
  "shared",
  ...fs.readdirSync(path.join(ROOT, "services")).map((n) => `services/${n}`),
];
const scripts = [...PACKAGES, "scripts"].flatMap((dir) => filesIn(dir, ".js"));
const isTest = (file) => file.endsWith(".test.js");

// Every script can be parsed. The files for the browser are modules, which `node --check` only
// accepts through standard input.
for (const file of scripts) {
  const isModule = /^(import|export) /m.test(read(file));
  try {
    execFileSync(
      process.execPath,
      isModule ? ["--check", "--input-type=module", "-"] : ["--check", file],
      {
        cwd: ROOT,
        input: isModule ? read(file) : undefined,
        stdio: ["pipe", "ignore", "pipe"],
      },
    );
    check(true);
  } catch (error) {
    check(false, `${file} has a syntax error:\n${error.stderr}`);
  }
}

// Every package lists what it uses, and nothing else. npm puts all packages in one folder, so a
// missing entry would only fail once a service is installed alone.
for (const dir of PACKAGES) {
  const declared = new Set(Object.keys(readJson(`${dir}/package.json`).dependencies || {}));
  const used = new Set(
    filesIn(dir, ".js")
      .flatMap((file) => matches(read(file), /(?:require|import)\("([^."][^"]*)"\)/g))
      .filter((name) => !isBuiltin(name))
      .map((name) =>
        name
          .split("/")
          .slice(0, name.startsWith("@") ? 2 : 1)
          .join("/"),
      ),
  );
  for (const name of used) check(declared.has(name), `${dir} uses ${name} without listing it`);
  for (const name of declared) check(used.has(name), `${dir} lists ${name} but does not use it`);
}

// .env.example and the code know the same settings.
const documented = new Set(matches(read(".env.example"), /^([A-Z0-9_]+)=/gm));
const code = scripts
  .filter((file) => !isTest(file))
  .map(read)
  .join("\n");
const compose = read("docker-compose.yml");
const inCode = new Set(matches(code, /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g));
const settings = [
  ...matches(code, /\benv\.([A-Z][A-Z0-9_]+)/g),
  ...matches(
    code,
    /(?:setting|millisecondsFrom|positiveEnvMs|timeoutFromEnv|pollSetting)\(\s*"([A-Z0-9_]+)"/g,
  ),
  ...matches(compose, /\$\{([A-Z0-9_]+)/g),
];
for (const name of new Set(settings)) {
  check(documented.has(name), `${name} is missing from .env.example`);
}
for (const name of documented)
  check(inCode.has(name), `.env.example has ${name}, but no code uses it`);

// Every kind of job has a poster and a place in the publish log. Facebook groups are tracked
// separately.
const { JOBS, LOG_KEY, mediaPresent, isValidPieceKey } = require("../shared");
const { POSTERS } = require("../services/queue-worker/dispatch");
for (const job of Object.values(JOBS)) {
  check(typeof POSTERS[job] === "function", `The worker has no poster for ${job}`);
  check(Boolean(LOG_KEY[job]) || job === JOBS.FB_GROUP, `${job} has no key in the publish log`);
}

// Settings that protect against posting twice or losing jobs.
const worker = read("services/queue-worker/index.js");
check(/concurrency: 1\b/.test(worker), "The worker must run one job at a time");
check(/lockDuration: /.test(worker), "The worker must keep a job locked for longer than an upload");
check(
  compose.includes("--maxmemory-policy noeviction"),
  "Redis must not drop queue data when its memory is full",
);

// No test is left out by accident.
for (const file of scripts.filter(isTest)) {
  check(!/\b(?:describe|test|it)\.(?:only|skip)\b/.test(read(file)), `${file} skips tests`);
}

// The samples are complete.
for (const name of fs.readdirSync(path.join(ROOT, "samples"))) {
  const folder = path.join(ROOT, "samples", name);
  if (!fs.statSync(folder).isDirectory()) continue;
  check(isValidPieceKey(name), `samples/${name} is not a valid folder name`);
  check(
    mediaPresent(folder, readJson(`samples/${name}/_metadata.json`)),
    `samples/${name} lacks a file`,
  );
}

// Links between the documents work.
for (const file of ["README.md", "THIRD_PARTY_NOTICES.md", ...filesIn("docs", ".md")]) {
  for (const link of matches(read(file), /\]\(([^)#:]+)(?:#[^)]*)?\)/g)) {
    check(
      exists(path.join(path.dirname(file), link)),
      `${file} links to ${link}, which is missing`,
    );
  }
}

for (const problem of problems) console.error(`✗ ${problem}`);
console.log(`${checks} checks, ${problems.length} problem${problems.length === 1 ? "" : "s"}`);
process.exitCode = problems.length === 0 ? 0 : 1;
