import { describe, expect, test } from "bun:test"
import { bugsFoundAt, evaluate, hunksToFirstBug, isEligible, linesToFirstBug, order, reviewGroup, riskScore, type Task } from "./metrics"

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

describe("hunksToFirstBug", () => {
  test("hunks read in order up to and including the first buggy hunk, as a share of the task's hunks", () => {
    // a, c, d, b: c is the second of 4 hunks, whatever its size.
    expect(hunksToFirstBug(order(TASK, (_task, hunk) => scores[hunk.id]!, 1))).toBe(0.5)
    expect(hunksToFirstBug([{ id: "x", lines: 1, bugs: [] }])).toBeUndefined()
  })

  test("one large buggy hunk read first: few hunks, many lines", () => {
    const big: Task = { task: "big", missing_code: 0, hunks: [{ id: "big", lines: 90, bugs: ["b"] }, { id: "small", lines: 10, bugs: [] }] }
    const result = evaluate([big], (_task, hunk) => (hunk.id === "big" ? 1 : 0), 5)
    expect(result.hunks_to_first_bug).toBe(0.5)
    expect(result.lines_to_first_bug).toBe(0.9)
    expect(result.lines_to_first_bug_per_task[0]).toMatchObject({ share: 0.9, hunk_share: 0.5 })
  })

  test("a constant score averages over tie-breaks: two hunks, one buggy, expect 0.75", () => {
    const two: Task = { task: "two", missing_code: 0, hunks: [{ id: "x", lines: 10, bugs: ["b"] }, { id: "y", lines: 30, bugs: [] }] }
    const result = evaluate([two], () => 0, 1000)
    expect(result.hunks_to_first_bug).toBeGreaterThan(0.72)
    expect(result.hunks_to_first_bug).toBeLessThan(0.78)
  })
})

describe("bugsFoundAt", () => {
  test("hunks are read whole while within the budget; a bug spanning hunks counts once", () => {
    const ordered = order(TASK, (_task, hunk) => scores[hunk.id]!, 1)
    expect(bugsFoundAt(ordered, 0.2)).toEqual({ found: 0, bugs: 2, buggy_hunks_found: 0, buggy_hunks: 3 })
    expect(bugsFoundAt(ordered, 0.4)).toEqual({ found: 1, bugs: 2, buggy_hunks_found: 1, buggy_hunks: 3 })
    // b2 is found through d; its other hunk b is still unread, so 2 of 3 buggy hunks.
    expect(bugsFoundAt(ordered, 0.8)).toEqual({ found: 2, bugs: 2, buggy_hunks_found: 2, buggy_hunks: 3 })
  })
})

describe("recall per buggy hunk", () => {
  // x holds two root causes, y one; z is clean. Only x fits in 20%.
  const SPLIT: Task = {
    task: "split",
    missing_code: 0,
    hunks: [
      { id: "x", lines: 10, bugs: ["b1", "b2"] },
      { id: "y", lines: 20, bugs: ["b3"] },
      { id: "z", lines: 70, bugs: [] },
    ],
  }
  const rank: Record<string, number> = { x: 3, y: 2, z: 1 }

  test("a hunk with several bugs counts once", () => {
    const result = evaluate([SPLIT], (_task, hunk) => rank[hunk.id]!, 5)
    expect(result.recall_at_20).toBeCloseTo(2 / 3)
    expect(result.recall_at_20_per_hunk).toBe(0.5)
    expect(result.recall_curve.find((point) => Math.abs(point.budget - 0.3) < 1e-9)).toMatchObject({ recall: 1, recall_per_hunk: 1 })
    expect(result.lines_to_first_bug_per_task).toEqual([
      { task: "split", share: 0.1, hunk_share: 1 / 3, bugs: 3, found_at_20: 2, buggy_hunks: 2, buggy_hunks_found_at_20: 1 },
    ])
  })

  test("splitting one hunk's cause into two bugs changes recall per bug, not per hunk", () => {
    const merged: Task = { ...SPLIT, hunks: SPLIT.hunks.map((hunk) => (hunk.id === "x" ? { ...hunk, bugs: ["b1"] } : hunk)) }
    const score = (_task: string, hunk: { id: string }) => rank[hunk.id]!
    expect(evaluate([merged], score, 5).recall_at_20).toBe(0.5)
    expect(evaluate([merged], score, 5).recall_at_20_per_hunk).toBe(evaluate([SPLIT], score, 5).recall_at_20_per_hunk)
  })

  test("summed over tasks and averaged over tie-breaks, like recall per bug", () => {
    // Random order over two equal hunks, one buggy: the buggy hunk is read first half the time at a 50% budget.
    const two: Task = { task: "two", missing_code: 0, hunks: [{ id: "p", lines: 10, bugs: ["b"] }, { id: "q", lines: 10, bugs: [] }] }
    const result = evaluate([SPLIT, two], () => 0, 1000)
    const half = result.recall_curve.find((point) => point.budget === 0.5)!
    expect(result.lines_to_first_bug_per_task[1]!.buggy_hunks_found_at_20).toBe(0)
    expect(half.recall_per_hunk).toBeGreaterThan(0)
    expect(half.recall_per_hunk).toBeLessThan(1)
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
