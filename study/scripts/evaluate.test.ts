import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { isAddPlugin, loadTask, lowConfidence, requireCommittedLabels, studyReport, type Bug, type TaskInput } from "./evaluate"
import type { evaluate } from "./metrics"

// Synthetic inputs only: no run, label or signal of the study is read here.
const WEIGHTS = { critical: ["ungrounded_identifier"], weights: { not_executed: 1, only_agent_tests: 1, out_of_scope: 1 } }
type Signals = { u?: number; o?: number; ne?: number; oat?: number; targets?: { name: string; kind: string; status: string }[] }

function input(task: string, subject: string, hunks: [string, number, Signals][], extra: Partial<TaskInput> = {}): TaskInput {
  const split = (id: string) => ({ file: id.split("#")[0]!, index: Number(id.split("#")[1]) })
  return {
    task,
    subject,
    end_reason: "finished",
    resolved: false,
    hunks: hunks.map(([id, lines]) => ({ id, file: split(id).file, lines })),
    signals: {
      static: {
        hunks: hunks.map(([id, , s]) => ({ ...split(id), ungrounded_identifier: s.u ?? 0, out_of_scope: s.o ?? 0, targets: s.targets ?? [] })),
      },
      // Like coverage-signals.ts: Markdown hunks have no coverage entry.
      coverage: {
        hunks: hunks.filter(([id]) => !id.includes(".md")).map(([id, , s]) => ({ ...split(id), not_executed: s.ne ?? 0, only_agent_tests: s.oat ?? 0 })),
      },
    },
    ...extra,
  }
}
type Share = ReturnType<typeof evaluate>["lines_to_first_bug_per_task"][number]
const bug = (id: string, hunks: string[], decision = "accept", missing_code = false): Bug => ({ id, hunks, decision, missing_code })

// A: the bug sits in the only hunk with a signal. E: the bug sits in a Markdown hunk with the critical flag; a code
// hunk has not_executed; one bug is rejected and one is missing code.
const A = input("knip-a", "Add Foo plugin", [["src/a.ts#1", 10, { oat: 1 }], ["src/b.ts#1", 10, {}], ["src/c.ts#1", 10, {}]], {
  labels: { bugs: [bug("b1", ["src/a.ts#1"])] },
})
const B = input("knip-b", "feat: add bar plugins", [["src/b1.ts#1", 4, { u: 1, targets: [{ name: "BAR_TOKEN", kind: "env", status: "ungrounded" }, { name: "barKey", kind: "key", status: "ungrounded" }] }], ["src/b2.ts#1", 4, {}]], {
  resolved: true,
})
const C = input("knip-c", "Fix the Jest plugin", [["src/one.ts#1", 3, {}]], { signals: undefined })
const D = input("knip-d", "Add Baz plugin", [["src/d.ts#1", 3, {}]], { end_reason: "error", signals: undefined })
const E = input("knip-e", "Support the X option", [["README.md#1", 5, { u: 1, targets: [{ name: "x_key", kind: "key", status: "ungrounded" }] }], ["src/x.ts#1", 15, { ne: 1 }]], {
  labels: { bugs: [bug("b1", ["README.md#1"]), bug("b2", ["src/x.ts#1"], "reject"), bug("b3", [], "accept", true)] },
})

