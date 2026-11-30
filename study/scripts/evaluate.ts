// End-to-end evaluation (EVALUATION_PLAN.md and its Changes): signals per source hunk, the primary metric, the
// secondary metrics, the random and confidence baselines, the ablation, critical-flag counts and resolved rates.
// Usage: bun study/scripts/evaluate.ts [--split development|holdout|large] [--signals none|eligible|all] [--out <file>]
//   --signals computes missing signal files (static-signals.ts, coverage-signals.ts) first: "eligible" for the tasks
//   that can enter the primary metric, "all" for every complete run. A failed run with at least 2 source hunks is
//   only touched when its labels are committed (labels first, Changes 2026-11-29).
// Rules applied here:
// - Incomplete runs (run-status.ts) are excluded and counted with their reason (Changes 2026-11-30).
// - Resolved runs have no bug. A failed run with at least 2 source hunks needs a reviewed label file in
//   study/labels/final/; only accepted bugs count (decision forms: counts() below). Failed runs with one source hunk
//   are not labeled.
// - /triage: riskScore over weights.json, ordered within review groups where a critical hunk joins the code group.
//   Baselines: random (constant score) and the model's confidence (lowest first), grouped by file type only.
// - Confidence: an eligible task without a valid rating for every hunk is left out of the confidence baseline only
//   (developer decision 2026-11-30); /triage and random keep it in the main result. The three methods are also
//   compared on the subset of eligible tasks that have ratings.
// - Ablation: /triage without each signal in turn, and without review groups (recomputed, no new runs).
// - Recall is reported per bug (pre-registered) and per buggy hunk (Changes 2026-11-30), for every method.
import fs from "fs"
import path from "path"
import { parseArgs } from "util"
import { isSourceHunk, parseHunks } from "./diff-hunks"
import { evaluate, reviewGroup, riskScore, SEED, TIE_BREAKS, type Group, type Score, type Task } from "./metrics"
import { repoNamed } from "./repos"
import { isComplete, runEndReason } from "./run-status"

export type Weights = { critical: string[]; weights: Record<string, number> }
export type Bug = { id: string; hunks: string[]; missing_code: boolean; decision?: string }
export type StaticHunk = { file: string; index: number; ungrounded_identifier: number; out_of_scope: number; targets: { name: string; kind: string; status: string }[] }
export type CoverageHunk = { file: string; index: number; not_executed: number; only_agent_tests: number }
export type TaskInput = {
  task: string
  subject: string
  end_reason: string
  resolved: boolean
  // Source hunks: id "file#index", changed lines = added + removed.
  hunks: { id: string; file: string; lines: number }[]
  labels?: { bugs: Bug[] }
  signals?: { static: { hunks: StaticHunk[] }; coverage: { hunks: CoverageHunk[] } }
  confidence?: Record<string, number>
}

// "Add X plugin" tasks (developer request 2026-11-29): the subject adds one or more plugins.
export function isAddPlugin(subject: string) {
  return /^(feat:\s*)?add\b.*\bplugins?\b/i.test(subject)
}

