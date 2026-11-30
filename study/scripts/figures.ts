// Figures computed from the run data. evidence-funnel.pdf: of the development tasks, how many fail the hidden tests,
// how many of those runs are complete, in how many the agent's last test run with its own code in place passed, and
// how many of those added or changed a test file. Each stage is a subset of the one before.
// Usage: bun study/scripts/figures.ts [--out <dir>]   (default study/figures)
// The PDF is written by hand (Helvetica is one of the 14 standard PDF fonts, so nothing is embedded): no dependency.
import fs from "fs"
import path from "path"
import { parseArgs } from "util"
import { shellCalls, testsTheAgentRan, type ShellCall } from "./coverage-signals"
import { parseHunks } from "./diff-hunks"
import { repoNamed } from "./repos"
import { isComplete, runEndReason } from "./run-status"

export type Stage = { label: string; count: number }

export async function evidenceFunnel(studyDir: string): Promise<Stage[]> {
  const split: Record<string, { repo: string; commit: string }[]> = await Bun.file(path.join(studyDir, "tasks", "holdout.json")).json()
  const runs = await Promise.all(
    split.development!.map(async (item) => {
      const task = `${item.repo}-${item.commit.slice(0, 8)}`
      const runDir = path.join(studyDir, "runs", task)
      const meta: { repo: string; workspace: { during_run: string } } = await Bun.file(path.join(runDir, "meta.json")).json()
      const hidden: { resolved: boolean } = await Bun.file(path.join(studyDir, "results", "hidden-tests", `${task}.json`)).json()
      const files = new Set(parseHunks(fs.readFileSync(path.join(runDir, "diff.patch"), "utf8")).map((hunk) => hunk.file))
      return {
        failed: !hidden.resolved,
        complete: isComplete(runEndReason(runDir)),
        lastTest: lastTestRun(shellCalls(await Bun.file(path.join(runDir, "session.json")).json()), meta.workspace.during_run),
        testFile: [...files].some((file) => repoNamed(meta.repo).isTestFile(file)),
      }
    }),
  )
  const failed = runs.filter((run) => run.failed)
  const complete = failed.filter((run) => run.complete)
  const passed = complete.filter((run) => run.lastTest === "passed")
  return [
    { label: "Development tasks", count: runs.length },
    { label: "Hidden tests fail", count: failed.length },
    { label: "Run complete", count: complete.length },
    { label: "The agent's last test run with its own code in place passed", count: passed.length },
    { label: "The agent added or changed a test file", count: passed.filter((run) => run.testFile).length },
  ]
}

// The outcome of the agent's last test run with its change in place (not stashed), from the summaries the runners
// print: bun "N pass" / "M fail", node "ℹ pass N" / "ℹ fail M". One shell call can hold several test runs (often a
// run in place, then the same tests with the change stashed); its k-th run gets the k-th summary when the call
// printed one summary per run. A run whose call printed no summary did not run (for example after a refused
// `git stash … &&`) and the run before it counts, unless the call printed "(fail)" lines: the agent sent the
// runner's output to a file and grepped it. A call whose summaries don't line up with its runs counts as passed only
// when every summary shows 0 failures.
export function lastTestRun(calls: ShellCall[], root: string): "passed" | "failed" | "no test run" | "unclear" {
  // testsTheAgentRan follows the stash across calls, so the runs of call i are those found on calls[0..i] that were
  // not found on calls[0..i-1].
  const counts = calls.map((_, index) => testsTheAgentRan(calls.slice(0, index + 1), [], root).length)
  const runs = calls.flatMap((call, index) => {
    const found = testsTheAgentRan(calls.slice(0, index + 1), [], root).slice(index ? counts[index - 1] : 0)
    const fails = failCounts(call.output ?? "")
    return found.map((run, position) => ({
      stashed: run.stashed === true,
      fails,
      own: fails.length === found.length ? fails[position] : undefined,
      failLines: /^\d*:?\(fail\)/m.test(call.output ?? ""),
    }))
  })
  const inPlace = runs.filter((run) => !run.stashed)
  if (!inPlace.length) return "no test run"
  const last = inPlace.findLast((run) => run.fails.length > 0 || run.failLines)
  if (!last) return "unclear"
  if (last.own !== undefined) return last.own === 0 ? "passed" : "failed"
  if (!last.fails.length) return "failed"
  return last.fails.every((count) => count === 0) ? "passed" : "unclear"
}

export function failCounts(output: string) {
  return [...output.matchAll(/^\s*(?:ℹ|#)\s*fail\s+(\d+)\s*$|^\s*(\d+)\s+fail\s*$/gm)].map((match) => Number(match[1] ?? match[2]))
}

// A horizontal bar per stage: its label above, a light track for the first stage's count, a dark bar for its own,
// and the count after the track. Width in points (14 cm = 396.85 pt).
export function funnelPdf(stages: Stage[], width = 396.85) {
  const margin = 6
  const row = 34
  const height = stages.length * row + 2 * margin
  const track = width - 2 * margin - 30
  const max = Math.max(...stages.map((stage) => stage.count))
  const number = (value: number) => Number(value.toFixed(2))
  const text = (font: string, size: number, x: number, y: number, value: string) =>
    `BT /${font} ${size} Tf ${number(x)} ${number(y)} Td (${value.replace(/[\\()]/g, (char) => `\\${char}`)}) Tj ET`
  const content = stages
    .flatMap((stage, index) => {
      const top = height - margin - index * row
      const barY = top - 27
      return [
        "0.15 g",
        text("F1", 8.5, margin, top - 9, stage.label),
        `0.88 g ${margin} ${number(barY)} ${number(track)} 13 re f`,
        `0.25 g ${margin} ${number(barY)} ${number((track * stage.count) / max)} 13 re f`,
        "0.15 g",
        text("F2", 9, margin + track + 6, barY + 3.5, String(stage.count)),
      ]
    })
    .join("\n")
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${number(width)} ${number(height)}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
  ]
  const header = "%PDF-1.4\n"
  const bodies = objects.map((object, index) => `${index + 1} 0 obj\n${object}\nendobj\n`)
  const offsets = bodies.map((_, index) => Buffer.byteLength(header + bodies.slice(0, index).join(""), "latin1"))
  const xrefAt = Buffer.byteLength(header + bodies.join(""), "latin1")
  const xref = ["xref", `0 ${objects.length + 1}`, "0000000000 65535 f ", ...offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n `)].join("\n")
  return Buffer.from(`${header}${bodies.join("")}${xref}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`, "latin1")
}

if (import.meta.main) {
  const studyDir = path.join(import.meta.dir, "..")
  const out = path.resolve(parseArgs({ options: { out: { type: "string" } } }).values.out ?? path.join(studyDir, "figures"))
  const stages = await evidenceFunnel(studyDir)
  fs.mkdirSync(out, { recursive: true })
  fs.writeFileSync(path.join(out, "evidence-funnel.pdf"), funnelPdf(stages))
  stages.forEach((stage) => console.log(`${String(stage.count).padStart(3)}  ${stage.label}`))
  console.log(`→ ${path.join(out, "evidence-funnel.pdf")}`)
}
