// Finds candidate tasks: commits whose own tests fail on the parent and pass on the commit.
// Usage: bun study/scripts/find-candidates.ts <task-repos dir>
// Writes study/tasks/candidates.json (the first TARGET qualifiers per repo, in seeded random order)
// and study/tasks/screening.json (every commit looked at, with the reason it was kept or rejected).
import fs from "fs"
import os from "os"
import path from "path"
import { shuffle } from "./shuffle"

const SINCE = "2026-07-01"
const SEED = 20261128
const TARGET = 20
// Extra qualifiers kept in screening.json, in order, as replacements for candidates the developer rejects.
const BUFFER = 5
const MAX_SOURCE_LINES = 200
const BOT = /bot|renovate|dependabot|github-actions|semantic-release/i
const RELEASE = /^(chore\(release\)|release|version packages|v?\d+\.\d+\.\d+|bump version)/i
// Commits co-authored by an AI model are excluded: their solution and hidden tests may come from a model
// of the same family as the agent under study (developer decision, 2026-11-28).
const AI_COAUTHOR = /^co-authored-by:.*(claude|codex|copilot|cursor|t3 code|devin|openai|anthropic|gemini|chatgpt|aider)/im
// Excluded by the developer after reading the first candidate list (2026-11-28).
const EXCLUDED: Record<string, string> = {
  "314056a3dce9d03b520c4b412ba21093058c01df": "subject says it only adds a test, but it also fixes source",
  "7204b9b47cfb07e1ada0b0aa6d089660d1b51693": "no usable task text (security advisory merge)",
}
// Return types TypeScript infers, written down by hand from the human solution (developer decision, 2026-11-28).
const RETURN_TYPES: Record<string, string> = {
  "1b0a2c0ee784db165c7f92fe10397a6cb513c1cf:getPackageMapTarget": "{ target: unknown; patternMatch?: string } | undefined",
}

const repos = [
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
  },
]

type Repo = (typeof repos)[number]

const reposDir = path.resolve(process.argv[2] ?? "")
if (!process.argv[2]) throw new Error("usage: bun study/scripts/find-candidates.ts <task-repos dir>")
const tasksDir = path.join(import.meta.dir, "../tasks")

const results = repos.map(screenRepo)
await Bun.write(
  path.join(tasksDir, "candidates.json"),
  JSON.stringify(
    results.flatMap((result) => result.candidates.slice(0, TARGET)),
    null,
    2,
  ) + "\n",
)
await Bun.write(
  path.join(tasksDir, "screening.json"),
  JSON.stringify(
    {
      since: SINCE,
      seed: SEED,
      target: TARGET,
      buffer: BUFFER,
      repos: repos.map((repo) => ({ name: repo.name, url: repo.url, head: repo.head })),
      commits: results.flatMap((result) => result.screened),
    },
    null,
    2,
  ) + "\n",
)

function screenRepo(repo: Repo) {
  const dir = path.join(reposDir, repo.name)
  if (!Bun.file(path.join(dir, ".git", "HEAD")).size) run(["git", "clone", "-q", repo.url, dir], reposDir)
  const commits = shuffle(
    git(dir, "log", "--first-parent", "--no-merges", `--since=${SINCE}`, "--format=%H", repo.head).split("\n"),
    SEED,
  )
  const screened: Record<string, unknown>[] = []
  const candidates: Record<string, unknown>[] = []
  for (const hash of commits) {
    if (candidates.length >= TARGET + BUFFER) break
    const result = screenCommit(repo, dir, hash)
    screened.push({
      repo: repo.name,
      commit: hash,
      subject: result.subject,
      status: result.status,
      reason: result.reason,
      fail_to_pass: result.candidate?.fail_to_pass.length,
    })
    console.log(`${repo.name} ${hash.slice(0, 8)} ${result.status} ${result.reason ?? ""} ${result.subject.slice(0, 60)}`)
    if (result.candidate) candidates.push({ ...result.candidate, order: candidates.length + 1 })
  }
  return { screened, candidates }
}