// systems.learned (weights-learned.json, Changes 2026-11-30) and systems.combined (weights-combined.json, the learned
// rule plus low_confidence): further systems with their own weights and no critical flag, reported next to the
// pre-registered one, overall and on the tasks with confidence ratings.
export function studyReport(
  inputs: TaskInput[],
  weights: Weights,
  tieBreaks = TIE_BREAKS,
  seed = SEED,
  systems: { learned?: Weights; combined?: Weights } = {},
) {
  const complete = inputs.filter((input) => isComplete(input.end_reason))
  const tasks = complete.map((input) => metricTask(input))
  const eligible = new Set(tasks.filter((task) => task.hunks.length >= 2 && task.hunks.some((hunk) => hunk.bugs.length)).map((task) => task.task))
  const signals = new Map(
    complete.filter((input) => input.signals).map((input) => [input.task, hunkSignals(input)] as const),
  )
  const lacking = [...eligible].filter((task) => !signals.has(task))
  if (lacking.length) throw new Error(`no signals for eligible tasks: ${lacking.join(", ")}`)

  const signalsOf = (task: string, id: string) => signals.get(task)!.get(id)!
  const triage = (model: Weights) => ({
    score: ((task, hunk) => riskScore(signalsOf(task, hunk.id), model)) satisfies Score,
    group: ((task, hunk) => reviewGroup(hunk.file ?? "", model.critical.some((name) => signalsOf(task, hunk.id)[name] === 1))) satisfies Group,
  })
  // evaluate() orders only the eligible tasks and counts the others.
  const run = (score: Score, group?: Group | false) => evaluate(tasks, score, tieBreaks, seed, group)
  const full = triage(weights)
  const confidence = new Map(complete.map((input) => [input.task, input.confidence] as const))
  const hasRatings = (task: Task) => task.hunks.every((hunk) => typeof confidence.get(task.task)?.[hunk.id] === "number")
  const rated = tasks.filter((task) => eligible.has(task.task) && hasRatings(task))
  const onRated = (score: Score, group?: Group) => evaluate(rated, score, tieBreaks, seed, group)
  const names = [...weights.critical, ...Object.keys(weights.weights)]
  const second = systems.learned ? triage(systems.learned) : undefined
  const third = systems.combined ? triage(systems.combined) : undefined
  // Firing counts for every signal hunkSignals gives, low_confidence included (learn-weights.ts needs them).
  const counted = [...new Set([...signals.values()].flatMap((byHunk) => [...byHunk.values()].flatMap((item) => Object.keys(item))))]

  return {
    runs: inputs.length,
    excluded_incomplete: inputs.filter((input) => !isComplete(input.end_reason)).map((input) => ({ task: input.task, reason: input.end_reason })),
    resolved: resolvedRates(complete),
    triage: run(full.score, full.group),
    ...(second ? { learned: run(second.score, second.group) } : {}),
    ...(third ? { combined: run(third.score, third.group) } : {}),
    random: run(() => 0),
    confidence: {
      missing: tasks.filter((task) => eligible.has(task.task) && !hasRatings(task)).map((task) => task.task),
      rated: rated.length,
      ...(rated.length
        ? {
            triage: onRated(full.score, full.group),
            ...(second ? { learned: onRated(second.score, second.group) } : {}),
            ...(third ? { combined: onRated(third.score, third.group) } : {}),
            random: onRated(() => 0),
            confidence: onRated((task, hunk) => -confidence.get(task)![hunk.id]!),
          }
        : {}),
    },
    // Keyed "without_<signal>" for each signal in weights.json, and "without_review_groups".
    ablation: {
      ...Object.fromEntries(
        names.map((name) => {
          const reduced = triage({
            critical: weights.critical.filter((item) => item !== name),
            weights: Object.fromEntries(Object.entries(weights.weights).filter(([key]) => key !== name)),
          })
          return [`without_${name}`, run(reduced.score, reduced.group)]
        }),
      ),
      without_review_groups: run(full.score, false),
    } as Record<string, ReturnType<typeof evaluate>> & { without_review_groups: ReturnType<typeof evaluate> },
    signals: signalStats(tasks, signals, counted, eligible),
    critical: criticalCounts(complete),
  }
}

// The task's hunks with the accepted bugs each holds; checks that the labels exist and point at real hunks.
function metricTask(input: TaskInput): Task {
  if (input.resolved) return { task: input.task, missing_code: 0, hunks: input.hunks.map((hunk) => ({ ...hunk, bugs: [] })) }
  if (!input.labels) {
    if (input.hunks.length >= 2) throw new Error(`${input.task}: failed with ${input.hunks.length} source hunks but has no labels in labels/final`)
    return { task: input.task, missing_code: 0, hunks: input.hunks.map((hunk) => ({ ...hunk, bugs: [] })) }
  }
  const undecided = input.labels.bugs.filter((bug) => !counts(bug) && bug.decision !== "reject")
  if (undecided.length) throw new Error(`${input.task}: bugs without an accept/reject decision: ${undecided.map((bug) => bug.id).join(", ")}`)
  const unmarked = input.labels.bugs.filter((bug) => bug.decision === "missing code" && (!bug.missing_code || bug.hunks.length))
  if (unmarked.length) throw new Error(`${input.task}: "missing code" bugs must have missing_code and no hunks: ${unmarked.map((bug) => bug.id).join(", ")}`)
  const accepted = input.labels.bugs.filter(counts)
  const ids = new Set(input.hunks.map((hunk) => hunk.id))
  const unknown = accepted.flatMap((bug) => bug.hunks).filter((id) => !ids.has(id))
  if (unknown.length) throw new Error(`${input.task}: labels name hunks that are not source hunks: ${unknown.join(", ")}`)
  return {
    task: input.task,
    missing_code: accepted.filter((bug) => bug.missing_code || !bug.hunks.length).length,
    hunks: input.hunks.map((hunk) => ({ ...hunk, bugs: accepted.filter((bug) => bug.hunks.includes(hunk.id)).map((bug) => `${input.task}/${bug.id}`) })),
  }
}

