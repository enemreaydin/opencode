// Descriptive comparisons on top of evaluate.ts (developer request 2026-11-30, made before any result was seen).
// They describe the evaluation; the primary metric stays as pre-registered.
// - Per eligible task: lines read to the first bug for /triage, random and confidence; how many tasks /triage is better
//   on, equal or worse than each baseline (lower is better; equal = the same average share).
// - A bootstrap over tasks (10,000 resamples, fixed seed) of the difference /triage minus baseline, on the primary
//   metric (mean share per task) and on recall at 20% (bugs found / all bugs, summed over the resampled tasks, and the
//   same per buggy hunk). Confidence is compared on the tasks that have ratings, as in evaluate.ts.
// - The 3 tasks where /triage does worst against random: the hunks /triage reads first and the signals that fired.
// Usage: bun study/scripts/describe.ts [--split development|holdout]   (reads results/evaluation/<split>.json)
import fs from "fs"
import path from "path"
import { parseArgs } from "util"
import { hunkSignals, loadTask, type Weights } from "./evaluate"
import { evaluate, reviewGroup, riskScore, SEED } from "./metrics"
import { seededRandom } from "./shuffle"

type Result = ReturnType<typeof evaluate>
type PerTask = Result["lines_to_first_bug_per_task"][number]

export const RESAMPLES = 10_000

export function compare(triage: PerTask[], baseline: PerTask[]) {
  const other = new Map(baseline.map((item) => [item.task, item.share]))
  const differences = triage.filter((item) => other.has(item.task)).map((item) => item.share - other.get(item.task)!)
  return {
    tasks: differences.length,
    better: differences.filter((value) => value < -1e-9).length,
    equal: differences.filter((value) => Math.abs(value) <= 1e-9).length,
    worse: differences.filter((value) => value > 1e-9).length,
  }
}

// Percentile interval of /triage minus baseline over tasks resampled with replacement; tasks are paired by name.
export function bootstrap(triage: PerTask[], baseline: PerTask[], resamples = RESAMPLES, seed = SEED) {
  const other = new Map(baseline.map((item) => [item.task, item]))
  const pairs = triage.filter((item) => other.has(item.task)).map((item) => ({ triage: item, baseline: other.get(item.task)! }))
  const random = seededRandom(seed)
  const statistics = (sample: typeof pairs) => {
    const sum = (pick: (pair: (typeof pairs)[number]) => number) => sample.reduce((total, pair) => total + pick(pair), 0)
    return {
      lines_to_first_bug: sum((pair) => pair.triage.share - pair.baseline.share) / sample.length,
      recall_at_20: (sum((pair) => pair.triage.found_at_20) - sum((pair) => pair.baseline.found_at_20)) / sum((pair) => pair.triage.bugs),
      recall_at_20_per_hunk:
        (sum((pair) => pair.triage.buggy_hunks_found_at_20) - sum((pair) => pair.baseline.buggy_hunks_found_at_20)) / sum((pair) => pair.triage.buggy_hunks),
    }
  }
  const draws = Array.from({ length: resamples }, () => statistics(pairs.map(() => pairs[Math.floor(random() * pairs.length)]!)))
  const interval = (key: keyof ReturnType<typeof statistics>) => {
    const sorted = draws.map((draw) => draw[key]).toSorted((a, b) => a - b)
    return { difference: statistics(pairs)[key], low: sorted[Math.floor(0.025 * resamples)]!, high: sorted[Math.ceil(0.975 * resamples) - 1]! }
  }
  return { tasks: pairs.length, resamples, seed, lines_to_first_bug: interval("lines_to_first_bug"), recall_at_20: interval("recall_at_20"), recall_at_20_per_hunk: interval("recall_at_20_per_hunk") }
}

