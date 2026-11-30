// Hunks of an agent's diff, and where its failing hidden tests point.
// Usage: bun study/scripts/diff-hunks.ts <run dir> [<run dir> ...]
// Per run: number of hunks and changed lines (source and test files separately), and for each failing hidden test
// the source hunk its stack trace points to. Only a frame on a line the agent changed labels a hunk automatically
// (EVALUATION_PLAN.md, Changes 2026-11-28); anything else is reported as "no changed line in the stack trace" and
// needs a reviewed suggestion (which may be "missing code").
import fs from "fs"
import path from "path"
import { decodeXml, repoNamed, type Repo } from "./repos"

// Source hunks are every changed hunk outside test files and test fixtures (developer decision 2026-11-29): docs,
// schema.json and .github/workflows count, as the reviewer has to read them too (knip-221c7ad1 changed only workflows).
export function isSourceHunk(repo: Repo, hunk: { file: string }) {
  return !repo.isTestSupport(hunk.file)
}

export type Hunk = { file: string; index: number; newStart: number; newLines: number; added: number; removed: number; addedLines: number[] }

export function parseHunks(patch: string) {
  return hunkBlocks(patch).map((block) => {
    const header = block.text.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/)
    const newStart = Number(header?.[1] ?? 0)
    const lines = block.text.split("\n").slice(1)
    // Walk the new-side line numbers to know which lines the agent added.
    const walk = lines.reduce(
      (state, line) => {
        if (line.startsWith("+")) return { line: state.line + 1, added: [...state.added, state.line] }
        if (line.startsWith("-") || line.startsWith("\\")) return state
        return { ...state, line: state.line + 1 }
      },
      { line: newStart, added: [] as number[] },
    )
    return {
      file: block.file,
      index: block.index,
      newStart,
      newLines: Number(header?.[2] ?? 1),
      added: lines.filter((line) => line.startsWith("+")).length,
      removed: lines.filter((line) => line.startsWith("-")).length,
      addedLines: walk.added,
    } satisfies Hunk
  })
}