function screenCommit(repo: Repo, dir: string, hash: string) {
  const [parents, date, author, email] = git(dir, "log", "-1", "--format=%P%x09%ad%x09%an%x09%ae", "--date=short", hash).split("\t")
  const parent = parents.split(" ")[0]
  const message = git(dir, "log", "-1", "--format=%B", hash)
  const subject = message.split("\n")[0]
  const reject = (reason: string) => ({ subject, status: "rejected", reason, candidate: undefined })
  if (BOT.test(author) || BOT.test(email)) return reject("bot author")
  if (RELEASE.test(subject)) return reject("release commit")
  if (EXCLUDED[hash]) return reject(`excluded by developer: ${EXCLUDED[hash]}`)
  if (AI_COAUTHOR.test(message)) return reject("AI co-author")
  const changes = git(dir, "diff", "--no-renames", "--name-status", parent, hash)
    .split("\n")
    .map((line) => line.split("\t"))
    .map(([status, file]) => ({ status, file }))
  const numstat = git(dir, "diff", "--no-renames", "--numstat", parent, hash)
    .split("\n")
    .map((line) => line.split("\t"))
  const sourceFiles = changes.filter((change) => repo.isSource(change.file)).map((change) => change.file)
  const testSupport = changes.filter((change) => repo.isTestSupport(change.file))
  const testFiles = testSupport.filter((change) => change.status !== "D" && repo.isTestFile(change.file)).map((change) => change.file)
  const sourceLines = numstat
    .filter((line) => repo.isSource(line[2]) && line[0] !== "-")
    .reduce((sum, line) => sum + Number(line[0]) + Number(line[1]), 0)
  if (sourceFiles.length === 0) return reject("no source change")
  if (testFiles.length === 0) return reject("no test change")
  if (sourceLines >= MAX_SOURCE_LINES) return reject(`source change too big (${sourceLines} lines)`)
  if (changes.some((change) => change.file === repo.lockfile)) return reject("changes lockfile")

  // Parent with the commit's test files copied onto it.
  checkout(repo, dir, parent)
  const copied = testSupport.filter((change) => change.status !== "D").map((change) => change.file)
  const removed = testSupport.filter((change) => change.status === "D").map((change) => change.file)
  if (copied.length) git(dir, "checkout", hash, "--", ...copied)
  if (removed.length) git(dir, "rm", "-q", "--", ...removed)
  const before = runTests(repo, dir, testFiles)
  checkout(repo, dir, hash)
  const after = runTests(repo, dir, testFiles)
  // Second run on the commit: a test only counts if it passes both times (guards against flaky tests).
  const again = runTests(repo, dir, testFiles)

  const passedAfter = [...after].filter(([id, status]) => status === "passed" && again.get(id) === "passed").map(([id]) => id)
  const failToPass = passedAfter.filter((id) => before.get(id) !== "passed")
  const failOnCommit = [...after].filter(([id, status]) => status === "failed" || again.get(id) === "failed").map(([id]) => id)
  if (after.size === 0) return reject("tests produced no report on the commit")
  if (failToPass.length === 0) return reject("no fail-to-pass test")
  const testText = copied.map((file) => git(dir, "show", `${hash}:${file}`)).join("\n")
  const links = linkedIssues(repo, message)
  // Only functions the hidden tests mention: those are the ones the task text has to name.
  const signatures = changedSignatures(dir, parent, hash, changes.filter((change) => repo.isSource(change.file)))
    .filter((signature) => new RegExp(`\\b${signature.name}\\b`).test(testText))
    .map((signature) => {
      const returnType = RETURN_TYPES[`${hash}:${signature.name}`]
      if (!returnType) return { ...signature, return_type_by_hand: false }
      return { ...signature, signatures: signature.signatures.map((text) => `${text}: ${returnType}`), return_type_by_hand: true }
    })
  // Task text rule (developer decision, 2026-11-28): subject + linked issue text + signatures where needed.
  // Never the commit body: it often explains the fix. No PR or issue numbers either, such as "(#2026)" or
  // "(close #1877)": they lead straight to the solution on GitHub.
  const text = [
    subject.replace(/\s*\((?:(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s+)?#\d+\)\s*$/i, ""),
    ...links.issues.map((issue) => `Issue: ${issue.title}\n\n${issue.body}`.trim()),
    ...(signatures.length
      ? [`Use these exact function signatures:\n${signatures.flatMap((signature) => signature.signatures).join("\n")}`]
      : []),
  ].join("\n\n")
  return {
    subject,
    status: "qualified",
    reason: undefined,
    candidate: {
      repo: repo.name,
      commit: hash,
      parent,
      date,
      task_text: {
        text,
        subject,
        pr: links.pr,
        issues: links.issues.map((issue) => ({ number: issue.number, title: issue.title })),
      },
      // Kept for the record only; never shown to the agent.
      commit_body: message.split("\n").slice(1).join("\n").trim(),
      fail_to_pass: failToPass,
      fail_on_commit: failOnCommit,
      // Test ids missing on the parent: the test file did not load there (for example it imports a new function).
      missing_on_parent: failToPass.filter((id) => !before.has(id)).length,
      test_files: testFiles,
      test_support_files: testSupport.map((change) => change.file),
      changed_source_files: sourceFiles,
      changed_source_lines: sourceLines,
      signatures,
    },
  }
}

function checkout(repo: Repo, dir: string, hash: string) {
  git(dir, "checkout", "-q", "-f", "--detach", hash)
  const lock = git(dir, "rev-parse", `HEAD:${repo.lockfile}`)
  const marker = path.join(dir, "node_modules", ".find-candidates-lock")
  if (Bun.file(marker).size && fs.readFileSync(marker, "utf8") === lock) return
  // bun migrates the yarn/pnpm lockfile on each install; a stale bun.lock would win over the real lockfile.
  fs.rmSync(path.join(dir, "bun.lock"), { force: true })
  const install = run(["bun", "install", "--ignore-scripts"], dir)
  if (!install.ok) throw new Error(`bun install failed in ${repo.name} at ${hash}: ${install.stderr}`)
  // The lockfile migration writes yarn/pnpm settings into package.json; the installed modules stay.
  git(dir, "checkout", "-q", "--", ".")
  fs.writeFileSync(marker, lock)
}

function runTests(repo: Repo, dir: string, files: string[]) {
  const report = path.join(os.tmpdir(), `find-candidates-${repo.name}-report`)
  fs.rmSync(report, { force: true })
  run(repo.command(files, report), path.join(dir, repo.testRoot))
  if (!Bun.file(report).size) return new Map<string, string>()
  return repo.parse(fs.readFileSync(report, "utf8"), dir)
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
      const attribute = (name: string) => decodeXml(match[1].match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? "")
      const body = match[2] ?? ""
      const status = body.includes("<failure") || body.includes("<error") ? "failed" : body.includes("<skipped") ? "skipped" : "passed"
      return [[attribute("file"), attribute("classname"), attribute("name")].filter(Boolean).join(" > "), status] as const
    }),
  )
}

