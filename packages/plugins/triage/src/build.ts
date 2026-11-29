// Builds triage.json for a session: the agent's diff, the session's tool calls, the signals, the review order.
import { isSourceHunk, parseHunks } from "../../../../study/scripts/diff-hunks.ts"
import { repoNamed, type Repo } from "../../../../study/scripts/repos.ts"
import weights from "../../../../study/weights.json" with { type: "json" }
import { agentDiff, displayHunks } from "./diff.ts"
import { rank, type Report } from "./report.ts"
import { sessionInputs, type SessionMessages } from "./session.ts"
import { staticSignals } from "./static.ts"

export type TestRule = {
  testRoot: string
  isTestSupport: (file: string) => boolean
  isTestFile: (file: string) => boolean
}

// Which files are tests and fixtures. A study repository (option `repo: "knip"`) uses the study's own rule from
// repos.ts; any other project a common convention. Only source hunks are ranked; test and fixture hunks are shown.
export function testRule(repo?: string): TestRule {
  if (repo) return repoNamed(repo)
  return {
    testRoot: "",
    isTestSupport: (file) => /(^|\/)(test|tests|__tests__|fixtures|__fixtures__)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(file),
    isTestFile: (file) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file),
  }
}

export async function buildReport(input: {
  directory: string
  base: string
  session: { id: string; title: string; model: string | null }
  sessions: SessionMessages[]
  rule: TestRule
}): Promise<Report> {
  const diff = await agentDiff(input.directory, input.base)
  const inputs = sessionInputs(input.sessions)
  // isSourceHunk (the study's definition of a source hunk) reads only isTestSupport, which every TestRule has.
  const repo = input.rule as Repo
  const display = displayHunks(diff.patch)
  const source = parseHunks(diff.patch).filter((hunk) => isSourceHunk(repo, hunk))
  const statics = new Map(
    staticSignals({ root: diff.root, base: diff.commit, hunks: source, task: inputs.task, parts: inputs.parts }).map((item) => [item.id, item]),
  )
  const unranked = display
    .filter((hunk) => isSourceHunk(repo, hunk))
    .map(({ added_lines, ...hunk }) => {
      const found = statics.get(hunk.id)!
      return {
        ...hunk,
        signals: {
          ungrounded_identifier: found.ungrounded_identifier as 0 | 1,
          not_executed: null,
          only_agent_tests: null,
          out_of_scope: found.out_of_scope as 0 | 1,
        },
        coverage: null,
        identifiers: found.identifiers,
        scope_reason: found.scope_reason,
      }
    })
  return {
    version: 1,
    generated_at: new Date().toISOString(),
    session: { ...input.session, compacted: inputs.compacted },
    project: { directory: diff.root, base: diff.commit },
    task: inputs.task,
    weights,
    computed: { ungrounded_identifier: true, not_executed: false, only_agent_tests: false, out_of_scope: true },
    warnings: [
      ...(inputs.compacted
        ? [
            "The session was compacted. Tool outputs before the last compaction are missing: names the agent saw there can show as ungrounded, and test runs there are not counted.",
          ]
        : []),
      "Coverage signals (not executed, only the agent's tests) are not computed in this build yet.",
    ],
    tests: null,
    source: rank(unranked, weights),
    support: display
      .filter((hunk) => !isSourceHunk(repo, hunk))
      .map(({ added_lines, ...hunk }) => ({ ...hunk, role: input.rule.isTestFile(hunk.file) ? ("test" as const) : ("fixture" as const) })),
  }
}
