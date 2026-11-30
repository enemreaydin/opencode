import { describe, expect, test } from "bun:test"
import { bootstrap, compare } from "./describe"

// Synthetic per-task results only.
const row = (task: string, share: number, found = 0, bugs = 1, hunksFound = found, hunks = bugs, hunkShare = share) => ({
  task,
  share,
  hunk_share: hunkShare,
  bugs,
  found_at_20: found,
  buggy_hunks: hunks,
  buggy_hunks_found_at_20: hunksFound,
})

describe("compare", () => {
  test("better, equal and worse by task name; tasks missing from the baseline are skipped", () => {
    const triage = [row("a", 0.2), row("b", 0.5), row("c", 0.9), row("d", 0.3)]
    expect(compare(triage, [row("a", 0.6), row("b", 0.5), row("c", 0.4)])).toEqual({ tasks: 3, better: 1, equal: 1, worse: 1 })
  })

  test("by hunks: the same rule on the share of hunks read", () => {
    const triage = [row("a", 0.9, 0, 1, 0, 1, 0.5), row("b", 0.2, 0, 1, 0, 1, 0.5)]
    const random = [row("a", 0.5, 0, 1, 0, 1, 0.75), row("b", 0.2, 0, 1, 0, 1, 0.5)]
    expect(compare(triage, random)).toEqual({ tasks: 2, better: 0, equal: 1, worse: 1 })
    expect(compare(triage, random, "hunk_share")).toEqual({ tasks: 2, better: 1, equal: 1, worse: 0 })
  })
})

describe("bootstrap", () => {
  test("the observed difference and a percentile interval around it; the same seed gives the same interval", () => {
    const triage = [row("a", 0.2, 1, 2, 1, 1), row("b", 0.4, 1), row("c", 0.5, 0), row("d", 0.1, 1)]
    const random = [row("a", 0.5, 0, 2, 0, 1), row("b", 0.6, 0), row("c", 0.5, 0), row("d", 0.4, 1)]
    const result = bootstrap(triage, random, 2000, 7)
    expect(result.tasks).toBe(4)
    // Mean of (-0.3, -0.2, 0, -0.3).
    expect(result.lines_to_first_bug.difference).toBeCloseTo(-0.2)
    expect(result.lines_to_first_bug.low).toBeLessThanOrEqual(-0.2)
    expect(result.lines_to_first_bug.high).toBeGreaterThanOrEqual(-0.2)
    expect(result.lines_to_first_bug.high).toBeLessThanOrEqual(0)
    // Bugs: found 3 vs 1 of 5; buggy hunks: 3 vs 1 of 4.
    expect(result.recall_at_20.difference).toBeCloseTo(2 / 5)
    expect(result.recall_at_20_per_hunk.difference).toBeCloseTo(2 / 4)
    expect(result.hunks_to_first_bug.difference).toBeCloseTo(-0.2)
    expect(bootstrap(triage, random, 2000, 7)).toEqual(result)
  })

  test("identical methods give a zero-width interval at zero", () => {
    const same = [row("a", 0.3), row("b", 0.7)]
    const result = bootstrap(same, same, 500, 1)
    expect([result.lines_to_first_bug.low, result.lines_to_first_bug.high]).toEqual([0, 0])
  })
})
