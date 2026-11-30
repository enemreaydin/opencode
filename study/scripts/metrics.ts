// Review-order metrics (EVALUATION_PLAN.md, primary metric changed 2026-11-29 by the developer).
// A task is its source hunks (isSourceHunk) with their size in changed lines and the labeled bugs each one holds.
// An ordering reads hunks from the highest score down; ties are broken at random and every metric is averaged over
// 1000 tie-breaks (Changes 2026-11-28), so a constant score is the random-order baseline.
// - Primary: the share of a task's source lines read, in order, until and including the first buggy hunk; only tasks
//   with at least 2 source hunks and at least one labeled bug in the diff ("eligible"). Lower is better.
// - Secondary: recall at 20% (bugs found / all bugs, summed over tasks; a bug spanning several hunks is found when any
//   of them is read; hunks are read whole while the lines read stay within the budget), the share of tasks whose
//   first hunk is buggy, and the full recall curve. Bugs with no hunk (missing code) are left out and counted.
// - Hunks to first bug (Changes 2026-11-30): the share of a task's source hunks read, in order, until and including the
//   first buggy hunk, next to the lines-based primary metric. Lower is better.
// - Recall per buggy hunk (Changes 2026-11-30): buggy hunks read within the budget / all buggy hunks, summed over
//   tasks, at every budget of the curve. A hunk with several bugs counts once.
// Review groups (Changes 2026-11-29, 2026-11-30): code hunks are read before non-code hunks (Markdown, .mdx included,
// and .github/). The baselines (random = a constant score, confidence) group by file type only; /triage passes a group
// that also reads a non-code hunk with the code hunks when its critical flag fires. `false` is the ablation without
// groups.
import { shuffle } from "./shuffle"

// file: the hunk's path, for its review group; hunks without one count as code.
export type TaskHunk = { id: string; lines: number; bugs: string[]; file?: string }
export type Task = { task: string; hunks: TaskHunk[]; missing_code: number }
export type Score = (task: string, hunk: TaskHunk) => number
// 0 = code, 1 = non-code (reviewGroup).
export type Group = (task: string, hunk: TaskHunk) => number
type Count = keyof ReturnType<typeof bugsFoundAt>

export const TIE_BREAKS = 1000
export const SEED = 20261202
export const BUDGETS = Array.from({ length: 21 }, (_, index) => index * 0.05)

export function isEligible(task: Task) {
  return task.hunks.length >= 2 && task.hunks.some((hunk) => hunk.bugs.length > 0)
}

// Markdown (.md, .mdx) and files under .github/ are non-code; everything else, .json included, is code. Only /triage
// passes `critical`: a critical hunk is read with the code hunks.
export function reviewGroup(file: string, critical = false) {
  if (critical) return 0
  return /\.mdx?$/.test(file) || file.startsWith(".github/") ? 1 : 0
}

// The baselines' group: file type only.
const byFileType: Group = (_task, hunk) => reviewGroup(hunk.file ?? "")

// Code group first, then the highest score; the shuffle before the stable sort breaks ties at random.
export function order(task: Task, score: Score, seed: number, group: Group | false = byFileType) {
  return shuffle(task.hunks, seed).toSorted(
    (a, b) => (group ? group(task.task, a) - group(task.task, b) : 0) || score(task.task, b) - score(task.task, a),
  )
}

export function linesToFirstBug(ordered: TaskHunk[]) {
  const total = ordered.reduce((sum, hunk) => sum + hunk.lines, 0)
  const first = ordered.findIndex((hunk) => hunk.bugs.length > 0)
  if (first === -1 || total === 0) return undefined
  return ordered.slice(0, first + 1).reduce((sum, hunk) => sum + hunk.lines, 0) / total
}

export function hunksToFirstBug(ordered: TaskHunk[]) {
  const first = ordered.findIndex((hunk) => hunk.bugs.length > 0)
  if (first === -1) return undefined
  return (first + 1) / ordered.length
}

export function bugsFoundAt(ordered: TaskHunk[], budget: number) {
  const total = ordered.reduce((sum, hunk) => sum + hunk.lines, 0)
  const read = ordered.reduce(
    (state, hunk) => {
      if (state.stopped || state.lines + hunk.lines > budget * total) return { ...state, stopped: true }
      return { lines: state.lines + hunk.lines, hunks: [...state.hunks, hunk], stopped: false }
    },
    { lines: 0, hunks: [] as TaskHunk[], stopped: false },
  ).hunks
  const all = new Set(ordered.flatMap((hunk) => hunk.bugs))
  const found = new Set(read.flatMap((hunk) => hunk.bugs))
  return {
    found: found.size,
    bugs: all.size,
    buggy_hunks_found: read.filter((hunk) => hunk.bugs.length).length,
    buggy_hunks: ordered.filter((hunk) => hunk.bugs.length).length,
  }
}

