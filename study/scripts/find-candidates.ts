// Finds candidate tasks: commits whose own tests fail on the parent and pass on the commit.
// Usage: bun study/scripts/find-candidates.ts <task-repos dir> [--repo <name>] [--large]
// Writes study/tasks/candidates.json (the first TARGET[repo] qualifiers per repo, in seeded random order)
// and study/tasks/screening.json (every commit looked at, with the reason it was kept or rejected).
// With --repo, only that repo is screened again; the other repos' entries are kept as they are in both files.
import fs from "fs"
import path from "path"
import { parseArgs } from "util"
import { isSourceHunk, parseHunks } from "./diff-hunks"
import { git, install, repos, run, runTests, type Repo } from "./repos"
import { shuffle } from "./shuffle"

const SINCE = "2026-07-01"
const SEED = 20261128
// knip only from 2026-11-29 (developer decision after the pilot and the disagreement probe): 40 knip candidates,
// screened in the same seeded order, so the first 20 are the earlier ones. es-toolkit keeps its 20 (pilot evidence).
const TARGET: Record<string, number> = { "es-toolkit": 20, knip: 40 }
// Extra qualifiers kept in screening.json, in order, as replacements for candidates the developer rejects.
const BUFFER = 5
// Round 2 (developer decision 2026-11-29, EVALUATION_PLAN.md Changes): about 60 more knip candidates whose human
// solution changes at least 2 source hunks (same source-hunk rule as the metric). Same seeded order from the start,
// same rules; round-1 candidates are skipped, round-1 spares can qualify. Recorded in screening.json under round_2.
const ROUND_2: Record<string, number> = { knip: 60 }
const MIN_SOURCE_HUNKS = 2
const MAX_SOURCE_LINES = 200
// Large-diff stress test (pre-registered 2026-11-30, EVALUATION_PLAN.md Changes), run with --large: knip commits not in
// any existing pool, in a new order (seed 20261204), with at least 10 source hunks and fewer than 600 changed source
// lines; every other rule unchanged. The first 10 qualifiers are the tasks; 3 more are kept as spares, in order, in
// case the developer rejects one by the subject rule. Appended to candidates.json (round 3) and screening.json (round_3).
const LARGE = { repo: "knip", seed: 20261204, target: 10, spares: 3, minSourceHunks: 10, maxSourceLines: 600 }
const BOT = /bot|renovate|dependabot|github-actions|semantic-release/i
const RELEASE = /^(chore\(release\)|release|version packages|v?\d+\.\d+\.\d+|bump version)/i
// Commits co-authored by an AI model are excluded: their solution and hidden tests may come from a model
// of the same family as the agent under study (developer decision, 2026-11-28).
const AI_COAUTHOR = /^co-authored-by:.*(claude|codex|copilot|cursor|t3 code|devin|openai|anthropic|gemini|chatgpt|aider)/im
// Excluded by the developer after reading the first candidate list (2026-11-28).
const EXCLUDED: Record<string, string> = {
  "314056a3dce9d03b520c4b412ba21093058c01df": "subject says it only adds a test, but it also fixes source",
  "7204b9b47cfb07e1ada0b0aa6d089660d1b51693": "no usable task text (security advisory merge)",
  // 2026-11-29: the only hidden-test change is an import path, so the tests pass only if the agent guesses the file.
  "63b075fe8e5ae65eb5f54a903b35e394de3bbb6b": "hidden tests only check the new module path (getScriptCommands moved to src/binaries/plugins.ts), which the task text does not name",
}
// Return types TypeScript infers, written down by hand from the human solution (developer decision, 2026-11-28).
const RETURN_TYPES: Record<string, string> = {
  "1b0a2c0ee784db165c7f92fe10397a6cb513c1cf:getPackageMapTarget": "{ target: unknown; patternMatch?: string } | undefined",
  // 2026-11-29, round 2.
  "0a2f0aab6184fe6de71188924831070e580d5895:convertGitignoreToPicomatchIgnorePatterns": "{ negated: boolean; pattern: string }",
  "0a2f0aab6184fe6de71188924831070e580d5895:parseAndConvertGitignorePatterns": "{ negated: boolean; pattern: string }[]",
}

const args = parseArgs({ options: { repo: { type: "string" }, large: { type: "boolean", default: false } }, allowPositionals: true })
const reposDir = path.resolve(args.positionals[0] ?? "")
if (!args.positionals[0]) throw new Error("usage: bun study/scripts/find-candidates.ts <task-repos dir> [--repo <name>]")
if (args.values.repo && !repos.some((repo) => repo.name === args.values.repo)) throw new Error(`unknown repo: ${args.values.repo}`)
const tasksDir = path.join(import.meta.dir, "../tasks")

