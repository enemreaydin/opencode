// The task repositories: where they come from, how their tests run, and which pages would leak the solution.
// Shared by find-candidates.ts and run-task.ts so both run the hidden tests the same way.
import fs from "fs"
import os from "os"
import path from "path"

// Any GitHub CLI call: it is denied entirely during runs (developer decision 2026-11-29). Matches `gh`, `/usr/bin/gh`
// and `cd x && gh`, but not the `/gh/` path segment of a jsdelivr URL.
const GH_CLI = /(^|[\s;&|("'/])gh(\s|"|$)/

export const repos = [
  {
    name: "es-toolkit",
    url: "https://github.com/toss/es-toolkit.git",
    github: "toss/es-toolkit",
    // Pinned so the commit list does not move when upstream gets new commits.
    head: "24e7a7b8cb8035fae1ea2e7b507aab96698a38b9",
    lockfile: "yarn.lock",
    testRoot: "",
    isSource: (file: string) => /^src\/.*\.ts$/.test(file) && !file.endsWith(".spec.ts"),
    isTestSupport: (file: string) => /^src\/.*\.spec\.ts$/.test(file),
    isTestFile: (file: string) => /^src\/.*\.spec\.ts$/.test(file),
    command: (files: string[], report: string) => [
      "node_modules/.bin/vitest",
      "run",
      ...files,
      // bun creates node_modules (yarn does not), and the repo config does not exclude it.
      "--exclude",
      "**/node_modules/**",
      "--reporter=json",
      `--outputFile=${report}`,
    ],
    parse: parseVitest,
    // Lower-case text that, inside a fetched URL, shell command or search, points at the repo's own pages.
    // Mirrors the deny rules in opencode-config.json; the leak check also catches what those rules miss
    // (other case, shell commands, search results).
    leaks: {
      text: [
        "github.com/toss/es-toolkit",
        "githubusercontent.com/toss/es-toolkit",
        "github.com/repos/toss/es-toolkit",
        "npmjs.com/package/es-toolkit",
        "registry.npmjs.org/es-toolkit",
        "unpkg.com/es-toolkit",
        "jsdelivr.net/npm/es-toolkit",
        "jsdelivr.net/gh/toss/es-toolkit",
        "jsdelivr.com/package/npm/es-toolkit",
        "es-toolkit.dev",
        // gh and git commands name the repo without a host, e.g. `gh pr view -R toss/es-toolkit`.
        "toss/es-toolkit",
        // URL-encoded slug, e.g. a GitHub search query `repo%3Atoss%2Fes-toolkit`.
        "toss%2fes-toolkit",
        // GitHub search finds the fix commit without naming the repo.
        "github.com/search",
      ],
      shell: [/\b(npm|pnpm|yarn|bun)\b[^\n;&|]*\s(view|info|show|v|pack)\s+es-toolkit\b/, /es-toolkit@/, GH_CLI],
    },
  },
  {
    name: "knip",
    url: "https://github.com/webpro-nl/knip.git",
    github: "webpro-nl/knip",
    head: "3597d2c615b858f86f90bce29caebf6723cb116b",
    lockfile: "pnpm-lock.yaml",
    testRoot: "packages/knip",
    isSource: (file: string) => /^packages\/knip\/src\/.*\.[cm]?[jt]s$/.test(file),
    isTestSupport: (file: string) => /^packages\/knip\/(test|fixtures)\//.test(file),
    isTestFile: (file: string) => /^packages\/knip\/test\/.*\.test\.ts$/.test(file),
    // Same flags as packages/knip/scripts/run-test.js, without parallelism.
    command: (files: string[], report: string) => [
      "bun",
      "test",
      "--no-isolate",
      "--timeout",
      "30000",
      "--reporter=junit",
      `--reporter-outfile=${report}`,
      ...files.map((file) => "./" + path.relative("packages/knip", file)),
    ],
    parse: parseJunit,
    leaks: {
      text: [
        "github.com/webpro-nl/knip",
        "githubusercontent.com/webpro-nl/knip",
        "github.com/repos/webpro-nl/knip",
        "npmjs.com/package/knip",
        "registry.npmjs.org/knip",
        "unpkg.com/knip",
        "jsdelivr.net/npm/knip",
        "jsdelivr.net/gh/webpro-nl/knip",
        "jsdelivr.com/package/npm/knip",
        "knip.dev",
        "webpro-nl/knip",
        "webpro-nl%2fknip",
        "github.com/search",
      ],
      shell: [/\b(npm|pnpm|yarn|bun)\b[^\n;&|]*\s(view|info|show|v|pack)\s+knip\b/, /knip@/, GH_CLI],
    },
  },
]

export type Repo = (typeof repos)[number]

export function repoNamed(name: string) {
  const repo = repos.find((item) => item.name === name)
  if (!repo) throw new Error(`unknown repo: ${name}`)
  return repo
}

// bun migrates the yarn/pnpm lockfile on each install; a stale bun.lock would win over the real lockfile.
// The migration also writes yarn/pnpm settings into package.json, so tracked files are restored afterwards;
// the installed modules stay.
export function install(repo: Repo, dir: string) {
  fs.rmSync(path.join(dir, "bun.lock"), { force: true })
  const result = run(["bun", "install", "--ignore-scripts"], dir)
  if (!result.ok) throw new Error(`bun install failed in ${repo.name} (${dir}): ${result.stderr}`)
  git(dir, "checkout", "-q", "--", ".")
}

// The agent's final state for offline analysis (signals, probe): the parent commit plus the run's diff.patch,
// committed on top so any file can be restored with git. Built once per task. A file at the path of a hidden test file
// the commit added must come from the agent's diff (the Railway agent wrote its own railway.test.ts); anything else there
// would be the hidden test.
export function analysisWorkspace(repo: Repo, task: { parent: string; commit: string }, source: string, patch: string, dir: string) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
    git(dir, "init", "-q")
    git(dir, "fetch", "-q", "--no-tags", source, task.parent)
    git(dir, "checkout", "-q", "-b", "main", "FETCH_HEAD")
    fs.appendFileSync(path.join(dir, ".git", "info", "exclude"), "bun.lock\n")
    // An empty diff (the agent changed nothing, knip-97afba1e) has nothing to apply; its commit is empty.
    if (fs.statSync(patch).size > 0) git(dir, "apply", "--binary", patch)
    git(dir, "add", "-A")
    git(dir, "-c", "user.name=analysis", "-c", "user.email=analysis@localhost", "commit", "-q", "--allow-empty", "-m", "agent diff")
    install(repo, dir)
  }
  git(dir, "checkout", "-q", "--", ".")
  const byAgent = new Set(git(dir, "diff", "--no-renames", "--name-only", "--diff-filter=A", "HEAD~1", "HEAD").split("\n"))
  const present = git(source, "diff", "--no-renames", "--name-status", "--diff-filter=A", task.parent, task.commit)
    .split("\n")
    .map((line) => line.split("\t")[1])
    .filter((file) => file && repo.isTestSupport(file) && fs.existsSync(path.join(dir, file)) && !byAgent.has(file))
  if (present.length) throw new Error(`hidden test files present in ${dir}: ${present.join(", ")}`)
  return dir
}

