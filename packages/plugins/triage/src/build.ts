// Builds triage.json for a session: the agent's diff, the session's tool calls, the signals, the review order.
import fs from "fs"
import path from "path"
import { isSourceHunk, parseHunks } from "../../../../study/scripts/diff-hunks.ts"
import { repoNamed, type Repo } from "../../../../study/scripts/repos.ts"
import learned from "../../../../study/weights-learned.json" with { type: "json" }
import preregistered from "../../../../study/weights.json" with { type: "json" }
import { coverageSignals } from "./coverage.ts"
import { agentDiff, displayHunks } from "./diff.ts"
import { rank, type Report } from "./report.ts"
import { sessionInputs, type SessionMessages } from "./session.ts"
import { staticSignals } from "./static.ts"

// The review order uses the learned weights (developer decision 2026-12-01, EVALUATION_PLAN.md Changes); which signals
// are exploratory or reported only still comes from the pre-registered weights.json.
const weights = { critical: learned.critical, weights: learned.weights, reported_only: preregistered.reported_only, exploratory: preregistered.exploratory }

export type TestRule = {
  testRoot: string
  isTestSupport: (file: string) => boolean
  isTestFile: (file: string) => boolean
  // Whether the tests run with bun test, the only runner the coverage signals support (as in the study).
  bunTest: boolean | "detect"
}

// Which files are tests and fixtures. A study repository (option `repo: "knip"`) uses the study's own rule from
// repos.ts; any other project a common convention. Only source hunks are ranked; test and fixture hunks are shown.
export function testRule(repo?: string): TestRule {
  if (repo) return { ...repoNamed(repo), bunTest: repo === "knip" }
  return {
    testRoot: "",
    isTestSupport: (file) => /(^|\/)(test|tests|__tests__|fixtures|__fixtures__)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(file),
    isTestFile: (file) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file),
    bunTest: "detect",
  }
}

export async function buildReport(input: {
  directory: string
  base: string
  session: { id: string; title: string; model: string | null }
  sessions: SessionMessages[]
  rule: TestRule
  // Coverage runs the project's tests three times; off, both coverage signals show as not computed.
  coverage: { shards: number } | false
}): Promise<Report> {
  const diff = await agentDiff(input.directory, input.base)
  const inputs = sessionInputs(input.sessions)
  // isSourceHunk (the study's definition of a source hunk) reads only isTestSupport, which every TestRule has.
  const repo = input.rule as unknown as Repo
  const display = displayHunks(diff.patch)
  const source = parseHunks(diff.patch).filter((hunk) => isSourceHunk(repo, hunk))
  const statics = new Map(
    staticSignals({ root: diff.root, base: diff.commit, hunks: source, task: inputs.task, parts: inputs.parts }).map((item) => [item.id, item]),
  )
  const bunTest = input.rule.bunTest === "detect" ? usesBunTest(path.join(diff.root, input.rule.testRoot)) : input.rule.bunTest
  const coverage =
    input.coverage && bunTest
      ? await coverageSignals({ root: diff.root, base: diff.commit, patch: diff.patch, hunks: source, shellCalls: inputs.shellCalls, rule: input.rule, shards: input.coverage.shards })
      : undefined
  const covered = new Map((coverage?.hunks ?? []).map((item) => [`${item.file}#${item.index}`, item]))
  const unranked = display
    .filter((hunk) => isSourceHunk(repo, hunk))
    .map(({ added_lines, ...hunk }) => {
      const found = statics.get(hunk.id)!
      const lines = covered.get(hunk.id)
      const measured = lines && !lines.no_data ? lines : undefined
      return {
        ...hunk,
        signals: {
          ungrounded_identifier: found.ungrounded_identifier as 0 | 1,
          not_executed: measured ? (measured.not_executed as 0 | 1) : null,
          only_agent_tests: measured ? (measured.only_agent_tests as 0 | 1) : null,
          out_of_scope: found.out_of_scope as 0 | 1,
        },
        coverage: measured ? { executable_added_lines: measured.executable_added_lines, file_loaded: measured.file_loaded, lines: measured.lines } : null,
        identifiers: found.identifiers,
        scope_reason: found.scope_reason,
      }
    })
  const failed = coverage ? Object.entries(coverage.shard_exit_codes).filter(([, exits]) => exits.some((exit) => exit !== 0)) : []
  return {
    version: 1,
    generated_at: new Date().toISOString(),
    session: { ...input.session, compacted: inputs.compacted },
    project: { directory: diff.root, base: diff.commit },
    task: inputs.task,
    weights,
    computed: { ungrounded_identifier: true, not_executed: !!coverage, only_agent_tests: !!coverage, out_of_scope: true },
    warnings: [
      ...(inputs.compacted
        ? [
            "The session was compacted. Tool outputs before the last compaction are missing: names the agent saw there can show as ungrounded, and test runs there are not counted.",
          ]
        : []),
      ...(coverage
        ? []
        : [
            input.coverage
              ? "Coverage signals (not executed, only the agent's tests) need a project whose tests run with bun test; they are not computed here."
              : "Coverage signals (not executed, only the agent's tests) were turned off for this run.",
          ]),
      ...(failed.length
        ? [`Some test runs exited with failures (${failed.map(([label]) => label.replaceAll("_", " ")).join(", ")}): coverage counts the lines that ran.`]
        : []),
    ],
    tests: coverage
      ? {
          ran: coverage.tests_the_agent_ran,
          agent_files: coverage.agent_test_files,
          existing_files: coverage.existing_test_files,
          duration_s: coverage.duration_s,
        }
      : null,
    source: rank(unranked, weights),
    support: display
      .filter((hunk) => !isSourceHunk(repo, hunk))
      .map(({ added_lines, ...hunk }) => ({ ...hunk, role: input.rule.isTestFile(hunk.file) ? ("test" as const) : ("fixture" as const) })),
  }
}

// The project's test script runs bun test (package.json at the test root), or its bunfig.toml configures bun test.
function usesBunTest(dir: string) {
  const bunfig = path.join(dir, "bunfig.toml")
  if (fs.existsSync(bunfig) && /^\[test\]/m.test(fs.readFileSync(bunfig, "utf8"))) return true
  const manifest = path.join(dir, "package.json")
  if (!fs.existsSync(manifest)) return false
  const scripts: Record<string, string> = JSON.parse(fs.readFileSync(manifest, "utf8")).scripts ?? {}
  return /\bbun test\b/.test(scripts.test ?? "")
}