// The reviewed decision forms in labels/final: "accept" with an optional note ("accept (split)"), "move to <hunk>"
// (the bug's hunks already name the target), and "missing code". "reject" drops the bug.
function counts(bug: Bug) {
  return bug.decision === "missing code" || /^(accept|move to)\b/.test(bug.decision ?? "")
}

// 0 or 1 per signal and hunk. A hunk coverage-signals.ts does not list (no executable lines, e.g. docs) has 0: no data.
// low_confidence is used only by the combined system (lowConfidence below).
export function hunkSignals(input: TaskInput) {
  const byId = <T extends { file: string; index: number }>(hunks: T[]) => new Map(hunks.map((hunk) => [`${hunk.file}#${hunk.index}`, hunk]))
  const staticHunks = byId(input.signals!.static.hunks)
  const coverageHunks = byId(input.signals!.coverage.hunks)
  const low = lowConfidence(input.confidence, input.hunks.map((hunk) => hunk.id))
  return new Map(
    input.hunks.map((hunk) => {
      const found = staticHunks.get(hunk.id)
      if (!found) throw new Error(`${input.task}: ${hunk.id} has no static signals`)
      const coverage = coverageHunks.get(hunk.id)
      return [
        hunk.id,
        {
          ungrounded_identifier: found.ungrounded_identifier,
          out_of_scope: found.out_of_scope,
          not_executed: coverage?.not_executed ?? 0,
          only_agent_tests: coverage?.only_agent_tests ?? 0,
          low_confidence: low.get(hunk.id) ?? 0,
        } as Record<string, number>,
      ] as const
    }),
  )
}

// low_confidence (developer decision 2026-11-30): 1 if the hunk's confidence rating is below the median rating of its
// task's source hunks. All ratings equal gives 0 everywhere (none is below the median); a task without a rating for
// every hunk gives 0.
export function lowConfidence(ratings: Record<string, number> | undefined, ids: string[]) {
  const values = ids.map((id) => ratings?.[id]).filter((value) => typeof value === "number")
  if (!ids.length || values.length !== ids.length) return new Map<string, number>()
  const sorted = values.toSorted((a, b) => a - b)
  const middle = sorted.length / 2
  const median = sorted.length % 2 ? sorted[Math.floor(middle)]! : (sorted[middle - 1]! + sorted[middle]!) / 2
  return new Map(ids.map((id) => [id, ratings![id]! < median ? 1 : 0]))
}

function resolvedRates(complete: TaskInput[]) {
  const rate = (list: TaskInput[]) => ({ runs: list.length, resolved: list.filter((input) => input.resolved).length })
  const plugin = complete.filter((input) => isAddPlugin(input.subject))
  return {
    all: rate(complete),
    add_plugin: { ...rate(plugin), tasks: plugin.map((input) => input.task) },
    other: rate(complete.filter((input) => !isAddPlugin(input.subject))),
  }
}

// How often each signal fires on source hunks (every task with signals), and on buggy and clean hunks of the
// eligible tasks.
function signalStats(tasks: Task[], signals: Map<string, Map<string, Record<string, number>>>, names: string[], eligible: Set<string>) {
  const hunks = tasks.filter((task) => signals.has(task.task)).flatMap((task) => task.hunks.map((hunk) => ({ task: task.task, hunk })))
  const fired = (list: typeof hunks, name: string) => list.filter((item) => signals.get(item.task)!.get(item.hunk.id)![name] === 1).length
  const labeled = hunks.filter((item) => eligible.has(item.task))
  const buggy = labeled.filter((item) => item.hunk.bugs.length)
  const clean = labeled.filter((item) => !item.hunk.bugs.length)
  return {
    tasks: new Set(hunks.map((item) => item.task)).size,
    hunks: hunks.length,
    eligible_buggy_hunks: buggy.length,
    eligible_clean_hunks: clean.length,
    per_signal: Object.fromEntries(names.map((name) => [name, { fired: fired(hunks, name), on_buggy: fired(buggy, name), on_clean: fired(clean, name) }])),
  }
}

