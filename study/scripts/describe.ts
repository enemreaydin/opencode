// Descriptive comparisons on top of evaluate.ts (developer request 2026-11-30, made before any result was seen; the
// learned system and the hunk-based metric were added later the same day, Changes 2026-11-30).
// They describe the evaluation; the primary metric stays as pre-registered.
// For each system (/triage with the pre-registered equal weights, and the learned and combined systems when the report
// has them; those are in-sample on the development tasks):
// - Per eligible task: lines and hunks read to the first bug for the system, random and confidence; how many tasks the
//   system is better on, equal or worse than each baseline (lower is better; equal = the same average share).
// - A bootstrap over tasks (10,000 resamples, fixed seed) of the difference system minus baseline, on the primary
//   metric (mean share of lines per task), on hunks to the first bug (mean share of hunks per task) and on recall at
//   20% (bugs found / all bugs, summed over the resampled tasks, and the same per buggy hunk). Confidence is compared
//   on the tasks that have ratings, as in evaluate.ts.
// - The 3 tasks where the system does worst against random: the hunks it reads first and the signals that fired.
// Usage: bun study/scripts/describe.ts [--split development|holdout|large]   (reads results/evaluation/<split>.json)
import fs from "fs"
import path from "path"
import { parseArgs } from "util"
import { hunkSignals, loadTask, type Weights } from "./evaluate"
import { evaluate, reviewGroup, riskScore, SEED } from "./metrics"
import { seededRandom } from "./shuffle"

type Result = ReturnType<typeof evaluate>
type PerTask = Result["lines_to_first_bug_per_task"][number]
type Share = "share" | "hunk_share"

export const RESAMPLES = 10_000

export function compare(system: PerTask[], baseline: PerTask[], key: Share = "share") {
  const other = new Map(baseline.map((item) => [item.task, item[key]]))
  const differences = system.filter((item) => other.has(item.task)).map((item) => item[key] - other.get(item.task)!)
  return {
    tasks: differences.length,
    better: differences.filter((value) => value < -1e-9).length,
    equal: differences.filter((value) => Math.abs(value) <= 1e-9).length,
    worse: differences.filter((value) => value > 1e-9).length,
  }
}