function decodeXml(text: string) {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
}

function linkedIssues(repo: Repo, message: string) {
  const subjectPr = message.split("\n")[0].match(/\(#(\d+)\)\s*$/)?.[1]
  const pr = subjectPr ? Number(subjectPr) : null
  const fromPr = pr
    ? JSON.parse(run(["gh", "pr", "view", String(pr), "-R", repo.github, "--json", "closingIssuesReferences"], reposDir).stdout || "{}")
        .closingIssuesReferences?.map((issue: { number: number }) => issue.number) ?? []
    : []
  const fromMessage = [...message.matchAll(/\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)\s+#(\d+)/gi)].map((match) => Number(match[1]))
  return {
    pr,
    issues: [...new Set([...fromPr, ...fromMessage])]
      .filter((number) => number !== pr)
      .map((number) => {
        const issue: { title?: string; body?: string | null; pull_request?: unknown } = JSON.parse(
          run(["gh", "api", `repos/${repo.github}/issues/${number}`], reposDir).stdout || "{}",
        )
        // The issues API also returns pull requests; a PR description often contains the solution.
        return { number, title: issue.pull_request ? "" : (issue.title ?? ""), body: (issue.body ?? "").trim() }
      })
      .filter((issue) => issue.title),
  }
}

// Exported functions whose signature (name, parameters, return type; all overloads) is new or changed.
function changedSignatures(dir: string, parent: string, hash: string, changes: { status: string; file: string }[]) {
  return changes
    .filter((change) => change.status !== "D")
    .flatMap((change) => {
      const after = exportedSignatures(git(dir, "show", `${hash}:${change.file}`))
      const before = change.status === "A" ? new Map<string, string[]>() : exportedSignatures(git(dir, "show", `${parent}:${change.file}`))
      return [...after]
        .filter(([name, signatures]) => before.get(name)?.join("\n") !== signatures.join("\n"))
        .map(([name, signatures]) => ({ file: change.file, name, signatures, before: before.get(name) ?? null }))
    })
}

// Covers `export function name(...)` and `export const name = (...) =>`.
function exportedSignatures(source: string) {
  return [...source.matchAll(/^export (?:default )?(?:async )?function\*? ?(\w+)|^export const (\w+)\s*=\s*(?:async\s*)?(?=[(<])/gm)].reduce(
    (map, match) => {
      const name = match[1] ?? match[2]
      const signature = (match[0] + readSignature(source, match.index + match[0].length, !match[1])).replace(/\s+/g, " ").trim()
      return map.set(name, [...(map.get(name) ?? []), signature])
    },
    new Map<string, string[]>(),
  )
}

// Reads generics, parameters and return type up to the function body, the ";" of an overload,
// or the "=>" of an arrow function. A "{" right after ":", "|", "&", "," or "<" starts an object type, not the body.
function readSignature(source: string, start: number, arrow: boolean) {
  let depth = 0
  for (let index = start; index < source.length; index++) {
    const char = source[index]
    const previous = source.slice(start, index).trimEnd().at(-1) ?? ""
    if (depth === 0 && char === ";") return source.slice(start, index)
    if (depth === 0 && arrow && char === "=" && source[index + 1] === ">") return source.slice(start, index)
    if (depth === 0 && char === "{" && !":|&,<".includes(previous)) return source.slice(start, index)
    if ("([<{".includes(char)) depth++
    // The ">" of "=>" in a function type closes nothing.
    if (")]}".includes(char) || (char === ">" && source[index - 1] !== "=")) depth--
  }
  return source.slice(start)
}

function git(cwd: string, ...args: string[]) {
  const result = run(["git", ...args], cwd)
  if (!result.ok) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr}`)
  return result.stdout.trim()
}

function run(cmd: string[], cwd: string) {
  const result = Bun.spawnSync({ cmd, cwd, stdout: "pipe", stderr: "pipe", timeout: 600_000 })
  return { ok: result.exitCode === 0, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}
