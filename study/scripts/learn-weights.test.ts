import { describe, expect, test } from "bun:test"
import { learnWeights } from "./learn-weights"

// Synthetic counts only: 9 buggy and 19 clean hunks.
describe("learnWeights", () => {
  const learned = learnWeights(
    {
      strong: { on_buggy: 4, on_clean: 1 },
      useless: { on_buggy: 2, on_clean: 4 },
      never: { on_buggy: 0, on_clean: 0 },
    },
    9,
    19,
  )

  test("lift with 0.5 added to each of the four counts; weight = ln(lift)", () => {
    // (4.5 / 10) / (1.5 / 20) = 6.
    expect(learned.learned_from.signals.strong!.lift).toBeCloseTo(6)
    expect(learned.weights.strong).toBeCloseTo(Math.log(6))
  })

  test("a lift at or below 1 gets weight 0, and a signal that never fires has lift (0.5/10)/(0.5/20) = 2", () => {
    // (2.5 / 10) / (4.5 / 20) = 1.11: above 1, so a small positive weight.
    expect(learned.learned_from.signals.useless!.lift).toBeCloseTo(1.111, 3)
    expect(learnWeights({ worse: { on_buggy: 1, on_clean: 9 } }, 9, 19).weights.worse).toBe(0)
    expect(learned.learned_from.signals.never!.lift).toBeCloseTo(2)
  })

  test("no critical signal", () => {
    expect(learned.critical).toEqual([])
  })
})