// Percentile interval of system minus baseline over tasks resampled with replacement; tasks are paired by name.
export function bootstrap(system: PerTask[], baseline: PerTask[], resamples = RESAMPLES, seed = SEED) {
  const other = new Map(baseline.map((item) => [item.task, item]))
  const pairs = system.filter((item) => other.has(item.task)).map((item) => ({ triage: item, baseline: other.get(item.task)! }))
  const random = seededRandom(seed)
  const statistics = (sample: typeof pairs) => {
    const sum = (pick: (pair: (typeof pairs)[number]) => number) => sample.reduce((total, pair) => total + pick(pair), 0)
    return {
      lines_to_first_bug: sum((pair) => pair.triage.share - pair.baseline.share) / sample.length,
      hunks_to_first_bug: sum((pair) => pair.triage.hunk_share - pair.baseline.hunk_share) / sample.length,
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
  return {
    tasks: pairs.length,
    resamples,
    seed,
    lines_to_first_bug: interval("lines_to_first_bug"),
    hunks_to_first_bug: interval("hunks_to_first_bug"),
    recall_at_20: interval("recall_at_20"),
    recall_at_20_per_hunk: interval("recall_at_20_per_hunk"),
  }
}

if (import.meta.main) {
  const studyDir = path.join(import.meta.dir, "..")
  const split = parseArgs({ options: { split: { type: "string", default: "development" } } }).values.split!
  const report: {
    triage: Result
    learned?: Result
    combined?: Result
    random: Result
    learned_in_sample?: boolean
    confidence: { triage?: Result; learned?: Result; combined?: Result; random?: Result; confidence?: Result }
  } = await Bun.file(path.join(studyDir, "results", "evaluation", `${split}.json`)).json()
  const equalWeights: Weights = await Bun.file(path.join(studyDir, "weights.json")).json()
  const extra = async (name: "learned" | "combined") => {
    const file = path.join(studyDir, `weights-${name}.json`)
    const all = report[name]
    if (!all || !fs.existsSync(file)) return []
    return [{ name, weights: (await Bun.file(file).json()) as Weights, all, rated: report.confidence[name] }]
  }
  const systems = [{ name: "equal", weights: equalWeights, all: report.triage, rated: report.confidence.triage }, ...(await extra("learned")), ...(await extra("combined"))]
  const random = new Map(report.random.lines_to_first_bug_per_task.map((item) => [item.task, item]))
  const confidence = new Map((report.confidence.confidence?.lines_to_first_bug_per_task ?? []).map((item) => [item.task, item]))
  const ratedConfidence = report.confidence.confidence?.lines_to_first_bug_per_task ?? []

  const result = {
    learned_in_sample: report.learned_in_sample,
    per_task: report.triage.lines_to_first_bug_per_task.map((item) => ({
      task: item.task,
      ...Object.fromEntries(
        systems.map((system) => {
          const row = system.all.lines_to_first_bug_per_task.find((entry) => entry.task === item.task)!
          return [system.name, { lines: row.share, hunks: row.hunk_share }]
        }),
      ),
      random: { lines: random.get(item.task)!.share, hunks: random.get(item.task)!.hunk_share },
      confidence: confidence.has(item.task) ? { lines: confidence.get(item.task)!.share, hunks: confidence.get(item.task)!.hunk_share } : null,
    })),
    systems: await Promise.all(
      systems.map(async (system) => {
        const own = system.all.lines_to_first_bug_per_task
        const rated = system.rated?.lines_to_first_bug_per_task ?? []
        return {
          name: system.name,
          against_random: { lines: compare(own, report.random.lines_to_first_bug_per_task), hunks: compare(own, report.random.lines_to_first_bug_per_task, "hunk_share") },
          against_confidence: { lines: compare(rated, ratedConfidence), hunks: compare(rated, ratedConfidence, "hunk_share") },
          bootstrap: { against_random: bootstrap(own, report.random.lines_to_first_bug_per_task), against_confidence: bootstrap(rated, ratedConfidence) },
          worst_against_random: await worstCases(studyDir, own, random, system.weights),
        }
      }),
    ),
  }
  const out = path.join(studyDir, "results", "evaluation", `${split}-descriptive.json`)
  fs.writeFileSync(out, JSON.stringify(result, null, 2) + "\n")

  const percent = (value: number | undefined) => (value === undefined ? "–" : `${(value * 100).toFixed(1)}%`)
  const columns = [...systems.map((system) => system.name), "random", "confidence"]
  console.log(`| task | ${columns.map((name) => `${name} lines | ${name} hunks`).join(" | ")} |\n|---|${columns.map(() => "---|---|").join("")}`)
  result.per_task.forEach((row) => {
    const cells = columns.map((name) => {
      const cell = (row as Record<string, unknown>)[name] as { lines: number; hunks: number } | null
      return `${percent(cell?.lines)} | ${percent(cell?.hunks)}`
    })
    console.log(`| ${row.task} | ${cells.join(" | ")} |`)
  })
  const counts = (item: ReturnType<typeof compare>) => `better ${item.better}, equal ${item.equal}, worse ${item.worse} (of ${item.tasks})`
  const points = (item: { difference: number; low: number; high: number }) =>
    `${(item.difference * 100).toFixed(1)} pts [${(item.low * 100).toFixed(1)}, ${(item.high * 100).toFixed(1)}]`
  for (const system of result.systems) {
    const label = `${system.name}${system.name !== "equal" && result.learned_in_sample ? " (in-sample)" : ""}`
    console.log(`\n${label} vs random: lines ${counts(system.against_random.lines)}; hunks ${counts(system.against_random.hunks)}`)
    console.log(`${label} vs confidence: lines ${counts(system.against_confidence.lines)}; hunks ${counts(system.against_confidence.hunks)}`)
    for (const [name, item] of Object.entries(system.bootstrap))
      console.log(
        `bootstrap ${label} ${name} (${item.tasks} tasks): lines ${points(item.lines_to_first_bug)}; hunks ${points(item.hunks_to_first_bug)}; recall@20 ${points(item.recall_at_20)}; per hunk ${points(item.recall_at_20_per_hunk)}`,
      )
    for (const item of system.worst_against_random) {
      const hunk = (entry: (typeof item.all)[number]) => `${entry.hunk} (${entry.lines} lines, score ${entry.score.toFixed(2)}, ${entry.fired.join("+") || "no signal"})`
      console.log(`  ${item.task}: ${percent(item.triage)} vs random ${percent(item.random)}`)
      console.log(`    read first${item.first.length > 1 ? ` (tie of ${item.first.length})` : ""}: ${item.first.map(hunk).join("; ")}`)
      console.log(`    buggy: ${item.buggy.map(hunk).join("; ")}`)
    }
  }
  console.log(`→ ${out}`)
}

// The 3 tasks where a system is furthest above random on lines to the first bug, with the hunks it reads first: the
// code group (or a critical hunk) first, then the highest score; ties are broken at random.
async function worstCases(studyDir: string, own: PerTask[], random: Map<string, PerTask>, weights: Weights) {
  return Promise.all(
    own
      .toSorted((a, b) => b.share - random.get(b.task)!.share - (a.share - random.get(a.task)!.share))
      .slice(0, 3)
      .map(async (item) => {
        const input = await loadTask(studyDir, item.task)
        const signals = hunkSignals(input)
        const bugs = new Set((input.labels?.bugs ?? []).filter((bug) => bug.decision !== "reject" && bug.decision !== "missing code").flatMap((bug) => bug.hunks))
        const fired = (id: string) => Object.entries(signals.get(id)!).filter(([, value]) => value === 1).map(([name]) => name)
        const critical = (id: string) => weights.critical.some((name) => signals.get(id)![name] === 1)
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
}