if (!args.values.large) {
  const previous = args.values.repo
    ? ((await Bun.file(path.join(tasksDir, "screening.json")).json()) as {
        commits: { repo: string }[]
        round_2?: { commits: { repo: string }[] }
      })
    : undefined
  const other = (item: { repo: string }) => item.repo !== args.values.repo
  const kept = {
    candidates: previous ? ((await Bun.file(path.join(tasksDir, "candidates.json")).json()) as { repo: string }[]).filter(other) : [],
    screened: previous?.commits.filter(other) ?? [],
    screened2: previous?.round_2?.commits.filter(other) ?? [],
  }
  const results = repos.filter((repo) => !args.values.repo || repo.name === args.values.repo).map(screenRepo)
  // Same order as a full run: repos in the order of repos.ts.
  const byRepo = <T extends { repo?: unknown }>(items: T[]) => repos.flatMap((repo) => items.filter((item) => item.repo === repo.name))
  await Bun.write(
    path.join(tasksDir, "candidates.json"),
    JSON.stringify(
      byRepo([
        ...kept.candidates,
        ...results.flatMap((result) => [
          ...result.candidates.slice(0, TARGET[result.repo]),
          ...result.candidates2.slice(0, ROUND_2[result.repo] ?? 0),
        ]),
      ]),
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
        commits: byRepo([...kept.screened, ...results.flatMap((result) => result.screened)]),
        round_2: {
          target: ROUND_2,
          buffer: BUFFER,
          min_source_hunks: MIN_SOURCE_HUNKS,
          commits: byRepo([...kept.screened2, ...results.flatMap((result) => result.screened2)]),
        },
      },
      null,
      2,
    ) + "\n",
  )
}

if (args.values.large) await screenLarge()

async function screenLarge() {
  const repo = repos.find((item) => item.name === LARGE.repo)!
  const dir = path.join(reposDir, repo.name)
  const candidates: { repo: string; commit: string }[] = await Bun.file(path.join(tasksDir, "candidates.json")).json()
  const split: Record<string, unknown> = await Bun.file(path.join(tasksDir, "holdout.json")).json()
  const listed = Object.values(split).flatMap((value) => (Array.isArray(value) ? (value as { commit: string }[]).map((item) => item.commit) : []))
  // Spares: commits that qualified in rounds 1 and 2 but were never used (screening.json).
  const earlier: { commits: { commit: string; status: string }[]; round_2?: { commits: { commit: string; status: string }[] } } = await Bun.file(
    path.join(tasksDir, "screening.json"),
  ).json()
  const spares = [...earlier.commits, ...(earlier.round_2?.commits ?? [])].filter((item) => item.status === "qualified").map((item) => item.commit)
  const pooled = new Set([...candidates.map((item) => item.commit), ...listed, ...spares])
  const commits = shuffle(git(dir, "log", "--first-parent", "--no-merges", `--since=${SINCE}`, "--format=%H", repo.head).split("\n"), LARGE.seed)
  const screened: Record<string, unknown>[] = []
  const qualified: Record<string, unknown>[] = []
  for (const hash of commits) {
    if (qualified.length >= LARGE.target + LARGE.spares) break
    if (pooled.has(hash)) {
      screened.push({ repo: repo.name, commit: hash, status: "rejected", reason: "already in a pool" })
      continue
    }
    const result = screenCommit(repo, dir, hash, LARGE.minSourceHunks, LARGE.maxSourceLines)
    screened.push({
      repo: repo.name,
      commit: hash,
      subject: result.subject,
      status: result.status,
      reason: result.reason,
      source_hunks: result.sourceHunks,
      changed_source_lines: result.candidate?.changed_source_lines,
      fail_to_pass: result.candidate?.fail_to_pass.length,
    })
    if (result.candidate) qualified.push({ ...result.candidate, round: 3, source_hunks: result.sourceHunks, order: qualified.length + 1 })
    console.log(`large ${hash.slice(0, 8)} ${result.status} ${result.reason ?? ""} ${result.subject.slice(0, 60)}`)
  }
  await Bun.write(path.join(tasksDir, "candidates.json"), JSON.stringify([...candidates, ...qualified], null, 2) + "\n")
  const screening = await Bun.file(path.join(tasksDir, "screening.json")).json()
  await Bun.write(
    path.join(tasksDir, "screening.json"),
    JSON.stringify({ ...screening, round_3: { ...LARGE, since: SINCE, head: repo.head, commits: screened } }, null, 2) + "\n",
  )
}