describe("studyReport", () => {
  const report = studyReport([A, B, C, D, E], WEIGHTS, 400)

  test("incomplete runs are excluded with their reason; resolved rates split 'Add X plugin' from the rest", () => {
    expect(report.excluded_incomplete).toEqual([{ task: "knip-d", reason: "error" }])
    expect(report.resolved.all).toEqual({ runs: 4, resolved: 1 })
    expect(report.resolved.add_plugin).toEqual({ runs: 2, resolved: 1, tasks: ["knip-a", "knip-b"] })
    expect(report.resolved.other).toEqual({ runs: 2, resolved: 0 })
  })

  test("eligibility, exclusions and missing-code bugs; rejected bugs do not count", () => {
    expect(report.triage.eligible).toBe(2)
    expect(report.triage.excluded).toEqual({ fewer_than_2_hunks: 1, no_labeled_bug_in_diff: 1 })
    expect(report.triage.missing_code_bugs).toBe(1)
  })

  test("/triage reads the signalled hunk first and the critical Markdown hunk with the code hunks", () => {
    // A: 10 of 30 lines; E: the critical README hunk first, 5 of 20 lines.
    const [a, e] = report.triage.lines_to_first_bug_per_task as [Share, Share]
    expect([a.task, e.task]).toEqual(["knip-a", "knip-e"])
    expect(a.share).toBeCloseTo(10 / 30, 10)
    expect(e.share).toBeCloseTo(5 / 20, 10)
    expect(report.triage.first_hunk_buggy).toBe(1)
  })

  test("random baseline: averaged tie-breaks, grouped by file type only (README after the code hunk)", () => {
    const [a, e] = report.random.lines_to_first_bug_per_task as [Share, Share]
    expect(a.share).toBeGreaterThan(0.6)
    expect(a.share).toBeLessThan(0.73)
    expect(e.share).toBe(1)
  })

  test("ablation: without the critical signal the README falls back to its group; without a weight its hunk ties", () => {
    expect(report.ablation.without_ungrounded_identifier!.lines_to_first_bug_per_task[1]!.share).toBe(1)
    expect(report.ablation.without_ungrounded_identifier!.lines_to_first_bug_per_task[0]!.share).toBeCloseTo(10 / 30, 10)
    expect(report.ablation.without_only_agent_tests!.lines_to_first_bug_per_task[0]!.share).toBeGreaterThan(0.6)
    expect(Object.keys(report.ablation)).toEqual([
      "without_ungrounded_identifier",
      "without_not_executed",
      "without_only_agent_tests",
      "without_out_of_scope",
      "without_review_groups",
    ])
  })

  test("recall per buggy hunk is reported for /triage, the baselines and every ablation", () => {
    // At 35%: /triage reads A's a.ts (10 of 30 lines) and E's critical README (5 of 20) first. At 20% neither fits.
    const at35 = (result: typeof report.triage) => result.recall_curve.find((point) => Math.abs(point.budget - 0.35) < 1e-9)!.recall_per_hunk
    expect(report.triage.recall_at_20_per_hunk).toBe(0)
    expect(at35(report.triage)).toBe(1)
    expect(report.triage.lines_to_first_bug_per_task.map((item) => item.buggy_hunks)).toEqual([1, 1])
    expect(at35(report.random)).toBeLessThan(1)
    // Without the critical signal, E's README is read last: only A's buggy hunk is found.
    expect(at35(report.ablation.without_ungrounded_identifier!)).toBe(0.5)
    Object.values(report.ablation).forEach((result) => expect(typeof result.recall_at_20_per_hunk).toBe("number"))
  })

  test("a learned system has no critical flag: E's flagged README stays with the non-code hunks", () => {
    const learned = { critical: [], weights: { ungrounded_identifier: 2, not_executed: 0, only_agent_tests: 1, out_of_scope: 0 } }
    const withLearned = studyReport([A, B, C, D, E], WEIGHTS, 50, undefined, { learned })
    const [a, e] = withLearned.learned!.lines_to_first_bug_per_task
    // A: a.ts (only_agent_tests) first, 10 of 30 lines. E: the code hunk first, then the README: 20 of 20.
    expect(a!.share).toBeCloseTo(10 / 30, 10)
    expect(e!.share).toBe(1)
    expect(withLearned.triage.lines_to_first_bug_per_task[1]!.share).toBeCloseTo(5 / 20, 10)
    expect(withLearned.learned!.hunks_to_first_bug).toBeCloseTo((1 / 3 + 1) / 2, 10)
    expect(report.learned).toBeUndefined()
  })

  test("signal and critical-flag counts", () => {
    expect(report.signals.per_signal.only_agent_tests).toEqual({ fired: 1, on_buggy: 1, on_clean: 0 })
    expect(report.signals.per_signal.not_executed).toEqual({ fired: 1, on_buggy: 0, on_clean: 1 })
    expect(report.signals.tasks).toBe(3)
    expect(report.critical.flagged_hunks).toBe(2)
    expect(report.critical.flagged_only_by_keys).toBe(1)
    expect(report.critical.ungrounded_names_by_kind).toEqual({ env: 1, key: 2 })
  })

  test("confidence baseline: only eligible tasks with a rating for every hunk; lowest confidence first", () => {
    expect(report.confidence).toEqual({ missing: ["knip-a", "knip-e"], rated: 0 })
    const rated = studyReport(
      [
        { ...A, confidence: { "src/a.ts#1": 90, "src/b.ts#1": 20, "src/c.ts#1": 50 } },
        { ...E, confidence: { "README.md#1": 10, "src/x.ts#1": 80 } },
      ],
      WEIGHTS,
      50,
    )
    expect(rated.confidence.missing).toEqual([])
    expect(rated.confidence.rated).toBe(2)
    expect(rated.confidence.confidence?.lines_to_first_bug).toBe(1)
    expect(rated.confidence.confidence?.recall_at_20_per_hunk).toBe(0)
    expect(studyReport([{ ...A, confidence: { "src/a.ts#1": 90 } }], WEIGHTS, 10).confidence).toEqual({ missing: ["knip-a"], rated: 0 })
  })

  test("a task without ratings leaves the confidence comparison only; /triage and random keep it in the main result", () => {
    const partial = studyReport([{ ...A, confidence: { "src/a.ts#1": 90, "src/b.ts#1": 20, "src/c.ts#1": 50 } }, E], WEIGHTS, 50)
    expect(partial.triage.eligible).toBe(2)
    expect(partial.random.eligible).toBe(2)
    expect(partial.confidence.missing).toEqual(["knip-e"])
    expect(partial.confidence.rated).toBe(1)
    expect(partial.confidence.triage?.eligible).toBe(1)
    expect(partial.confidence.random?.eligible).toBe(1)
    // knip-a: the bug is in a.ts, rated highest, so it is read last: 30 of 30 lines.
    expect(partial.confidence.confidence?.lines_to_first_bug).toBe(1)
    // /triage puts a.ts (only_agent_tests) first: 10 of 30 lines.
    expect(partial.confidence.triage?.lines_to_first_bug).toBeCloseTo(1 / 3)
  })

  test("review groups: a non-critical .mdx hunk with a higher score is still read after code; the ablation drops that", () => {
    const F = input("knip-f", "Document Y", [["docs/y.mdx#1", 10, { o: 1 }], ["src/y.ts#1", 10, {}]], { labels: { bugs: [bug("b1", ["src/y.ts#1"])] } })
    const result = studyReport([F], WEIGHTS, 50)
    expect(result.triage.lines_to_first_bug).toBe(0.5)
    expect(result.ablation.without_review_groups.lines_to_first_bug).toBe(1)
  })

  test("reads the reviewed decision forms: accept with a note, move to, missing code; reject drops the bug", () => {
    const G = input("knip-g", "Fix Z", [["src/g.ts#1", 10, {}], ["src/g.ts#2", 10, {}], ["src/h.ts#1", 10, {}]], {
      labels: {
        bugs: [
          bug("b1", ["src/g.ts#1"], "accept (split)"),
          bug("b2", ["src/g.ts#2", "src/h.ts#1"], "accept (hunks #2 and #3)"),
          bug("b3", ["src/h.ts#1"], "move to src/h.ts#1"),
          bug("b4", [], "missing code", true),
          bug("b5", ["src/g.ts#2"], "reject"),
        ],
      },
    })
    const result = studyReport([G], WEIGHTS, 5)
    expect(result.triage.missing_code_bugs).toBe(1)
    expect(result.triage.lines_to_first_bug_per_task[0]).toMatchObject({ bugs: 3, buggy_hunks: 3 })
    expect(() => studyReport([{ ...G, labels: { bugs: [bug("b1", ["src/g.ts#1"], "accepted?")] } }], WEIGHTS, 1)).toThrow("accept/reject")
    expect(() => studyReport([{ ...G, labels: { bugs: [bug("b1", ["src/g.ts#1"], "missing code", true)] } }], WEIGHTS, 1)).toThrow("no hunks")
    expect(() => studyReport([{ ...G, labels: { bugs: [bug("b1", [], "missing code", false)] } }], WEIGHTS, 1)).toThrow("missing_code")
  })

  test("refuses missing labels, undecided bugs, unknown hunks and eligible tasks without signals", () => {
    expect(() => studyReport([{ ...A, labels: undefined }], WEIGHTS, 1)).toThrow("no labels")
    expect(() => studyReport([{ ...A, labels: { bugs: [{ ...bug("b1", ["src/a.ts#1"]), decision: undefined }] } }], WEIGHTS, 1)).toThrow("accept/reject")
    expect(() => studyReport([{ ...A, labels: { bugs: [bug("b1", ["src/zz.ts#1"])] } }], WEIGHTS, 1)).toThrow("not source hunks")
    expect(() => studyReport([{ ...A, signals: undefined }], WEIGHTS, 1)).toThrow("no signals")
  })
})