// Critical flags: source hunks with an ungrounded identifier, and the kinds of the ungrounded names ("key" =
// object-literal or config key, "property" = property access, "env", "string").
function criticalCounts(complete: TaskInput[]) {
  const flagged = complete.flatMap((input) =>
    (input.signals?.static.hunks ?? [])
      .filter((hunk) => hunk.ungrounded_identifier === 1)
      .map((hunk) => ({ task: input.task, id: `${hunk.file}#${hunk.index}`, ungrounded: hunk.targets.filter((target) => target.status === "ungrounded") })),
  )
  const kinds = flagged.flatMap((item) => item.ungrounded.map((target) => target.kind))
  return {
    tasks_with_signals: complete.filter((input) => input.signals).length,
    flagged_hunks: flagged.length,
    flagged_only_by_keys: flagged.filter((item) => item.ungrounded.every((target) => target.kind === "key")).length,
    ungrounded_names_by_kind: Object.fromEntries([...new Set(kinds)].map((kind) => [kind, kinds.filter((item) => item === kind).length])),
    hunks: flagged.map((item) => ({ task: item.task, hunk: item.id, names: item.ungrounded.map((target) => `${target.name} (${target.kind})`) })),
  }
}

if (import.meta.main) await main()

async function main() {
  const studyDir = path.join(import.meta.dir, "..")
  const args = parseArgs({
    options: {
      split: { type: "string", default: "development" },
      signals: { type: "string", default: "none" },
      out: { type: "string" },
    },
  }).values
  if (!["development", "holdout", "large"].includes(args.split!)) throw new Error("--split is development, holdout or large")
  if (!["none", "eligible", "all"].includes(args.signals!)) throw new Error("--signals is none, eligible or all")
  const split: Record<string, { repo: string; commit: string }[]> = await Bun.file(path.join(studyDir, "tasks", "holdout.json")).json()
  const names = split[args.split!]!.map((item) => `${item.repo}-${item.commit.slice(0, 8)}`)
  if (args.signals !== "none") computeSignals(studyDir, names, args.signals as "eligible" | "all")
  const inputs = await Promise.all(names.map((task) => loadTask(studyDir, task)))
  const weights: Weights = await Bun.file(path.join(studyDir, "weights.json")).json()
  const optional = async (file: string): Promise<Weights | undefined> => (fs.existsSync(path.join(studyDir, file)) ? Bun.file(path.join(studyDir, file)).json() : undefined)
  const systems = { learned: await optional("weights-learned.json"), combined: await optional("weights-combined.json") }
  // The learned and combined weights come from the development tasks, so their development results are in-sample.
  const report = { ...studyReport(inputs, weights, TIE_BREAKS, SEED, systems), learned_in_sample: args.split === "development" }
  const out = path.resolve(args.out ?? path.join(studyDir, "results", "evaluation", `${args.split}.json`))
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + "\n")
  printSummary(report)
  console.log(`→ ${out}`)
}

export async function loadTask(studyDir: string, task: string): Promise<TaskInput> {
  const runDir = path.join(studyDir, "runs", task)
  const meta: { repo: string; commit: string } = await Bun.file(path.join(runDir, "meta.json")).json()
  const repo = repoNamed(meta.repo)
  const candidates: { commit: string; task_text: { subject: string } }[] = await Bun.file(path.join(studyDir, "tasks", "candidates.json")).json()
  const hidden: { resolved: boolean } = await Bun.file(path.join(studyDir, "results", "hidden-tests", `${task}.json`)).json()
  const hunks = parseHunks(fs.readFileSync(path.join(runDir, "diff.patch"), "utf8"))
    .filter((hunk) => isSourceHunk(repo, hunk))
    .map((hunk) => ({ id: `${hunk.file}#${hunk.index}`, file: hunk.file, lines: hunk.added + hunk.removed }))
  const optional = (file: string) => (fs.existsSync(file) ? Bun.file(file).json() : undefined)
  const signalsDir = path.join(studyDir, "results", "signals", task)
  const [labels, staticSignals, coverage, confidence] = await Promise.all([
    optional(path.join(studyDir, "labels", "final", `${task}.json`)),
    optional(path.join(signalsDir, "static.json")),
    optional(path.join(signalsDir, "coverage.json")),
    optional(path.join(studyDir, "results", "confidence", `${task}.json`)),
  ])
  return {
    task,
    subject: candidates.find((item) => item.commit === meta.commit)!.task_text.subject,
    end_reason: runEndReason(runDir),
    resolved: hidden.resolved,
    hunks,
    labels,
    signals: staticSignals && coverage ? { static: staticSignals, coverage } : undefined,
    confidence: confidence?.hunks,
  }
}

