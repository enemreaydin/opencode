// Matching check: does /triage compute the same signals as the study's scripts for the same run?
// Usage: bun run script/match-study.ts --run <study run dir> --project <dir> --study <signals dir> [--out triage.json]
// <dir> is the project to replay in: the run's parent commit with its diff.patch applied and not committed, deps
// installed. The report is built as /triage builds it (buildReport, knip rule, coverage on, base HEAD) from the run's
// saved session. The agent worked in another folder (meta.json workspace.during_run) and some commands name it, for
// example `cd <that folder>/packages/knip && bun test`, so that path is rewritten to <dir> first; otherwise the tests
// the agent ran resolve outside the project. Live /triage needs no rewrite: the agent works in the project.
// Compares, per source hunk: the four signals, the out-of-scope reason, every target name with its grounding, the
// executable added lines with their hit counts in the three runs, and the test runs found in the session. Prints
// every difference and exits 1 if there is any. Nothing is adjusted to make the two agree.
import path from "path"
import { parseArgs } from "util"
import { buildReport, testRule } from "../src/build.ts"
import { decodeReport } from "../src/report.ts"
import type { Message } from "../src/session.ts"

type CoverageHunk = {
  file: string
  index: number
  no_data: boolean
  executable_added_lines: number
  not_executed: number
  only_agent_tests: number
  lines: { line: number; existing: number; agent_tests: number; agent_ran: number }[]
}
type StaticHunk = {
  file: string
  index: number
  ungrounded_identifier: number
  out_of_scope: number
  out_of_scope_reason: string
  targets: { name: string; line: number; kind: string; status: string }[]
}

const args = parseArgs({ options: { run: { type: "string" }, project: { type: "string" }, study: { type: "string" }, out: { type: "string" } } }).values
if (!args.run || !args.project || !args.study)
  throw new Error("usage: bun run script/match-study.ts --run <study run dir> --project <dir> --study <signals dir> [--out triage.json]")
const runDir = path.resolve(args.run)
const project = path.resolve(args.project)
const studyDir = path.resolve(args.study)

const meta: { repo: string; workspace: { during_run: string } } = await Bun.file(path.join(runDir, "meta.json")).json()
const saved = await Bun.file(path.join(runDir, "session.json")).text()
const rewritten = saved.split(meta.workspace.during_run).length - 1
console.log(`rewrote ${rewritten} occurrences of ${meta.workspace.during_run} to ${project}`)
const exported: { info: { id: string; title?: string }; messages: Message[] }[] = JSON.parse(saved.replaceAll(meta.workspace.during_run, project))
const report = decodeReport(
  await buildReport({
    directory: project,
    base: "HEAD",
    session: { id: exported[0].info.id, title: exported[0].info.title ?? exported[0].info.id, model: null },
    sessions: exported.map((session) => ({ id: session.info.id, messages: session.messages })),
    rule: testRule(meta.repo),
    coverage: { shards: 6 },
  }),
)
if (args.out) await Bun.write(path.resolve(args.out), JSON.stringify(report, null, 2) + "\n")

const coverage: { tests_the_agent_ran: { command: string; cwd: string; files: string[] }[]; hunks: CoverageHunk[] } = await Bun.file(
  path.join(studyDir, "coverage.json"),
).json()
const statics: { hunks: StaticHunk[] } = await Bun.file(path.join(studyDir, "static.json")).json()

const differences: string[] = []
const same = (what: string, ours: unknown, theirs: unknown) => {
  if (JSON.stringify(ours) !== JSON.stringify(theirs)) differences.push(`${what}: /triage ${JSON.stringify(ours)} vs study ${JSON.stringify(theirs)}`)
}
const id = (hunk: { file: string; index: number }) => `${hunk.file}#${hunk.index}`
const ours = new Map(report.source.map((hunk) => [hunk.id, hunk]))

same("source hunks (static)", [...ours.keys()].toSorted(), statics.hunks.map(id).toSorted())
same("source hunks (coverage)", [...ours.keys()].toSorted(), coverage.hunks.map(id).toSorted())
same(
  "tests the agent ran",
  report.tests?.ran.map((item) => ({ command: item.command, files: item.files })),
  coverage.tests_the_agent_ran.map((item) => ({ command: item.command, files: item.files })),
)

for (const theirs of statics.hunks) {
  const hunk = ours.get(id(theirs))
  if (!hunk) continue
  same(`${id(theirs)} ungrounded_identifier`, hunk.signals.ungrounded_identifier, theirs.ungrounded_identifier)
  same(`${id(theirs)} out_of_scope`, hunk.signals.out_of_scope, theirs.out_of_scope)
  same(`${id(theirs)} out_of_scope reason`, hunk.scope_reason, theirs.out_of_scope_reason)
  same(`${id(theirs)} targets`, hunk.identifiers, theirs.targets)
}

for (const theirs of coverage.hunks) {
  const hunk = ours.get(id(theirs))
  if (!hunk) continue
  same(`${id(theirs)} not_executed`, hunk.signals.not_executed, theirs.no_data ? null : theirs.not_executed)
  same(`${id(theirs)} only_agent_tests`, hunk.signals.only_agent_tests, theirs.no_data ? null : theirs.only_agent_tests)
  same(`${id(theirs)} executable added lines`, hunk.coverage?.executable_added_lines ?? 0, theirs.executable_added_lines)
  same(`${id(theirs)} line hits`, hunk.coverage?.lines ?? [], theirs.no_data ? [] : theirs.lines)
}

console.log(`${report.source.length} source hunks compared with ${studyDir}`)
for (const line of differences) console.log(`  DIFF ${line}`)
console.log(differences.length ? `${differences.length} differences` : "no differences")
if (differences.length) process.exit(1)
