// Coverage signals for a live project, mirroring study/scripts/coverage-signals.ts main() with its exported functions.
// Only the workspace differs: the study measures in its analysis workspace (parent commit + diff.patch, committed as
// HEAD); here it is a scratch clone of the user's project with the same two commits, and node_modules linked from
// the project, so nothing is installed and the user's working tree is never touched. Line coverage from bun test.
import fs from "fs"
import os from "os"
import path from "path"
import { hunkSignals, mergeCoverage, parseLcov, testsTheAgentRan, type Coverage, type ShellCall } from "../../../../study/scripts/coverage-signals.ts"
import type { Hunk } from "../../../../study/scripts/diff-hunks.ts"
import type { TestRule } from "./build.ts"

export async function coverageSignals(input: {
  root: string
  base: string
  patch: string
  hunks: Hunk[]
  shellCalls: ShellCall[]
  rule: TestRule
  shards: number
}) {
  const started = Date.now()
  const workspace = scratchWorkspace(input.root, input.base, input.patch)
  try {
    const testRoot = path.join(workspace, input.rule.testRoot)
    // Test files: the agent's (HEAD, with its diff) and the base's.
    const changes = git(workspace, "diff", "--no-renames", "--name-status", "HEAD~1", "HEAD")
      .split("\n")
      .map((line) => line.split("\t"))
      .map(([status, file]) => ({ status, file }))
      .filter((change) => input.rule.isTestSupport(change.file))
    const agentTestFiles = changes.filter((change) => change.status !== "D" && input.rule.isTestFile(change.file)).map((change) => change.file)
    const headTestFiles = git(workspace, "ls-files").split("\n").filter((file) => input.rule.isTestFile(file))
    const parentTestFiles = git(workspace, "ls-tree", "-r", "--name-only", "HEAD~1").split("\n").filter((file) => input.rule.isTestFile(file))
    // The agent ran its tests in the user's project, so its commands resolve against that directory.
    const ran = testsTheAgentRan(input.shellCalls, headTestFiles, input.root)
    const ranFiles = [...new Set(ran.flatMap((item) => item.files))]

    const coverageDir = path.join(workspace, ".triage-coverage")
    const measure = async (label: string, files: string[]) => {
      if (!files.length) return { coverage: new Map() as Coverage, exits: [] as (number | null)[] }
      const count = Math.min(input.shards, files.length)
      const shards = Array.from({ length: count }, (_, index) => files.filter((_, position) => position % count === index))
      const results = await Promise.all(
        shards.map(async (shard, index) => {
          const dir = path.join(coverageDir, `${label}-${index}`)
          // The same command as coverage-signals.ts main().
          const child = Bun.spawn(
            ["bun", "test", "--no-isolate", "--timeout", "30000", "--coverage", "--coverage-reporter=lcov", `--coverage-dir=${dir}`, ...shard.map((file) => "./" + path.relative(input.rule.testRoot, file))],
            { cwd: testRoot, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 30 * 60_000 },
          )
          const exit = await child.exited
          const lcov = path.join(dir, "lcov.info")
          if (!fs.existsSync(lcov)) throw new Error(`${label} shard ${index}: no coverage written (exit ${exit})`)
          return { coverage: parseLcov(fs.readFileSync(lcov, "utf8"), testRoot, workspace), exit }
        }),
      )
      return { coverage: mergeCoverage(results.map((item) => item.coverage)), exits: results.map((item) => item.exit) }
    }

    const agentRan = await measure("agent-ran", ranFiles)
    const agentTests = await measure("agent-tests", agentTestFiles)
    // Existing tests: base versions of every test file and fixture the agent touched; its added ones removed.
    const touched = changes.filter((change) => change.status !== "A").map((change) => change.file)
    const added = changes.filter((change) => change.status === "A").map((change) => change.file)
    if (touched.length) git(workspace, "checkout", "-q", "HEAD~1", "--", ...touched)
    for (const file of added) fs.rmSync(path.join(workspace, file))
    const existing = await measure("existing", parentTestFiles)

    const signals = hunkSignals(input.hunks, { existing: existing.coverage, agentTests: agentTests.coverage, agentRan: agentRan.coverage }, (file) =>
      fs.readFileSync(path.join(workspace, file), "utf8"),
    )
    return {
      duration_s: Math.round((Date.now() - started) / 1000),
      tests_the_agent_ran: ran,
      agent_test_files: agentTestFiles,
      existing_test_files: parentTestFiles.length,
      shard_exit_codes: { agent_ran: agentRan.exits, agent_tests: agentTests.exits, existing: existing.exits },
      hunks: signals,
    }
  } finally {
    fs.rmSync(path.dirname(workspace), { recursive: true, force: true })
  }
}

// A clone of the project at `base` with the agent's diff committed on top (HEAD~1 = base, HEAD = the agent's work),
// as repos.ts analysisWorkspace builds it. `--shared` borrows the project's objects instead of copying them.
function scratchWorkspace(root: string, base: string, patch: string) {
  const workspace = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "triage-coverage-")), "workspace")
  git(root, "clone", "-q", "--shared", "--no-checkout", root, workspace)
  git(workspace, "checkout", "-q", "--detach", base)
  const patchFile = path.join(path.dirname(workspace), "agent.patch")
  fs.writeFileSync(patchFile, patch)
  if (patch.trim()) git(workspace, "apply", "--binary", patchFile)
  git(workspace, "add", "-A")
  git(workspace, "-c", "user.name=triage", "-c", "user.email=triage@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "--no-verify", "-m", "agent diff")
  linkNodeModules(root, workspace)
  return workspace
}

// node_modules of every package in the project (next to each tracked package.json), linked into the clone. Linked
// after the commit, so they are never part of it; the clone is deleted afterwards and the links with it.
function linkNodeModules(root: string, workspace: string) {
  const packages = git(workspace, "ls-files", "--", ":(glob)**/package.json")
    .split("\n")
    .filter(Boolean)
    .map((file) => path.dirname(file))
  for (const dir of packages) {
    const source = path.join(root, dir, "node_modules")
    const target = path.join(workspace, dir, "node_modules")
    if (fs.existsSync(source) && !fs.existsSync(target)) fs.symlinkSync(source, target, "dir")
  }
}

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (!result.success) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`)
  return result.stdout.toString().trim()
}