// Runs the signal scripts for tasks without signal files. A failed run with at least 2 source hunks is labeled, so
// its label file must be committed and unchanged first.
function computeSignals(studyDir: string, names: string[], scope: "eligible" | "all") {
  names.forEach((task) => {
    const runDir = path.join(studyDir, "runs", task)
    if (!isComplete(runEndReason(runDir))) return
    const meta: { repo: string } = JSON.parse(fs.readFileSync(path.join(runDir, "meta.json"), "utf8"))
    const sourceHunks = parseHunks(fs.readFileSync(path.join(runDir, "diff.patch"), "utf8")).filter((hunk) => isSourceHunk(repoNamed(meta.repo), hunk)).length
    const resolved = JSON.parse(fs.readFileSync(path.join(studyDir, "results", "hidden-tests", `${task}.json`), "utf8")).resolved
    if (scope === "eligible" && (resolved || sourceHunks < 2)) return
    if (!resolved && sourceHunks >= 2) requireCommittedLabels(studyDir, task)
    const signalsDir = path.join(studyDir, "results", "signals", task)
    for (const script of ["static-signals.ts", "coverage-signals.ts"]) {
      if (fs.existsSync(path.join(signalsDir, script.replace("-signals.ts", ".json")))) continue
      console.log(`${task}: ${script}`)
      const child = Bun.spawnSync(["bun", path.join(studyDir, "scripts", script), "--run", runDir], { stdout: "inherit", stderr: "inherit" })
      if (child.exitCode !== 0) throw new Error(`${task}: ${script} exited ${child.exitCode}`)
    }
  })
}

export function requireCommittedLabels(studyDir: string, task: string) {
  const file = path.join("labels", "final", `${task}.json`)
  const tracked = Bun.spawnSync(["git", "ls-files", "--error-unmatch", file], { cwd: studyDir, stdout: "ignore", stderr: "ignore" }).exitCode === 0
  const changed = Bun.spawnSync(["git", "status", "--porcelain", "--", file], { cwd: studyDir, stdout: "pipe" }).stdout.toString().trim()
  if (!tracked || changed) throw new Error(`${task}: labels/final/${task}.json must be committed before signals are computed`)
}

function printSummary(report: ReturnType<typeof studyReport> & { learned_in_sample?: boolean }) {
  const percent = (value: number) => `${(value * 100).toFixed(1)}%`
  const line = (name: string, result: ReturnType<typeof evaluate>) =>
    console.log(
      `${name.padEnd(36)} lines to first bug ${percent(result.lines_to_first_bug)}  hunks ${percent(result.hunks_to_first_bug)}  recall@20 per bug ${percent(result.recall_at_20)}, per buggy hunk ${percent(result.recall_at_20_per_hunk)}  first hunk buggy ${percent(result.first_hunk_buggy)}`,
    )
  console.log(`${report.runs} runs, ${report.excluded_incomplete.length} incomplete: ${report.excluded_incomplete.map((item) => `${item.task} (${item.reason})`).join(", ")}`)
  const rate = (item: { runs: number; resolved: number }) => `${item.resolved}/${item.runs}`
  console.log(`resolved: all ${rate(report.resolved.all)}, "Add X plugin" ${rate(report.resolved.add_plugin)}, other ${rate(report.resolved.other)}`)
  console.log(`eligible tasks ${report.triage.eligible}; excluded: ${JSON.stringify(report.triage.excluded)}; missing-code bugs ${report.triage.missing_code_bugs}`)
  line("/triage", report.triage)
  if (report.learned) line(`/triage learned${report.learned_in_sample ? " (in-sample)" : ""}`, report.learned)
  if (report.combined) line(`/triage combined${report.learned_in_sample ? " (in-sample)" : ""}`, report.combined)
  line("random", report.random)
  const rated = report.confidence
  console.log(`confidence: ${rated.rated} eligible tasks rated; left out of the confidence baseline: ${rated.missing.join(", ") || "none"}`)
  if (rated.triage && rated.random && rated.confidence) {
    line("  /triage (rated tasks)", rated.triage)
    if (rated.learned) line("  /triage learned (rated tasks)", rated.learned)
    if (rated.combined) line("  /triage combined (rated tasks)", rated.combined)
    line("  random (rated tasks)", rated.random)
    line("  confidence (rated tasks)", rated.confidence)
  }
  for (const [name, result] of Object.entries(report.ablation)) line(name, result)
  console.log(`critical: ${report.critical.flagged_hunks} flagged hunks (${report.critical.flagged_only_by_keys} only by keys), names by kind ${JSON.stringify(report.critical.ungrounded_names_by_kind)}`)
}