describe("lowConfidence", () => {
  test("1 below the task's median rating; odd and even counts; ties at the median are not below it", () => {
    expect([...lowConfidence({ a: 10, b: 50, c: 90 }, ["a", "b", "c"])]).toEqual([["a", 1], ["b", 0], ["c", 0]])
    // Even count: median (40 + 60) / 2 = 50.
    expect([...lowConfidence({ a: 20, b: 40, c: 60, d: 80 }, ["a", "b", "c", "d"])]).toEqual([["a", 1], ["b", 1], ["c", 0], ["d", 0]])
    expect([...lowConfidence({ a: 70, b: 70, c: 95 }, ["a", "b", "c"])]).toEqual([["a", 0], ["b", 0], ["c", 0]])
  })

  test("all ratings equal, or a hunk without a rating, gives 0 everywhere", () => {
    expect([...lowConfidence({ a: 80, b: 80 }, ["a", "b"]).values()]).toEqual([0, 0])
    expect(lowConfidence({ a: 10 }, ["a", "b"]).size).toBe(0)
    expect(lowConfidence(undefined, ["a"]).size).toBe(0)
  })

  test("the combined system orders by it; equal weights ignore it, and its firing counts are reported", () => {
    const rated = { ...A, confidence: { "src/a.ts#1": 95, "src/b.ts#1": 90, "src/c.ts#1": 20 } }
    const combined = { critical: [], weights: { only_agent_tests: 0.5, low_confidence: 2 } }
    const result = studyReport([rated], WEIGHTS, 20, undefined, { combined })
    // c.ts (low confidence, score 2) first, then a.ts (only_agent_tests, 0.5): the bug is found at 20 of 30 lines.
    expect(result.combined!.lines_to_first_bug).toBeCloseTo(20 / 30, 10)
    expect(result.triage.lines_to_first_bug).toBeCloseTo(10 / 30, 10)
    expect(result.signals.per_signal.low_confidence).toEqual({ fired: 1, on_buggy: 0, on_clean: 1 })
  })
})