if (import.meta.main) {
  const studyDir = path.join(import.meta.dir, "..")
  const split = parseArgs({ options: { split: { type: "string", default: "development" } } }).values.split!
  const report: { triage: Result; random: Result; confidence: { triage?: Result; random?: Result; confidence?: Result } } = await Bun.file(
    path.join(studyDir, "results", "evaluation", `${split}.json`),
  ).json()
  const weights: Weights = await Bun.file(path.join(studyDir, "weights.json")).json()
  const triage = report.triage.lines_to_first_bug_per_task
  const random = new Map(report.random.lines_to_first_bug_per_task.map((item) => [item.task, item]))
  const confidence = new Map((report.confidence.confidence?.lines_to_first_bug_per_task ?? []).map((item) => [item.task, item]))
  const ratedTriage = report.confidence.triage?.lines_to_first_bug_per_task ?? []

  const worst = await Promise.all(
    triage
      .toSorted((a, b) => b.share - random.get(b.task)!.share - (a.share - random.get(a.task)!.share))
      .slice(0, 3)
      .map(async (item) => {
        const input = await loadTask(studyDir, item.task)
        const signals = hunkSignals(input)
        const bugs = new Set(
          (input.labels?.bugs ?? []).filter((bug) => bug.decision !== "reject" && bug.decision !== "missing code").flatMap((bug) => bug.hunks),
        )
        const fired = (id: string) => Object.entries(signals.get(id)!).filter(([, value]) => value === 1).map(([name]) => name)
        const critical = (id: string) => weights.critical.some((name) => signals.get(id)![name] === 1)
        // /triage's first place: the code group (or critical) first, then the highest score; ties are broken at random.
        const ranked = input.hunks.map((hunk) => ({
          hunk: hunk.id,
          lines: hunk.lines,
          group: reviewGroup(hunk.file, critical(hunk.id)),
          score: riskScore(signals.get(hunk.id)!, weights),
          fired: fired(hunk.id),
          buggy: bugs.has(hunk.id),
        }))
        const best = ranked.filter((hunk) => hunk.group === Math.min(...ranked.map((other) => other.group)))
        const top = best.filter((hunk) => hunk.score === Math.max(...best.map((other) => other.score)))
        return { task: item.task, triage: item.share, random: random.get(item.task)!.share, first: top, buggy: ranked.filter((hunk) => hunk.buggy), all: ranked }
      }),
  )

  const result = {
    per_task: triage.map((item) => ({ task: item.task, triage: item.share, random: random.get(item.task)!.share, confidence: confidence.get(item.task)?.share ?? null })),
    against_random: compare(triage, report.random.lines_to_first_bug_per_task),
    against_confidence: compare(ratedTriage, report.confidence.confidence?.lines_to_first_bug_per_task ?? []),
    bootstrap: {
      against_random: bootstrap(triage, report.random.lines_to_first_bug_per_task),
      against_confidence: bootstrap(ratedTriage, report.confidence.confidence?.lines_to_first_bug_per_task ?? []),
    },
    worst_against_random: worst,
  }
  const out = path.join(studyDir, "results", "evaluation", `${split}-descriptive.json`)
  fs.writeFileSync(out, JSON.stringify(result, null, 2) + "\n")

  const percent = (value: number | null) => (value === null ? "–" : `${(value * 100).toFixed(1)}%`)
  console.log("| task | /triage | random | confidence |\n|---|---|---|---|")
  result.per_task.forEach((row) => console.log(`| ${row.task} | ${percent(row.triage)} | ${percent(row.random)} | ${percent(row.confidence)} |`))
  const counts = (item: ReturnType<typeof compare>) => `better ${item.better}, equal ${item.equal}, worse ${item.worse} (of ${item.tasks})`
  console.log(`\n/triage vs random: ${counts(result.against_random)}\n/triage vs confidence: ${counts(result.against_confidence)}`)
  for (const [name, item] of Object.entries(result.bootstrap)) {
    const show = (key: "lines_to_first_bug" | "recall_at_20" | "recall_at_20_per_hunk") =>
      `${key} ${(item[key].difference * 100).toFixed(1)} pts [${(item[key].low * 100).toFixed(1)}, ${(item[key].high * 100).toFixed(1)}]`
    console.log(`bootstrap ${name} (${item.tasks} tasks): ${show("lines_to_first_bug")}; ${show("recall_at_20")}; ${show("recall_at_20_per_hunk")}`)
  }
  for (const item of worst) {
    const hunk = (entry: (typeof item.all)[number]) => `${entry.hunk} (${entry.lines} lines, score ${entry.score}, ${entry.fired.join("+") || "no signal"})`
    console.log(`\n${item.task}: /triage ${percent(item.triage)} vs random ${percent(item.random)}`)
    console.log(`  read first${item.first.length > 1 ? ` (tie of ${item.first.length})` : ""}: ${item.first.map(hunk).join("; ")}`)
    console.log(`  buggy: ${item.buggy.map(hunk).join("; ")}`)
  }
  console.log(`→ ${out}`)
}
