// triage.json: everything the thermal view shows, written by /triage and read by view/view.js. The page only renders;
// signals, score, rank and level are decided here and in study/scripts (signal definitions: CLAUDE.md, weights.json).
import { Schema } from "effect"
import { reviewGroup, riskScore } from "../../../../study/scripts/metrics.ts"

export const SIGNALS = ["ungrounded_identifier", "not_executed", "only_agent_tests", "out_of_scope"] as const
export type SignalName = (typeof SIGNALS)[number]

// 1 fired, 0 computed and not fired, null no data (for example a hunk with no executable added line).
const Signal = Schema.NullOr(Schema.Literals([0, 1]))

// Colors (developer decision 2026-12-01): a continuous scale from `heat` instead of levels. "fired": at least one
// signal fired (amber to deep red by heat); "none": nothing fired (gray); "nodata": nothing fired and at least one
// scored signal could not be measured (striped gray).
export const Level = Schema.Literals(["fired", "none", "nodata"])
export type Level = typeof Level.Type

const DiffLine = Schema.Struct({
  type: Schema.Literals(["ctx", "add", "del"]),
  old: Schema.NullOr(Schema.Int),
  new: Schema.NullOr(Schema.Int),
  text: Schema.String,
})

const HunkFields = {
  // `<file>#<index>`, the same hunk ids as study/scripts/diff-hunks.ts parseHunks.
  id: Schema.String,
  file: Schema.String,
  index: Schema.Int,
  // The text after the second @@ of the hunk header (the enclosing function, when git finds one).
  context: Schema.String,
  old_start: Schema.Int,
  new_start: Schema.Int,
  added: Schema.Int,
  removed: Schema.Int,
  lines: Schema.Array(DiffLine),
}

export const SourceHunk = Schema.Struct({
  ...HunkFields,
  // metrics.ts reviewGroup (Changes 2026-11-29): 0 code, 1 non-code (Markdown, files under .github/) unless critical.
  // Every code hunk is reviewed before any non-code hunk.
  group: Schema.Literals([0, 1]),
  rank: Schema.Int,
  // How many hunks share this rank (same group and risk score); they are shown in file order.
  tied: Schema.Int,
  // Weighted sum of the non-critical signals that fired; `critical` is kept separate (CLAUDE.md "Scoring").
  score: Schema.Number,
  critical: Schema.Boolean,
  // 0 to 1: the risk score over the highest possible one; the view's color. It follows the review order within a group.
  heat: Schema.Number,
  level: Level,
  signals: Schema.Struct({
    ungrounded_identifier: Signal,
    not_executed: Signal,
    only_agent_tests: Signal,
    out_of_scope: Signal,
  }),
  // Line coverage of the added executable lines (coverage-signals.ts hunkSignals); null when there is none.
  coverage: Schema.NullOr(
    Schema.Struct({
      executable_added_lines: Schema.Int,
      file_loaded: Schema.Boolean,
      lines: Schema.Array(
        Schema.Struct({ line: Schema.Int, existing: Schema.Int, agent_tests: Schema.Int, agent_ran: Schema.Int }),
      ),
    }),
  ),
  // Target names on the added lines and where each was grounded (static-signals.ts grounding).
  identifiers: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      line: Schema.Int,
      kind: Schema.Literals(["string", "property", "key", "env"]),
      status: Schema.String,
    }),
  ),
  scope_reason: Schema.String,
})
export type SourceHunk = typeof SourceHunk.Type

export const SupportHunk = Schema.Struct({ ...HunkFields, role: Schema.Literals(["test", "fixture"]) })
export type SupportHunk = typeof SupportHunk.Type