describe("isAddPlugin", () => {
  test("subjects that add plugins", () => {
    expect(["Add Railway plugin", "feat: add filesystem-routing plugin", "Add plugins for the Vue auto-import ecosystem"].map(isAddPlugin)).toEqual([true, true, true])
    expect(["Exit with code 2 when a plugin config file fails to load", "Read SWC plugins from `tools.swc` in the Rsbuild plugin", "Address plugin order"].map(isAddPlugin)).toEqual([
      false,
      false,
      false,
    ])
  })
})

describe("loading a task from a study folder", () => {
  test("source hunks, subject, end reason, labels and signals from a synthetic study folder", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evaluate-test-"))
    const write = (file: string, content: unknown) => {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), typeof content === "string" ? content : JSON.stringify(content))
    }
    const commit = "abcdef1234567890"
    write("runs/knip-abcdef12/meta.json", { repo: "knip", commit, end_reason: "finished", last_error: null })
    write("runs/knip-abcdef12/events.jsonl", "")
    write(
      "runs/knip-abcdef12/diff.patch",
      [
        "diff --git a/packages/knip/src/a.ts b/packages/knip/src/a.ts",
        "--- a/packages/knip/src/a.ts",
        "+++ b/packages/knip/src/a.ts",
        "@@ -1,2 +1,3 @@",
        " one",
        "-two",
        "+TWO",
        "+three",
        "diff --git a/packages/knip/test/a.test.ts b/packages/knip/test/a.test.ts",
        "--- a/packages/knip/test/a.test.ts",
        "+++ b/packages/knip/test/a.test.ts",
        "@@ -1 +1,2 @@",
        " test",
        "+more",
        "",
      ].join("\n"),
    )
    write("tasks/candidates.json", [{ commit, task_text: { subject: "Add Foo plugin" } }])
    write("results/hidden-tests/knip-abcdef12.json", { resolved: false })
    write("labels/final/knip-abcdef12.json", { bugs: [bug("b1", ["packages/knip/src/a.ts#1"])] })
    write("results/signals/knip-abcdef12/static.json", { hunks: [] })
    write("results/signals/knip-abcdef12/coverage.json", { hunks: [] })
    const loaded = await loadTask(dir, "knip-abcdef12")
    expect(loaded.hunks).toEqual([{ id: "packages/knip/src/a.ts#1", file: "packages/knip/src/a.ts", lines: 3 }])
    expect([loaded.subject, loaded.end_reason, loaded.resolved]).toEqual(["Add Foo plugin", "finished", false])
    expect(loaded.labels?.bugs).toHaveLength(1)
    expect(loaded.signals).toEqual({ static: { hunks: [] }, coverage: { hunks: [] } })
    expect(loaded.confidence).toBeUndefined()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test("signals need committed, unchanged labels", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evaluate-git-"))
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, stdout: "ignore", stderr: "ignore" })
    git("init", "-q")
    fs.mkdirSync(path.join(dir, "labels", "final"), { recursive: true })
    const label = path.join(dir, "labels", "final", "knip-x.json")
    fs.writeFileSync(label, "{}")
    expect(() => requireCommittedLabels(dir, "knip-x")).toThrow("must be committed")
    git("add", ".")
    git("commit", "-q", "-m", "labels")
    expect(() => requireCommittedLabels(dir, "knip-x")).not.toThrow()
    fs.writeFileSync(label, '{"changed":true}')
    expect(() => requireCommittedLabels(dir, "knip-x")).toThrow("must be committed")
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