function screenRepo(repo: Repo) {
  const dir = path.join(reposDir, repo.name)
  if (!Bun.file(path.join(dir, ".git", "HEAD")).size) run(["git", "clone", "-q", repo.url, dir], reposDir)
  const commits = shuffle(
    git(dir, "log", "--first-parent", "--no-merges", `--since=${SINCE}`, "--format=%H", repo.head).split("\n"),
    SEED,
  )
  const screened: Record<string, unknown>[] = []
  const candidates: Record<string, unknown>[] = []
  const screened2: Record<string, unknown>[] = []
  const candidates2: Record<string, unknown>[] = []
  const target2 = ROUND_2[repo.name] ?? 0
  for (const hash of commits) {
    const full = candidates.length >= TARGET[repo.name]! + BUFFER
    const full2 = !target2 || candidates2.length >= target2 + BUFFER
    if (full && full2) break
    // Once round 1 is full, a commit with too few source hunks is rejected before its tests run.
    const result = screenCommit(repo, dir, hash, full ? MIN_SOURCE_HUNKS : 0)
    const roundOne = !full && Boolean(result.candidate) && candidates.length < TARGET[repo.name]!
    if (!full) {
      screened.push({
        repo: repo.name,
        commit: hash,
        subject: result.subject,
        status: result.status,
        reason: result.reason,
        fail_to_pass: result.candidate?.fail_to_pass.length,
      })
      if (result.candidate) candidates.push({ ...result.candidate, order: candidates.length + 1 })
      console.log(`${repo.name} ${hash.slice(0, 8)} ${result.status} ${result.reason ?? ""} ${result.subject.slice(0, 60)}`)
    }
    if (full2) continue
    // Round-2 verdict, with the rules in the same order as screenCommit applies them.
    const second = roundOne
      ? { status: "rejected", reason: "round-1 candidate" }
      : result.sourceHunks !== undefined && result.sourceHunks < MIN_SOURCE_HUNKS
        ? { status: "rejected", reason: `fewer than ${MIN_SOURCE_HUNKS} source hunks (${result.sourceHunks})` }
        : { status: result.status, reason: result.reason }
    screened2.push({
      repo: repo.name,
      commit: hash,
      subject: result.subject,
      ...second,
      source_hunks: result.sourceHunks,
      fail_to_pass: second.status === "qualified" ? result.candidate?.fail_to_pass.length : undefined,
    })
    if (second.status === "qualified" && result.candidate)
      candidates2.push({ ...result.candidate, round: 2, source_hunks: result.sourceHunks, order: candidates2.length + 1 })
    console.log(`${repo.name} ${hash.slice(0, 8)} round 2: ${second.status} ${second.reason ?? ""} ${result.subject.slice(0, 60)}`)
  }
  return { repo: repo.name, screened, candidates, screened2, candidates2 }
}

function screenCommit(repo: Repo, dir: string, hash: string, minSourceHunks: number, maxSourceLines = MAX_SOURCE_LINES) {
  const [parents, date, author, email] = git(dir, "log", "-1", "--format=%P%x09%ad%x09%an%x09%ae", "--date=short", hash).split("\t")
  const parent = parents!.split(" ")[0]!
  const message = git(dir, "log", "-1", "--format=%B", hash)
  const subject = message.split("\n")[0]!
  const reject = (reason: string, sourceHunks?: number) => ({ subject, status: "rejected", reason, sourceHunks, candidate: undefined })
  if (BOT.test(author!) || BOT.test(email!)) return reject("bot author")
  if (RELEASE.test(subject)) return reject("release commit")
  if (EXCLUDED[hash]) return reject(`excluded by developer: ${EXCLUDED[hash]}`)
  if (AI_COAUTHOR.test(message)) return reject("AI co-author")
  const changes = git(dir, "diff", "--no-renames", "--name-status", parent, hash)
    .split("\n")
    .map((line) => line.split("\t"))
    .map(([status, file]) => ({ status: status!, file: file! }))
  const numstat = git(dir, "diff", "--no-renames", "--numstat", parent, hash)
    .split("\n")
    .map((line) => line.split("\t"))
  const sourceFiles = changes.filter((change) => repo.isSource(change.file)).map((change) => change.file)
  const testSupport = changes.filter((change) => repo.isTestSupport(change.file))
  const testFiles = testSupport.filter((change) => change.status !== "D" && repo.isTestFile(change.file)).map((change) => change.file)
  const sourceLines = numstat
    .filter((line) => repo.isSource(line[2]!) && line[0] !== "-")
    .reduce((sum, line) => sum + Number(line[0]) + Number(line[1]), 0)
  if (sourceFiles.length === 0) return reject("no source change")
  if (testFiles.length === 0) return reject("no test change")
  if (sourceLines >= maxSourceLines) return reject(`source change too big (${sourceLines} lines)`)
  if (changes.some((change) => change.file === repo.lockfile)) return reject("changes lockfile")
  // Counted like the agent's diff.patch (run-task.ts) and the metric (diff-hunks.ts).
  const sourceHunks = parseHunks(git(dir, "diff", "--binary", parent, hash)).filter((hunk) => isSourceHunk(repo, hunk)).length
  if (sourceHunks < minSourceHunks) return reject(`fewer than ${minSourceHunks} source hunks (${sourceHunks})`, sourceHunks)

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
  if (after.size === 0) return reject("tests produced no report on the commit", sourceHunks)
  if (failToPass.length === 0) return reject("no fail-to-pass test", sourceHunks)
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
    sourceHunks,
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
  install(repo, dir)
  fs.writeFileSync(marker, lock)
}

function linkedIssues(repo: Repo, message: string) {
  const subjectPr = message.split("\n")[0]!.match(/\(#(\d+)\)\s*$/)?.[1]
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
      const name = match[1] ?? match[2]!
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
    const char = source[index]!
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