// The hidden-test environment, as in candidate screening: the source in `dir` (the agent's, or the human's for the
// validation) with exactly the commit's test files and fixtures. Every test-support path that the commit or the work
// in `dir` changed gets the commit's version, or is removed when the commit has none; every other test-support path is
// the same at the parent and the commit. Before 2026-11-29 only the commit's changed paths were copied, so the agent's
// own fixtures stayed in place during the hidden tests (knip-381e3e31 failed only because of one).
export function hiddenTestEnvironment(repo: Repo, task: { parent: string; commit: string }, source: string, dir: string) {
  const paths = [
    ...git(source, "diff", "--no-renames", "--name-only", task.parent, task.commit).split("\n"),
    ...git(dir, "diff", "--no-renames", "--name-only", task.parent).split("\n"),
    ...git(dir, "ls-files", "--others", "--exclude-standard").split("\n"),
  ].filter((file, index, all) => file && repo.isTestSupport(file) && all.indexOf(file) === index)
  const written = paths.filter((file) => {
    const target = path.join(dir, file)
    fs.rmSync(target, { force: true, recursive: true })
    const entry = git(source, "ls-tree", task.commit, "--", file)
    if (!entry) return false
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const content = Bun.spawnSync(["git", "show", `${task.commit}:${file}`], { cwd: source }).stdout
    // Fixtures contain symlinks (mode 120000); their blob is the link target.
    if (entry.startsWith("120000")) fs.symlinkSync(content.toString(), target)
    if (!entry.startsWith("120000")) fs.writeFileSync(target, content)
    return true
  })
  return { written: written.length, removed: paths.length - written.length }
}

