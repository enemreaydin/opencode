// Coverage signals per source hunk of the agent's diff (CLAUDE.md "Signal details", EVALUATION_PLAN.md):
// - not_executed = 1 if at least one added executable line ran in no test the agent ran in its session.
// - only_agent_tests = 1 if at least one added executable line ran in the test files the agent added or changed, and
//   in no test file that existed at the parent commit (rule (a), developer decision 2026-11-29).
// Usage: bun study/scripts/coverage-signals.ts --run <run dir> [--out <dir>] [--analysis-dir <dir>] [--shards 6]
//          [--task-repos <dir>]
// Three line-coverage runs (bun test --coverage, lcov) on the agent's source code, so line numbers match:
//   agent_ran   the test files the agent ran (from its shell commands), with the agent's tests and fixtures
//   agent_tests the test files the agent added or changed, with its fixtures
//   existing    every test file of the parent commit, with the parent's test files and fixtures
// Hidden tests never count: the commit's added test files are absent, its changed ones keep their parent version.
// Line level only: bun's lcov has no branch data, so `if (x) y()` counts as run even when y() never runs.
// knip only (bun test); es-toolkit (vitest) would need a coverage provider.
import fs from "fs"
import path from "path"
import { parseArgs } from "util"
import ts from "typescript"
import { isSourceHunk, parseHunks, type Hunk } from "./diff-hunks"
import { analysisWorkspace, git, repoNamed } from "./repos"

export type Coverage = Map<string, Map<number, number>>
export type ShellCall = { command: string; workdir?: string; status?: string; output?: string }
export type TestRun = { command: string; cwd: string; files: string[]; unclear?: string; stashed?: boolean }

// Test runner invocations in the agent's shell commands, and the test files each one ran.
// `bun test [filters]` runs the test files under its directory whose path contains a filter (all of them without one);
// `pnpm|npm|yarn|bun run test [-- filters]` runs the package's test script, i.e. the whole suite or the filters;
// `node --test <files or globs>` runs the files it names, relative to its directory (knip's tests use node:test);
// `node scripts/run-test.js [--smoke|--e2e]` is knip's test script: test/**/*.test.ts or the subset it selects.
// A command whose runner was not found (pnpm and corepack are not installed in the run environment) ran nothing.
// A run whose files cannot be told from the command alone keeps no files and says why in `unclear`.
// A run made while the agent's change was stashed tests parent code, not the agent's: it keeps no files and is marked
// `stashed` (developer decision 2026-11-30). The change is stashed from `git stash [push|save] [paths]`, including a
// stash of some paths only, until `git stash pop|apply`, across calls in time order; errored calls still move it.
export function testsTheAgentRan(calls: ShellCall[], testFiles: string[], root: string): TestRun[] {
  const stash = { active: false }
  return calls.flatMap((call) => {
    // A subshell `(cd dir && …)` changes the directory only until its `)`.
    const state = { cwd: call.workdir ?? root, outer: [] as string[] }
    return call.command.split(/&&|\|\||;|\n|\|/).flatMap((segment): TestRun[] => {
      const trimmed = segment.trim()
      if (trimmed.startsWith("(")) state.outer.push(state.cwd)
      const words = tokens(trimmed.replace(/^\(+/, "").replace(/\)+$/, "")).filter(
        (word, index, all) => !all.slice(0, index + 1).every((item) => /^\w+=/.test(item)),
      )
      if (words[0] === "cd" && words[1]) state.cwd = path.resolve(state.cwd, words[1])
      stash.active = stashAfter(words, call.output ?? "", stash.active)
      const run = testRun(words)
      const cwd = state.cwd
      if (trimmed.endsWith(")") && state.outer.length) state.cwd = state.outer.pop()!
      if (call.status !== "completed" || !run || runnerMissing(call.output ?? "", run.programs)) return []
      const command = { command: trimmed, cwd: path.relative(root, cwd) || "." }
      if (stash.active) return [{ ...command, files: [], stashed: true }]
      const files = run.unclear
        ? []
        : testFiles.filter((file) => {
            const relative = path.relative(cwd, path.join(root, file))
            return !relative.startsWith("..") && run.matches(relative)
          })
      return [{ ...command, files, ...(run.unclear ? { unclear: run.unclear } : {}) }]
    })
  })
}

