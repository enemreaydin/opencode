import { describe, expect, test } from "bun:test"
import { terciles, tiesMoved } from "./resolved-by-size"

// Synthetic rows only: 6 tasks, sizes 1..6 except a tie at the first cut (2, 2).
const rows = [
  { task: "a", code_lines: 1, source_hunk_lines: 1, resolved: true },
  { task: "b", code_lines: 2, source_hunk_lines: 2, resolved: true },
  { task: "c", code_lines: 2, source_hunk_lines: 3, resolved: false },
  { task: "d", code_lines: 4, source_hunk_lines: 4, resolved: true },
  { task: "e", code_lines: 5, source_hunk_lines: 5, resolved: false },
  { task: "f", code_lines: 6, source_hunk_lines: 6, resolved: false },
]

describe("terciles", () => {
  test("three equal groups by size, ties ordered by task name", () => {
    expect(terciles(rows, "code_lines")).toEqual([
      { tercile: "small", lines: [1, 2], resolved: 2, total: 2 },
      { tercile: "medium", lines: [2, 4], resolved: 1, total: 2 },
      { tercile: "large", lines: [5, 6], resolved: 0, total: 2 },
    ])
  })

  test("a tie at a cut point goes wholly down or wholly up", () => {
    const moved = tiesMoved(rows, "code_lines")
    expect(moved.down).toEqual([
      { resolved: 2, total: 3 },
      { resolved: 1, total: 1 },
      { resolved: 0, total: 2 },
    ])
    expect(moved.up).toEqual([
      { resolved: 1, total: 1 },
      { resolved: 1, total: 2 },
      { resolved: 1, total: 3 },
    ])
  })
})