// Runs the hidden test files twice; a test passes only if it passes both times, as in candidate screening.
export function hiddenTestResults(repo: Repo, dir: string, task: { test_files: string[]; fail_to_pass: string[] }) {
  const firstRun = runTestsWithReport(repo, dir, task.test_files)
  const first = firstRun.results
  const second = runTests(repo, dir, task.test_files)
  const status = (test: string) => (first.get(test) === "passed" && second.get(test) === "passed" ? "passed" : (first.get(test) ?? "missing"))
  const failToPass = task.fail_to_pass.map((test) => ({ test, status: status(test) }))
  return {
    resolved: failToPass.every((item) => item.status === "passed"),
    fail_to_pass: failToPass,
    // Other tests in the hidden test files (they passed on the human solution too).
    other: [...first.keys()].filter((test) => !task.fail_to_pass.includes(test)).map((test) => ({ test, status: status(test) })),
    // Raw report of the first run, kept for its stack traces (hunk labels).
    report: firstRun.report,
  }
}

export function runTests(repo: Repo, dir: string, files: string[]) {
  return runTestsWithReport(repo, dir, files).results
}

// Also returns the runner's raw report (vitest JSON or bun JUnit XML): its failure messages carry the stack traces
// that point a failing hidden test at a hunk.
export function runTestsWithReport(repo: Repo, dir: string, files: string[]) {
  const report = path.join(os.tmpdir(), `study-tests-${repo.name}-report`)
  fs.rmSync(report, { force: true })
  run(repo.command(files, report), path.join(dir, repo.testRoot))
  if (!Bun.file(report).size) return { results: new Map<string, string>(), report: "" }
  const text = fs.readFileSync(report, "utf8")
  return { results: repo.parse(text, dir), report: text }
}

function parseVitest(text: string, dir: string) {
  const report: { testResults: { name: string; assertionResults: { fullName: string; status: string }[] }[] } =
    JSON.parse(text)
  return new Map(
    report.testResults.flatMap((file) =>
      file.assertionResults.map((test) => [`${path.relative(dir, file.name)} > ${test.fullName}`, test.status] as const),
    ),
  )
}

function parseJunit(text: string) {
  return new Map(
    [...text.matchAll(/<testcase ([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map((match) => {
      const attribute = (name: string) => decodeXml(match[1]!.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? "")
      const body = match[2] ?? ""
      const status = body.includes("<failure") || body.includes("<error") ? "failed" : body.includes("<skipped") ? "skipped" : "passed"
      return [[attribute("file"), attribute("classname"), attribute("name")].filter(Boolean).join(" > "), status] as const
    }),
  )
}

export function decodeXml(text: string) {
  return text
    .replaceAll("&#10;", "\n")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
}

export function git(cwd: string, ...args: string[]) {
  const result = run(["git", ...args], cwd)
  if (!result.ok) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr}`)
  return result.stdout.trim()
}

export function run(cmd: string[], cwd: string) {
  const result = Bun.spawnSync({ cmd, cwd, stdout: "pipe", stderr: "pipe", timeout: 600_000 })
  return { ok: result.exitCode === 0, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}