// Whether the agent's change is stashed after this segment. A stash that git refused (a pathspec that matched
// nothing, nothing to save) stashed nothing; list, show, drop and clear leave the working tree as it was.
function stashAfter(words: string[], output: string, active: boolean) {
  if (words[0] !== "git" || words[1] !== "stash") return active
  const sub = words[2]
  if (sub === "pop" || sub === "apply") return false
  if (sub !== undefined && sub !== "push" && sub !== "save" && !sub.startsWith("-")) return active
  if (/did not match any file|No local changes to save/.test(output)) return active
  return true
}

// Flags of bun test that take a value; their value is not a filter.
const VALUE_FLAGS = new Set(["--timeout", "-t", "--test-name-pattern", "--preload", "--rerun-each", "--reporter", "--reporter-outfile", "--coverage-dir", "--coverage-reporter", "--seed"])
// Flags of node (and its test runner) that take a value when written without "=".
const NODE_VALUE_FLAGS = new Set([
  "--test-name-pattern",
  "--test-skip-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-concurrency",
  "--test-timeout",
  "--test-shard",
  "--import",
  "--require",
  "-r",
  "--loader",
  "--experimental-loader",
  "--conditions",
  "-C",
])

function testRun(words: string[]): { matches: (relative: string) => boolean; programs: string[]; unclear?: string } | undefined {
  if (words[0] === "node" && words.includes("--test")) return nodeTest(words.slice(1))
  if (words[0] === "node" && /(^|\/)scripts\/run-test\.js$/.test(words[1] ?? "")) return runTestScript(words.slice(2))
  const runner = words[0] === "bun" && words[1] === "test" ? words.slice(2) : undefined
  const script = /^(pnpm|npm|yarn|bun)$/.test(words[0] ?? "")
    ? words[1] === "test"
      ? words.slice(2)
      : words[1] === "run" && words[2] === "test"
        ? words.slice(3)
        : undefined
    : undefined
  const rest = runner ?? script
  if (!rest) return undefined
  const filters = rest.filter((word, index) => word !== "--" && !word.startsWith("-") && !/[<>]/.test(word) && !VALUE_FLAGS.has(rest[index - 1] ?? ""))
  return {
    matches: (relative) => !filters.length || filters.some((filter) => relative.includes(filter.replace(/^\.\//, ""))),
    // knip's root test script calls pnpm, so a missing pnpm also stops `npm test` there.
    programs: runner ? ["bun"] : [words[0]!, "pnpm", "corepack"],
  }
}

// `node --test` takes file paths or globs; the shell or node expands the globs, both relative to the directory.
function nodeTest(args: string[]) {
  const positional = args.filter((word, index) => !word.startsWith("-") && !/[<>]/.test(word) && !NODE_VALUE_FLAGS.has(args[index - 1] ?? ""))
  if (!positional.length) return { matches: () => false, programs: ["node"], unclear: "node --test without files uses node's default patterns" }
  const patterns = positional.map((word) => word.replace(/^\.\//, ""))
  if (args.some((word) => word.startsWith("--test-shard"))) return { matches: () => false, programs: ["node"], unclear: "--test-shard runs a subset" }
  return {
    matches: (relative: string) => patterns.some((pattern) => (/[*?[{]/.test(pattern) ? new Bun.Glob(pattern).match(relative) : relative === pattern)),
    programs: ["node"],
  }
}

// knip's scripts/run-test.js (same patterns in every version since 2026-06): test/**/*.test.ts, or with --smoke
// test/*.test.ts and test/!(cli|e2e|fix)/**/*.test.ts, or with --e2e test/e2e/**/*.test.ts, relative to its directory.
function runTestScript(args: string[]) {
  if (args.some((word) => word.startsWith("--shard"))) return { matches: () => false, programs: ["node"], unclear: "--shard runs a subset" }
  const test = (relative: string) => relative.startsWith("test/") && relative.endsWith(".test.ts")
  if (args.includes("--e2e")) return { matches: (relative: string) => test(relative) && relative.startsWith("test/e2e/"), programs: ["node"] }
  if (args.includes("--smoke"))
    return {
      matches: (relative: string) => test(relative) && (!relative.slice(5).includes("/") || !/^test\/(cli|e2e|fix)\//.test(relative)),
      programs: ["node"],
    }
  return { matches: test, programs: ["node"] }
}

type Session = {
  messages: {
    content?: {
      type: string
      name: string
      time?: { created?: number }
      state?: { status: string; input: { command?: string; workdir?: string }; content?: unknown }
    }[]
  }[]
}

// The shell calls of the exported sessions (main session and subagents) in the order they were made (time.created,
// as in static-signals.ts), with their output (to see whether a test runner was found).
export function shellCalls(sessions: Session[]): ShellCall[] {
  return sessions
    .flatMap((session) => session.messages.flatMap((message) => message.content ?? []))
    .filter((part) => part.type === "tool" && part.name === "shell" && part.state?.input.command)
    .toSorted((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0))
    .map((part) => ({
      command: part.state!.input.command!,
      workdir: part.state!.input.workdir,
      status: part.state!.status,
      output: Array.isArray(part.state!.content)
        ? part.state!.content.map((item: { text?: string }) => item.text ?? "").join("\n")
        : String(part.state!.content ?? ""),
    }))
}

// "zsh: command not found: pnpm", "sh: pnpm: command not found", "/bin/sh: 1: pnpm: not found".
function runnerMissing(output: string, programs: string[]) {
  return programs.some((program) =>
    new RegExp(`command not found:\\s*${program}\\b|\\b${program}: (command )?not found|\\b${program}: No such file or directory`).test(output),
  )
}

function tokens(segment: string) {
  return [...segment.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3]!)
}

// lcov from bun: SF paths relative to the directory the tests ran in; DA lines are the executable lines.
export function parseLcov(text: string, testRoot: string, workspace: string): Coverage {
  return new Map(
    text
      .split("end_of_record")
      .map((record) => ({
        file: record.match(/^SF:(.+)$/m)?.[1],
        lines: [...record.matchAll(/^DA:(\d+),(\d+)/gm)].map((match) => [Number(match[1]), Number(match[2])] as const),
      }))
      .filter((record): record is { file: string; lines: (readonly [number, number])[] } => !!record.file)
      .map((record) => [path.relative(workspace, path.resolve(testRoot, record.file)), new Map(record.lines)] as const),
  )
}

export function mergeCoverage(list: Coverage[]): Coverage {
  return list.reduce((merged, coverage) => {
    for (const [file, lines] of coverage) {
      const target = merged.get(file) ?? new Map<number, number>()
      for (const [line, hits] of lines) target.set(line, (target.get(line) ?? 0) + hits)
      merged.set(file, target)
    }
    return merged
  }, new Map() as Coverage)
}

export function hunkSignals(hunks: Hunk[], coverage: { existing: Coverage; agentTests: Coverage; agentRan: Coverage }, fileText: (file: string) => string) {
  return hunks.map((hunk) => {
    const known = [coverage.existing, coverage.agentTests, coverage.agentRan].map((item) => item.get(hunk.file)).filter((item) => !!item)
    // A file no run loaded has no coverage data: its executable lines are those of runtime statements. Files that are
    // not JavaScript or TypeScript (docs, schema.json, workflows) have none.
    const runtime = known.length || !/\.[cm]?[jt]sx?$/.test(hunk.file) ? new Set<number>() : runtimeLines(fileText(hunk.file))
    const lines = hunk.addedLines
      .filter((line) => (known.length ? known.some((item) => item.has(line)) : runtime.has(line)))
      .map((line) => ({
        line,
        existing: coverage.existing.get(hunk.file)?.get(line) ?? 0,
        agent_tests: coverage.agentTests.get(hunk.file)?.get(line) ?? 0,
        agent_ran: coverage.agentRan.get(hunk.file)?.get(line) ?? 0,
      }))
    return {
      file: hunk.file,
      index: hunk.index,
      new_start: hunk.newStart,
      added: hunk.added,
      removed: hunk.removed,
      executable_added_lines: lines.length,
      no_data: lines.length === 0,
      file_loaded: known.length > 0,
      not_executed: lines.some((item) => item.agent_ran === 0) ? 1 : 0,
      only_agent_tests: lines.some((item) => item.agent_tests > 0 && item.existing === 0) ? 1 : 0,
      lines,
    }
  })
}

// Lines of top-level statements that exist at runtime, without blank and comment lines. Type aliases, interfaces,
// `import type`, `export type` and `declare` are erased (a types-only file is never loaded, e.g. Railway's types.ts).
export function runtimeLines(text: string) {
  const file = ts.createSourceFile("file.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const lines = text.split("\n")
  return new Set(
    file.statements
      .filter((statement) => !isTypeOnly(statement))
      .flatMap((statement) => {
        const first = file.getLineAndCharacterOfPosition(statement.getStart(file)).line
        const last = file.getLineAndCharacterOfPosition(statement.end).line
        return Array.from({ length: last - first + 1 }, (_, index) => first + index)
      })
      .filter((line) => {
        const trimmed = (lines[line] ?? "").trim()
        return trimmed !== "" && !/^(\/\/|\/\*|\*)/.test(trimmed)
      })
      .map((line) => line + 1),
  )
}

function isTypeOnly(statement: ts.Statement) {
  if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) return true
  if (ts.isImportDeclaration(statement)) return !!statement.importClause?.isTypeOnly
  if (ts.isExportDeclaration(statement)) return statement.isTypeOnly
  return !!ts.getModifiers(statement as ts.HasModifiers)?.some((item) => item.kind === ts.SyntaxKind.DeclareKeyword)
}

if (import.meta.main) await main()

async function main() {
  const studyDir = path.join(import.meta.dir, "..")
  const outside = path.join(studyDir, "../..")
  const args = parseArgs({
    options: {
      run: { type: "string" },
      out: { type: "string" },
      "analysis-dir": { type: "string" },
      shards: { type: "string", default: "6" },
      "task-repos": { type: "string", default: path.join(outside, "task-repos") },
    },
  }).values
  if (!args.run) throw new Error("usage: bun study/scripts/coverage-signals.ts --run <run dir>")
  const runDir = path.resolve(args.run)
  const meta: { task: string; repo: string; commit: string; parent: string; workspace: { during_run: string } } = await Bun.file(
    path.join(runDir, "meta.json"),
  ).json()
  const repo = repoNamed(meta.repo)
  if (repo.name !== "knip") throw new Error("coverage signals need bun test (knip only)")
  const analysisDir = path.resolve(args["analysis-dir"] ?? path.join(outside, "run-data", "analysis", meta.task))
  const workspace = analysisWorkspace(repo, meta, path.resolve(args["task-repos"], repo.name), path.join(runDir, "diff.patch"), path.join(analysisDir, "workspace"))
  const outDir = path.resolve(args.out ?? path.join(studyDir, "results", "signals", meta.task))
  const testRoot = path.join(workspace, repo.testRoot)
  const started = Date.now()

  // Test files: the agent's (HEAD, with its diff) and the parent's.
  const changes = git(workspace, "diff", "--no-renames", "--name-status", "HEAD~1", "HEAD")
    .split("\n")
    .map((line) => line.split("\t"))
    .map(([status, file]) => ({ status: status!, file: file! }))
    .filter((change) => repo.isTestSupport(change.file))
  const agentTestFiles = changes.filter((change) => change.status !== "D" && repo.isTestFile(change.file)).map((change) => change.file)
  const headTestFiles = git(workspace, "ls-files").split("\n").filter((file) => repo.isTestFile(file))
  const parentTestFiles = git(workspace, "ls-tree", "-r", "--name-only", "HEAD~1").split("\n").filter((file) => repo.isTestFile(file))

  const ran = testsTheAgentRan(shellCalls(await Bun.file(path.join(runDir, "session.json")).json()), headTestFiles, meta.workspace.during_run)
  const ranFiles = [...new Set(ran.flatMap((item) => item.files))]

  const coverageDir = path.join(analysisDir, "coverage")
  fs.rmSync(coverageDir, { recursive: true, force: true })
  const measure = async (label: string, files: string[]) => {
    if (!files.length) return { coverage: new Map() as Coverage, exits: [] as (number | null)[] }
    const count = Math.min(Number(args.shards), files.length)
    const shards = Array.from({ length: count }, (_, index) => files.filter((_, position) => position % count === index))
    const results = await Promise.all(
      shards.map(async (shard, index) => {
        const dir = path.join(coverageDir, `${label}-${index}`)
        const child = Bun.spawn(
          ["bun", "test", "--no-isolate", "--timeout", "30000", "--coverage", "--coverage-reporter=lcov", `--coverage-dir=${dir}`, ...shard.map((file) => "./" + path.relative(repo.testRoot, file))],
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

  console.log(`${meta.task}: agent ran ${ranFiles.length} test files, added/changed ${agentTestFiles.length}; parent has ${parentTestFiles.length}`)
  const agentRan = await measure("agent-ran", ranFiles)
  const agentTests = await measure("agent-tests", agentTestFiles)
  // Existing tests: parent versions of every test file and fixture the agent touched; its added ones removed.
  const touched = changes.filter((change) => change.status !== "A").map((change) => change.file)
  const added = changes.filter((change) => change.status === "A").map((change) => change.file)
  if (touched.length) git(workspace, "checkout", "-q", "HEAD~1", "--", ...touched)
  for (const file of added) fs.rmSync(path.join(workspace, file))
  const existing = await measure("existing", parentTestFiles)
  git(workspace, "reset", "-q")
  git(workspace, "checkout", "-q", "--", ".")
  for (const file of changes.filter((change) => change.status === "D").map((change) => change.file)) fs.rmSync(path.join(workspace, file), { force: true })

  const hunks = parseHunks(fs.readFileSync(path.join(runDir, "diff.patch"), "utf8")).filter((hunk) => isSourceHunk(repo, hunk))
  const signals = hunkSignals(hunks, { existing: existing.coverage, agentTests: agentTests.coverage, agentRan: agentRan.coverage }, (file) =>
    fs.readFileSync(path.join(workspace, file), "utf8"),
  )
  const result = {
    task: meta.task,
    duration_s: Math.round((Date.now() - started) / 1000),
    tests_the_agent_ran: ran,
    agent_test_files: agentTestFiles,
    existing_test_files: parentTestFiles.length,
    shard_exit_codes: { agent_ran: agentRan.exits, agent_tests: agentTests.exits, existing: existing.exits },
    hunks: signals,
  }
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, "coverage.json"), JSON.stringify(result, null, 2) + "\n")
  for (const hunk of signals)
    console.log(
      `  ${hunk.file}#${hunk.index} @${hunk.new_start}: ${hunk.executable_added_lines} executable added lines` +
        (hunk.no_data ? " (no data)" : `, not_executed ${hunk.not_executed}, only_agent_tests ${hunk.only_agent_tests}`),
    )
  console.log(`  → ${path.join(outDir, "coverage.json")} (${result.duration_s} s)`)
}