export const Report = Schema.Struct({
  version: Schema.Literal(1),
  generated_at: Schema.String,
  // Set on hand-made or converted data; the page shows it as a banner so it is never mistaken for a live run.
  sample: Schema.optionalKey(Schema.String),
  session: Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    model: Schema.NullOr(Schema.String),
    // The session was compacted: tool outputs before the last compaction are missing, so names the agent saw there
    // can show as ungrounded and test runs there are not counted (accepted v1 limit, developer decision 2026-11-29).
    compacted: Schema.Boolean,
  }),
  project: Schema.Struct({ directory: Schema.String, base: Schema.String }),
  // The user's messages in the session, the task text for the ungrounded-identifier and out-of-scope signals.
  task: Schema.String,
  weights: Schema.Struct({
    critical: Schema.Array(Schema.String),
    weights: Schema.Record(Schema.String, Schema.Number),
    reported_only: Schema.Array(Schema.String),
    exploratory: Schema.Array(Schema.String),
  }),
  // Whether each signal was computed for this run at all (coverage needs a bun test project).
  computed: Schema.Struct({
    ungrounded_identifier: Schema.Boolean,
    not_executed: Schema.Boolean,
    only_agent_tests: Schema.Boolean,
    out_of_scope: Schema.Boolean,
  }),
  warnings: Schema.Array(Schema.String),
  tests: Schema.NullOr(
    Schema.Struct({
      // coverage-signals.ts testsTheAgentRan; `unclear` says why a run's test files cannot be told from its command, and
      // `stashed` marks a run made while the agent's change was stashed (it tested the base code and counts no file).
      ran: Schema.Array(
        Schema.Struct({
          command: Schema.String,
          cwd: Schema.String,
          files: Schema.Array(Schema.String),
          unclear: Schema.optionalKey(Schema.String),
          stashed: Schema.optionalKey(Schema.Boolean),
        }),
      ),
      agent_files: Schema.Array(Schema.String),
      existing_files: Schema.Int,
      duration_s: Schema.Number,
    }),
  ),
  // Source hunks in review order.
  source: Schema.Array(SourceHunk),
  // The agent's test and fixture hunks: shown, not ranked.
  support: Schema.Array(SupportHunk),
})
export type Report = typeof Report.Type

export const decodeReport = Schema.decodeUnknownSync(Report)

type Weights = Report["weights"]
type Unranked = Omit<SourceHunk, "group" | "rank" | "tied" | "score" | "critical" | "heat" | "level">

// Review order as study/scripts/metrics.ts order: the code group first (reviewGroup), then riskScore (critical first,
// then the weighted sum), highest first. Ties keep file order and share a rank; the evaluation instead averages over
// random tie-breaks.
export function rank(hunks: Unranked[], weights: Weights): SourceHunk[] {
  // riskScore takes mutable arrays; the decoded report's are readonly.
  const scoring = { critical: [...weights.critical], weights: weights.weights }
  // Every signal fired. Without a critical signal (weights-learned.json) this is the sum of the weights.
  const highest = riskScore(Object.fromEntries(SIGNALS.map((name) => [name, 1])), scoring)
  const scored = hunks.map((hunk) => {
    const signals = Object.fromEntries(SIGNALS.map((name) => [name, hunk.signals[name] ?? 0]))
    const critical = weights.critical.some((name) => signals[name] === 1)
    // The weighted sum alone: riskScore with the critical signals cleared.
    const score = riskScore({ ...signals, ...Object.fromEntries(weights.critical.map((name) => [name, 0])) }, scoring)
    const missing = SIGNALS.some((name) => name in weights.weights && hunk.signals[name] === null)
    return { hunk, group: reviewGroup(hunk.file, critical) as 0 | 1, risk: riskScore(signals, scoring), score, critical, missing }
  })
  const before = (a: (typeof scored)[number], b: (typeof scored)[number]) => a.group - b.group || b.risk - a.risk
  return scored
    .toSorted(before)
    .map((item, _, all) => ({
      ...item.hunk,
      group: item.group,
      rank: all.filter((other) => before(other, item) < 0).length + 1,
      tied: all.filter((other) => before(other, item) === 0).length,
      score: item.score,
      critical: item.critical,
      heat: item.risk / highest,
      level: level(item.risk, item.missing),
    }))
}

function level(risk: number, missing: boolean): Level {
  if (risk > 0) return "fired"
  return missing ? "nodata" : "none"
}
