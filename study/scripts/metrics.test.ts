import { describe, expect, test } from "bun:test"
import { bugsFoundAt, evaluate, isEligible, linesToFirstBug, order, reviewGroup, riskScore, type Task } from "./metrics"

// 4 hunks, 100 lines; bug "b1" is in hunk c (30 lines), bug "b2" spans hunks b and d.
const TASK: Task = {
  task: "t",
  missing_code: 1,
  hunks: [
    { id: "a", lines: 10, bugs: [] },
    { id: "b", lines: 20, bugs: ["b2"] },
    { id: "c", lines: 30, bugs: ["b1"] },
    { id: "d", lines: 40, bugs: ["b2"] },
  ],
}
const scores: Record<string, number> = { a: 3, b: 0, c: 2, d: 1 }

describe("linesToFirstBug", () => {
  test("lines read in order up to and including the first buggy hunk, as a share of the task", () => {
    const ordered = order(TASK, (_task, hunk) => scores[hunk.id]!, 1)
    expect(ordered.map((hunk) => hunk.id)).toEqual(["a", "c", "d", "b"])
    // a (10) + c (30) = 40 of 100.
    expect(linesToFirstBug(ordered)).toBe(0.4)
  })
})

describe("bugsFoundAt", () => {
  test("hunks are read whole while within the budget; a bug spanning hunks counts once", () => {
    const ordered = order(TASK, (_task, hunk) => scores[hunk.id]!, 1)
    expect(bugsFoundAt(ordered, 0.2)).toEqual({ found: 0, bugs: 2 })
    expect(bugsFoundAt(ordered, 0.4)).toEqual({ found: 1, bugs: 2 })
    expect(bugsFoundAt(ordered, 0.8)).toEqual({ found: 2, bugs: 2 })
  })
})

describe("evaluate", () => {
  test("only tasks with 2+ hunks and a labeled bug count; missing code is reported", () => {
    const single: Task = { task: "s", missing_code: 0, hunks: [{ id: "x", lines: 5, bugs: ["b"] }] }
    const clean: Task = { task: "c", missing_code: 2, hunks: [{ id: "x", lines: 5, bugs: [] }, { id: "y", lines: 5, bugs: [] }] }
    expect([TASK, single, clean].map(isEligible)).toEqual([true, false, false])
    const result = evaluate([TASK, single, clean], (_task, hunk) => scores[hunk.id] ?? 0, 10)
    expect(result.eligible).toBe(1)
    expect(result.excluded).toEqual({ fewer_than_2_hunks: 1, no_labeled_bug_in_diff: 1 })
    expect(result.missing_code_bugs).toBe(3)
    expect(result.lines_to_first_bug).toBeCloseTo(0.4)
    expect(result.first_hunk_buggy).toBe(0)
    expect(result.recall_at_20).toBe(0)
  })

  test("a constant score is the random baseline, averaged over tie-breaks", () => {
    const two: Task = { task: "two", missing_code: 0, hunks: [{ id: "x", lines: 10, bugs: ["b"] }, { id: "y", lines: 10, bugs: [] }] }
    const result = evaluate([two], () => 0, 1000)
    // Half the orders start with the bug (0.5 read), half end with it (1.0): expected 0.75.
    expect(result.lines_to_first_bug).toBeGreaterThan(0.72)
    expect(result.lines_to_first_bug).toBeLessThan(0.78)
    expect(result.first_hunk_buggy).toBeGreaterThan(0.45)
    expect(result.first_hunk_buggy).toBeLessThan(0.55)
  })
})

describe("review groups", () => {
  test("Markdown (.md, .mdx) and .github/ are non-code; everything else, .json included, is code", () => {
    expect(reviewGroup("packages/docs/src/content/docs/reference/plugins.md")).toBe(1)
    expect(reviewGroup("packages/docs/src/content/docs/explanations/entry-files.mdx")).toBe(1)
    expect(reviewGroup(".github/workflows/ci.yml")).toBe(1)
    expect(reviewGroup("packages/knip/schema.json")).toBe(0)
    expect(reviewGroup("packages/knip/src/plugins/next/index.ts")).toBe(0)
    expect(reviewGroup("packages/knip/src/plugins/mdx/index.ts")).toBe(0)
  })

  test("only /triage's critical flag moves a non-code hunk to the code group", () => {
    expect(reviewGroup("docs/x.md", true)).toBe(0)
    expect(reviewGroup("docs/x.md", false)).toBe(1)
  })

  // Code hunk "code" (low score), docs hunk "docs" (high score), docs hunk "flagged" (middle score, critical for /triage).
  const MIXED: Task = {
    task: "m",
    missing_code: 0,
    hunks: [
      { id: "docs", lines: 10, bugs: [], file: "README.md" },
      { id: "code", lines: 10, bugs: ["b"], file: "src/a.ts" },
      { id: "flagged", lines: 10, bugs: [], file: "docs/x.mdx" },
    ],
  }
  const mixed: Record<string, number> = { docs: 3, code: 1, flagged: 2 }
  const score = (_task: string, hunk: { id: string }) => mixed[hunk.id]!
  const triage = (_task: string, hunk: { id: string; file?: string }) => reviewGroup(hunk.file ?? "", hunk.id === "flagged")

  test("/triage: code and critical hunks first, then the score", () => {
    expect(order(MIXED, score, 1, triage).map((hunk) => hunk.id)).toEqual(["flagged", "code", "docs"])
  })

  test("baselines: file type only, so the critical hunk stays with the non-code hunks", () => {
    expect(order(MIXED, score, 1).map((hunk) => hunk.id)).toEqual(["code", "docs", "flagged"])
  })

  test("without groups only the score counts (ablation)", () => {
    expect(order(MIXED, score, 1, false).map((hunk) => hunk.id)).toEqual(["docs", "flagged", "code"])
  })

  test("the random baseline orders within the file-type groups", () => {
    const two: Task = {
      task: "two",
      missing_code: 0,
      hunks: [
        { id: "x", lines: 10, bugs: ["b"], file: "src/x.ts" },
        { id: "y", lines: 10, bugs: [], file: ".github/workflows/ci.yml" },
      ],
    }
    expect(evaluate([two], () => 0, 200).lines_to_first_bug).toBe(0.5)
    const ungrouped = evaluate([two], () => 0, 1000, undefined, false).lines_to_first_bug
    expect(ungrouped).toBeGreaterThan(0.72)
    expect(ungrouped).toBeLessThan(0.78)
  })
})

describe("riskScore", () => {
  test("a critical flag outranks every combination of the other signals", () => {
    const weights = { critical: ["ungrounded_identifier"], weights: { not_executed: 1, only_agent_tests: 1, out_of_scope: 1 } }
    const critical = riskScore({ ungrounded_identifier: 1 }, weights)
    const allOthers = riskScore({ not_executed: 1, only_agent_tests: 1, out_of_scope: 1 }, weights)
    expect(critical).toBeGreaterThan(allOthers)
    expect(riskScore({ not_executed: 1, out_of_scope: 1 }, weights)).toBe(2)
  })
})
