// Reruns the hidden tests of saved runs in the corrected hidden-test environment (repos.ts hiddenTestEnvironment:
// the commit's exact test files and fixtures). The runs' own hidden-tests.json kept the agent's fixtures in place
// (fixed 2026-11-29); study/runs is raw data and stays untouched, analysis reads these results instead.
// Usage: bun study/scripts/recheck-hidden-tests.ts [--concurrency 3] [--out <dir>] [--work <dir>] [<run dir> ...]
//        (default: every knip run in study/runs)
// Per task, in one fresh workspace at the parent commit:
//   1. validation: the human solution's changes outside test files and fixtures + the hidden-test environment;
//      every fail-to-pass test must pass (as in screening), otherwise the environment is wrong for that task.
//   2. agent: the run's diff.patch + the same environment.
// Writes <out>/<task>.json and <out>/<task>.report.xml (the agent run's report, for stack traces).
import fs from "fs"
import path from "path"
import { parseArgs } from "util"
import { collectSecrets, findSecrets, maskSecrets } from "./mask-secrets"
import { git, hiddenTestEnvironment, hiddenTestResults, install, repoNamed } from "./repos"

const studyDir = path.join(import.meta.dir, "..")
const outside = path.join(studyDir, "../..")
const args = parseArgs({
  options: {
    concurrency: { type: "string", default: "3" },
    out: { type: "string", default: path.join(studyDir, "results", "hidden-tests") },
    work: { type: "string", default: path.join(outside, "run-data", "recheck") },
    "task-repos": { type: "string", default: path.join(outside, "task-repos") },
  },
  allowPositionals: true,
})
const runsDir = path.join(studyDir, "runs")
const runs = args.positionals.length
  ? args.positionals.map((dir) => path.resolve(dir))
  : fs
      .readdirSync(runsDir)
      .filter((name) => name.startsWith("knip-") && fs.existsSync(path.join(runsDir, name, "meta.json")))
      .map((name) => path.join(runsDir, name))
const candidates: { commit: string; parent: string; test_files: string[]; fail_to_pass: string[] }[] = await Bun.file(
  path.join(studyDir, "tasks", "candidates.json"),
).json()
const secrets = collectSecrets()
fs.mkdirSync(args.values.out, { recursive: true })

const queue = [...runs]
const rows: { task: string; validation_ok: boolean; before: boolean; after: boolean }[] = []
await Promise.all(
  Array.from({ length: Number(args.values.concurrency) }, async () => {
    while (queue.length) rows.push(await recheck(queue.shift()!))
  }),
)
rows.sort((a, b) => a.task.localeCompare(b.task))
const flipped = rows.filter((row) => row.before !== row.after)
console.log(
  `${rows.length} runs; validation failed in ${rows.filter((row) => !row.validation_ok).length}; ` +
    `resolved before ${rows.filter((row) => row.before).length}, after ${rows.filter((row) => row.after).length}; ` +
    `flipped ${flipped.length}: ${flipped.map((row) => `${row.task} ${row.before ? "resolved → not" : "not → resolved"}`).join(", ") || "none"}`,
)

async function recheck(runDir: string) {
  const meta: { task: string; repo: string; commit: string; resolved: boolean } = await Bun.file(path.join(runDir, "meta.json")).json()
  const repo = repoNamed(meta.repo)
  const task = candidates.find((item) => item.commit === meta.commit)!
  const source = path.resolve(args.values["task-repos"], repo.name)
  const dir = path.join(args.values.work, meta.task)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  git(dir, "init", "-q")
  git(dir, "fetch", "-q", "--no-tags", source, task.parent)
  git(dir, "checkout", "-q", "-b", "main", "FETCH_HEAD")
  fs.appendFileSync(path.join(dir, ".git", "info", "exclude"), "bun.lock\n")
  install(repo, dir)

  // 1. Human solution: every change of the commit outside test files and fixtures.
  const humanFiles = git(source, "diff", "--no-renames", "--name-only", task.parent, task.commit)
    .split("\n")
    .filter((file) => file && !repo.isTestSupport(file))
  const humanPatch = path.join(dir, ".git", "human.patch")
  fs.writeFileSync(humanPatch, Bun.spawnSync(["git", "diff", "--binary", task.parent, task.commit, "--", ...humanFiles], { cwd: source }).stdout)
  git(dir, "apply", "--binary", humanPatch)
  const humanEnvironment = hiddenTestEnvironment(repo, task, source, dir)
  const validation = hiddenTestResults(repo, dir, task)
  restoreParent(dir)

  // 2. The agent's saved diff. It is empty when the agent changed nothing (knip-97afba1e answered the task in text).
  if (fs.statSync(path.join(runDir, "diff.patch")).size) git(dir, "apply", "--binary", path.join(runDir, "diff.patch"))
  const agentEnvironment = hiddenTestEnvironment(repo, task, source, dir)
  const agent = hiddenTestResults(repo, dir, task)
  fs.rmSync(dir, { recursive: true, force: true })

  const result = {
    task: meta.task,
    validation: {
      ok: validation.resolved,
      environment: humanEnvironment,
      fail_to_pass: validation.fail_to_pass,
      other_not_passed: validation.other.filter((item) => item.status !== "passed"),
    },
    resolved: agent.resolved,
    resolved_in_run: meta.resolved,
    flipped: agent.resolved !== meta.resolved,
    environment: agentEnvironment,
    fail_to_pass: agent.fail_to_pass,
    other: agent.other,
  }
  write(`${meta.task}.json`, JSON.stringify(result, null, 2) + "\n")
  write(`${meta.task}.report.xml`, agent.report)
  console.log(
    `${meta.task}: validation ${validation.resolved ? "ok" : "FAILED"}, agent ${agent.resolved ? "resolved" : "not resolved"}` +
      ` (in run: ${meta.resolved ? "resolved" : "not resolved"})${result.flipped ? " FLIPPED" : ""}`,
  )
  return { task: meta.task, validation_ok: validation.resolved, before: meta.resolved, after: agent.resolved }
}

// Back to the parent: tracked files restored, files added since removed (installed node_modules are ignored and stay).
function restoreParent(dir: string) {
  git(dir, "checkout", "-q", "--", ".")
  removeUntracked(dir, "")
  if (git(dir, "status", "--porcelain")) throw new Error(`${dir} is not back at the parent`)
}

// Removing a fixture's own .gitignore reveals the files it ignored (knip-462ae45d: nuxt-layers/.nuxt/*.d.ts are
// committed but ignored there), so removal repeats until nothing new shows up.
function removeUntracked(dir: string, previous: string) {
  const files = git(dir, "ls-files", "--others", "--exclude-standard")
  if (!files || files === previous) return
  for (const file of files.split("\n")) fs.rmSync(path.join(dir, file), { force: true, recursive: true })
  removeUntracked(dir, files)
}

function write(name: string, text: string) {
  const masked = maskSecrets(text, secrets)
  if (findSecrets(masked, secrets).length) throw new Error(`secrets left after masking in ${name}`)
  fs.writeFileSync(path.join(args.values.out, name), masked)
}