// Each hunk's text from its @@ header on, with its file and its 1-based index within the file.
export function hunkBlocks(patch: string) {
  return patch
    .split(/^diff --git /m)
    .slice(1)
    .flatMap((block) => {
      const file = block.match(/^\+\+\+ b\/(.+)$/m)?.[1] ?? block.match(/^a\/(\S+) b\//)?.[1] ?? ""
      return block
        .split(/^(?=@@ )/m)
        .slice(1)
        .map((text, index) => ({ file, index: index + 1, text }))
    })
}

// Source frames `<file>:<line>:<col>` inside the workspace, in stack order.
export function sourceFrames(stack: string, workspaceMarker: RegExp) {
  return [...stack.matchAll(/((?:\/[^\s():]+)+\.[cm]?[jt]sx?):(\d+):\d+/g)]
    .map((match) => ({ file: match[1]!.replace(workspaceMarker, ""), line: Number(match[2]) }))
    .filter((frame) => !frame.file.startsWith("/") && !frame.file.includes("node_modules"))
}

export function pointedHunk(frames: { file: string; line: number }[], hunks: Hunk[]) {
  for (const frame of frames) {
    const hunk = hunks.find(
      (item) => frame.file.endsWith(item.file) && frame.line >= item.newStart && frame.line < item.newStart + item.newLines,
    )
    if (hunk) return { hunk, frame }
  }
  return undefined
}

export function failures(report: string) {
  if (!report.trim()) return new Map<string, string>()
  // A passed test is a self-closing <testcase ... />; without the alternative, its match would run on into the next
  // test's body and attach that failure to the wrong name (found 2026-11-29).
  if (report.trimStart().startsWith("<"))
    return new Map(
      [...report.matchAll(/<testcase ([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)]
        .filter((match) => /<(failure|error)/.test(match[2] ?? ""))
        .map((match) => [decodeXml(match[1]!.match(/\bname="([^"]*)"/)?.[1] ?? ""), decodeXml(match[2]!)] as const),
    )
  const parsed: { testResults: { assertionResults: { fullName: string; status: string; failureMessages: string[] }[] }[] } =
    JSON.parse(report)
  return new Map(
    parsed.testResults
      .flatMap((file) => file.assertionResults)
      .filter((test) => test.status === "failed")
      .map((test) => [test.fullName, test.failureMessages.join("\n")] as const),
  )
}

// Structure only (no signals, no labels): source hunks and changed lines per task, the largest hunk's share of the
// task's source lines, and how many tasks have every hunk above a review budget (a whole hunk does not fit in it).
// Usage: bun study/scripts/diff-hunks.ts --structure [--budget 0.2] <run dir> [<run dir> ...]
export function structure(hunks: Hunk[]) {
  const sizes = hunks.map((hunk) => hunk.added + hunk.removed)
  const lines = sizes.reduce((sum, size) => sum + size, 0)
  return { hunks: hunks.length, lines, largest_share: lines ? Math.max(...sizes) / lines : 0, smallest_share: lines ? Math.min(...sizes) / lines : 0 }
}

if (import.meta.main && process.argv[2] === "--structure") {
  const budgetIndex = process.argv.indexOf("--budget")
  const budget = budgetIndex === -1 ? 0.2 : Number(process.argv[budgetIndex + 1])
  const dirs = process.argv.slice(3).filter((arg, index, all) => arg !== "--budget" && all[index - 1] !== "--budget")
  const rows = dirs.map((dir) => {
    const meta: { task: string; repo: string } = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"))
    const repo = repoNamed(meta.repo)
    return { task: meta.task, ...structure(parseHunks(fs.readFileSync(path.join(dir, "diff.patch"), "utf8")).filter((hunk) => isSourceHunk(repo, hunk))) }
  })
  for (const row of rows)
    console.log(`${row.task}: ${row.hunks} source hunks, ${row.lines} source lines, largest hunk ${(row.largest_share * 100).toFixed(0)}%`)
  const median = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted.length % 2 ? sorted[(sorted.length - 1) / 2]! : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2
  }
  const blocked = rows.filter((row) => row.hunks > 0 && row.smallest_share > budget)
  console.log(
    `${rows.length} tasks: median ${median(rows.map((row) => row.hunks))} source hunks, median ${median(rows.map((row) => row.lines))} source lines, ` +
      `median largest share ${(median(rows.map((row) => row.largest_share)) * 100).toFixed(0)}%; ` +
      `${rows.filter((row) => row.hunks === 1).length} tasks with a single source hunk; ` +
      `${blocked.length} tasks where every hunk is over ${budget * 100}% of the task's source lines: ${blocked.map((row) => row.task).join(" ")}`,
  )
}

if (import.meta.main && process.argv[2] !== "--structure") {
  for (const dir of process.argv.slice(2)) {
    const meta: { task: string; repo: string } = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"))
    const repo = repoNamed(meta.repo)
    const hunks = parseHunks(fs.readFileSync(path.join(dir, "diff.patch"), "utf8"))
    const source = hunks.filter((hunk) => isSourceHunk(repo, hunk))
    const tests = hunks.filter((hunk) => !isSourceHunk(repo, hunk))
    const lines = (list: Hunk[]) => list.reduce((sum, hunk) => sum + hunk.added + hunk.removed, 0)
    const hidden: { resolved: boolean; fail_to_pass: { test: string; status: string }[]; other: { test: string; status: string }[] } =
      JSON.parse(fs.readFileSync(path.join(dir, "hidden-tests.json"), "utf8"))
    const reportFile = fs.readdirSync(dir).find((name) => name.startsWith("hidden-tests-report."))
    const failed = failures(reportFile ? fs.readFileSync(path.join(dir, reportFile), "utf8") : "")
    const marker = new RegExp(`^.*?/${meta.task}/`)
    console.log(
      `${meta.task}: source ${source.length} hunks / ${lines(source)} changed lines in ${new Set(source.map((h) => h.file)).size} files; ` +
        `other (tests, fixtures) ${tests.length} hunks / ${lines(tests)} lines; hidden tests ${hidden.resolved ? "resolved" : "NOT resolved"}`,
    )
    for (const hunk of source) console.log(`  hunk ${hunk.file}#${hunk.index} @${hunk.newStart}: +${hunk.added} -${hunk.removed}`)
    const notPassed = [...hidden.fail_to_pass, ...hidden.other].filter((item) => item.status !== "passed")
    for (const item of notPassed) {
      const name = [...failed.keys()].find((key) => item.test.endsWith(key))
      const found = pointedHunk(sourceFrames(name ? (failed.get(name) ?? "") : "", marker), source)
      console.log(
        `  failing: ${item.test} (${item.status}) → ` +
          (found ? `hunk ${found.hunk.file}#${found.hunk.index} (frame ${found.frame.file}:${found.frame.line})` : "no changed line in the stack trace"),
      )
    }
  }
}
