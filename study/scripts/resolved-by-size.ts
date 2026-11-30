// Resolved rate by the size of the human solution: the development tasks split into terciles by changed source
// lines, resolved / total in each (hidden-test results from results/hidden-tests/).
// Size is counted two ways: changed_source_lines from screening (added + removed lines in code under packages/knip/src,
// find-candidates.ts), and the lines of the solution's source hunks as the metric counts them (isSourceHunk: docs,
// schema.json and workflows included). Tasks with the same size are ordered by name; because sizes at the cut points
// are shared across terciles, the split is also reported with those ties moved down and up.
// Usage: bun study/scripts/resolved-by-size.ts [--task-repos <dir>]   (writes results/facts/resolved-by-size.json)
import fs from "fs"
import path from "path"
import { parseArgs } from "util"
import { isSourceHunk, parseHunks } from "./diff-hunks"
import { git, repoNamed } from "./repos"

type Row = { task: string; code_lines: number; source_hunk_lines: number; resolved: boolean }
type Size = "code_lines" | "source_hunk_lines"

export function terciles(rows: Row[], size: Size) {
  const sorted = rows.toSorted((a, b) => a[size] - b[size] || a.task.localeCompare(b.task))
  const cuts = [0, Math.round(sorted.length / 3), Math.round((2 * sorted.length) / 3), sorted.length]
  return ["small", "medium", "large"].map((name, index) => {
    const part = sorted.slice(cuts[index], cuts[index + 1])
    return { tercile: name, lines: [part[0]![size], part.at(-1)![size]], resolved: part.filter((row) => row.resolved).length, total: part.length }
  })
}

// The same split by the size values at the two cut points, with every task of a cut value in the lower or the
// upper group.
export function tiesMoved(rows: Row[], size: Size) {
  const groups = terciles(rows, size)
  const low = groups[0]!.lines[1]!
  const high = groups[1]!.lines[1]!
  const rate = (keep: (row: Row) => boolean) => {
    const part = rows.filter(keep)
    return { resolved: part.filter((row) => row.resolved).length, total: part.length }
  }
  return {
    down: [rate((row) => row[size] <= low), rate((row) => row[size] > low && row[size] <= high), rate((row) => row[size] > high)],
    up: [rate((row) => row[size] < low), rate((row) => row[size] >= low && row[size] < high), rate((row) => row[size] >= high)],
  }
}

if (import.meta.main) {
  const studyDir = path.join(import.meta.dir, "..")
  const taskRepos = parseArgs({ options: { "task-repos": { type: "string", default: path.join(studyDir, "../..", "task-repos") } } }).values["task-repos"]!
  const split: Record<string, { repo: string; commit: string }[]> = await Bun.file(path.join(studyDir, "tasks", "holdout.json")).json()
  const candidates: { commit: string; parent: string; changed_source_lines: number }[] = await Bun.file(path.join(studyDir, "tasks", "candidates.json")).json()
  const rows: Row[] = split.development!.map((item) => {
    const task = `${item.repo}-${item.commit.slice(0, 8)}`
    const candidate = candidates.find((entry) => entry.commit === item.commit)!
    const repo = repoNamed(item.repo)
    const solution = parseHunks(git(path.join(taskRepos, repo.name), "diff", "--binary", candidate.parent, item.commit)).filter((hunk) => isSourceHunk(repo, hunk))
    const hidden: { resolved: boolean } = JSON.parse(fs.readFileSync(path.join(studyDir, "results", "hidden-tests", `${task}.json`), "utf8"))
    return {
      task,
      code_lines: candidate.changed_source_lines,
      source_hunk_lines: solution.reduce((sum, hunk) => sum + hunk.added + hunk.removed, 0),
      resolved: hidden.resolved,
    }
  })
  const result = {
    tasks: rows.length,
    resolved: rows.filter((row) => row.resolved).length,
    by_code_lines: { terciles: terciles(rows, "code_lines"), ties_moved: tiesMoved(rows, "code_lines") },
    by_source_hunk_lines: { terciles: terciles(rows, "source_hunk_lines"), ties_moved: tiesMoved(rows, "source_hunk_lines") },
    per_task: rows,
  }
  const out = path.join(studyDir, "results", "facts", "resolved-by-size.json")
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, JSON.stringify(result, null, 2) + "\n")
  for (const size of ["code_lines", "source_hunk_lines"] as const) {
    const groups = result[`by_${size}`].terciles
    console.log(`${size}: ${groups.map((group) => `${group.tercile} ${group.lines.join("–")} lines ${group.resolved}/${group.total}`).join(", ")}`)
  }
  console.log(`→ ${out}`)
}
