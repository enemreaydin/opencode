import { describe, expect, test } from "bun:test"
import { failCounts, funnelPdf, lastTestRun } from "./figures"

// Synthetic shell calls only; no run of the study is read here.
const ROOT = "/work"
const call = (command: string, output: string) => ({ command, workdir: ROOT, status: "completed", output })
const bun = (pass: number, fail: number) => `bun test v1.4.5\n\n ${pass} pass\n ${fail} fail\nRan ${pass + fail} tests across 1 file.`
const node = (pass: number, fail: number) => `ℹ tests ${pass + fail}\nℹ pass ${pass}\nℹ fail ${fail}\nℹ cancelled 0`

describe("failCounts", () => {
  test("bun and node summaries, in output order", () => {
    expect(failCounts(`${bun(3, 0)}\n${node(5, 2)}`)).toEqual([0, 2])
    expect(failCounts("expect(x).toBe(1)\nnothing to see")).toEqual([])
  })
})

describe("lastTestRun", () => {
  test("the last run in place decides, even when an earlier one failed", () => {
    expect(lastTestRun([call("bun test a.test.ts", bun(1, 1)), call("bun test a.test.ts", bun(2, 0))], ROOT)).toBe("passed")
    expect(lastTestRun([call("bun test", bun(2, 0)), call("node --test test/a.test.ts", node(1, 1))], ROOT)).toBe("failed")
  })

  test("in one call, a run with the change stashed after the run in place does not count", () => {
    const output = `${bun(3, 0)}\n(fail) the new test\n 0 pass\n 1 fail`
    expect(lastTestRun([call("bun test x.test.ts; git stash push -q -- src && bun test x.test.ts; git stash pop -q", output)], ROOT)).toBe("passed")
  })

  test("a run whose call printed nothing did not run; the run before it counts", () => {
    const refused = "error: pathspec 'src' did not match any file(s) known to git\nExit code: 1"
    expect(lastTestRun([call("bun test a.test.ts", bun(4, 0)), call("git stash -q -- src && bun test a.test.ts", refused)], ROOT)).toBe("passed")
  })

  test("output sent to a file and grepped for failures counts as failed", () => {
    expect(lastTestRun([call("bun test", bun(9, 0)), call("(bun test test > /tmp/full.txt 2>&1; grep -n '(fail)' /tmp/full.txt)", "12:(fail) a > b")], ROOT)).toBe("failed")
  })

  test("summaries that don't line up with the runs pass only when none failed", () => {
    expect(lastTestRun([call("bun test test/plugins 2>&1", `${bun(4, 0)}\n${bun(355, 0)}`)], ROOT)).toBe("passed")
    expect(lastTestRun([call("bun test test/plugins 2>&1", `${bun(4, 1)}\n${bun(355, 0)}`)], ROOT)).toBe("unclear")
  })

  test("no test command, or only runs with the change stashed", () => {
    expect(lastTestRun([call("ls src", "a.ts")], ROOT)).toBe("no test run")
    expect(lastTestRun([call("git stash && bun test", bun(1, 0)), call("git stash pop", "")], ROOT)).toBe("no test run")
  })

  test("a runner that was not found ran nothing", () => {
    expect(lastTestRun([call("bun test", bun(2, 0)), call("pnpm test", "zsh:1: command not found: pnpm")], ROOT)).toBe("passed")
  })
})

describe("funnelPdf", () => {
  test("a one-page PDF whose cross-reference offsets point at its objects", () => {
    const pdf = funnelPdf([
      { label: "Tasks (all)", count: 10 },
      { label: "Failed", count: 4 },
    ]).toString("latin1")
    expect(pdf.startsWith("%PDF-1.4\n")).toBe(true)
    expect(pdf.trimEnd().endsWith("%%EOF")).toBe(true)
    const offsets = [...pdf.matchAll(/^(\d{10}) 00000 n $/gm)].map((match) => Number(match[1]))
    expect(offsets).toHaveLength(6)
    offsets.forEach((offset, index) => expect(pdf.slice(offset).startsWith(`${index + 1} 0 obj`)).toBe(true))
    expect(Number(/startxref\n(\d+)/.exec(pdf)![1])).toBe(pdf.indexOf("xref\n0 7"))
    // Parentheses in labels are escaped; the bar of the first stage fills its track.
    expect(pdf).toContain("(Tasks \\(all\\)) Tj")
    expect(pdf).toMatch(/0\.25 g 6 \S+ 354\.85 13 re f/)
  })
})