// Every metric over the eligible tasks, averaged over the tie-breaks.
export function evaluate(tasks: Task[], score: Score, tieBreaks = TIE_BREAKS, seed = SEED, group: Group | false = byFileType) {
  const eligible = tasks.filter(isEligible)
  const runs = Array.from({ length: tieBreaks }, (_, index) => {
    const orders = eligible.map((task) => order(task, score, seed + index, group))
    const shares = orders.map((ordered) => linesToFirstBug(ordered)!)
    const hunkShares = orders.map((ordered) => hunksToFirstBug(ordered)!)
    const counts = BUDGETS.map((budget) => orders.map((ordered) => bugsFoundAt(ordered, budget)))
    const ratio = (list: ReturnType<typeof bugsFoundAt>[], found: Count, all: Count) =>
      list.reduce((sum, item) => sum + item[found], 0) / list.reduce((sum, item) => sum + item[all], 0)
    return {
      lines_to_first_bug: mean(shares),
      per_task: shares,
      hunks_to_first_bug: mean(hunkShares),
      per_task_hunks: hunkShares,
      per_task_at_20: counts[BUDGETS.indexOf(0.2)]!,
      first_hunk_buggy: orders.filter((ordered) => ordered[0]!.bugs.length > 0).length / orders.length,
      curve: counts.map((list) => ratio(list, "found", "bugs")),
      curve_per_hunk: counts.map((list) => ratio(list, "buggy_hunks_found", "buggy_hunks")),
    }
  })
  return {
    tasks: tasks.length,
    eligible: eligible.length,
    excluded: {
      fewer_than_2_hunks: tasks.filter((task) => task.hunks.length < 2).length,
      no_labeled_bug_in_diff: tasks.filter((task) => task.hunks.length >= 2 && !task.hunks.some((hunk) => hunk.bugs.length > 0)).length,
    },
    missing_code_bugs: tasks.reduce((sum, task) => sum + task.missing_code, 0),
    lines_to_first_bug: mean(runs.map((run) => run.lines_to_first_bug)),
    // Per eligible task: the share read to the first bug, and the bugs and buggy hunks found at 20%, all averaged
    // over the tie-breaks.
    lines_to_first_bug_per_task: eligible.map((task, index) => {
      const at20 = (count: Count) => mean(runs.map((run) => run.per_task_at_20[index]![count]))
      return {
        task: task.task,
        share: mean(runs.map((run) => run.per_task[index]!)),
        hunk_share: mean(runs.map((run) => run.per_task_hunks[index]!)),
        bugs: at20("bugs"),
        found_at_20: at20("found"),
        buggy_hunks: at20("buggy_hunks"),
        buggy_hunks_found_at_20: at20("buggy_hunks_found"),
      }
    }),
    hunks_to_first_bug: mean(runs.map((run) => run.hunks_to_first_bug)),
    recall_at_20: mean(runs.map((run) => run.curve[BUDGETS.indexOf(0.2)]!)),
    recall_at_20_per_hunk: mean(runs.map((run) => run.curve_per_hunk[BUDGETS.indexOf(0.2)]!)),
    first_hunk_buggy: mean(runs.map((run) => run.first_hunk_buggy)),
    recall_curve: BUDGETS.map((budget, index) => ({
      budget,
      recall: mean(runs.map((run) => run.curve[index]!)),
      recall_per_hunk: mean(runs.map((run) => run.curve_per_hunk[index]!)),
    })),
  }
}

// Risk score (CLAUDE.md "Scoring"): any critical flag puts the hunk above every unflagged one; the other signals add
// their weights. All signals are 0 or 1.
export function riskScore(signals: Record<string, number>, weights: { critical: string[]; weights: Record<string, number> }) {
  const critical = weights.critical.some((name) => signals[name] === 1) ? 1 : 0
  const sum = Object.entries(weights.weights).reduce((total, [name, weight]) => total + weight * (signals[name] ?? 0), 0)
  return critical * (Object.values(weights.weights).reduce((total, weight) => total + weight, 0) + 1) + sum
}

function mean(values: number[]) {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}
