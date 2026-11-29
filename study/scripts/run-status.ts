// End reason of a run, derived from its saved events. `opencode run` exits with 1 when it cancelled a request for input
// it cannot answer (web search needs one in headless runs, batch 2026-11-29), even when the agent's last step ended
// normally. Such a run is complete: "finished (cancelled input request: Web Search)". Saved meta.json files are raw
// data and are never edited, so analysis takes the end reason from here; run-task.ts records it the same way.
// Usage: bun study/scripts/run-status.ts [<runs dir>]   (lists every run with its end reason)
import fs from "fs"
import path from "path"

const CANCELLED = /^Cancelled a request for input this run cannot answer: (.+)$/

export function endReason(recorded: string, lastError: string | null, events: string[]) {
  const cancelled = lastError?.match(CANCELLED)
  if (recorded !== "error" || !cancelled) return recorded
  const last = events
    .map((line) => JSON.parse(line) as { type: string; part?: { reason?: string } })
    .filter((event) => event.type === "step_finish")
    .at(-1)
  return last?.part?.reason === "stop" ? `finished (cancelled input request: ${cancelled[1]})` : recorded
}

// A run whose agent ended on its own; its diff is its final answer.
export function isComplete(reason: string) {
  return reason === "finished" || reason.startsWith("finished (")
}

export function runEndReason(runDir: string) {
  const meta: { end_reason: string; last_error: string | null } = JSON.parse(fs.readFileSync(path.join(runDir, "meta.json"), "utf8"))
  return endReason(meta.end_reason, meta.last_error, fs.readFileSync(path.join(runDir, "events.jsonl"), "utf8").split("\n").filter(Boolean))
}

if (import.meta.main) {
  const runs = path.resolve(process.argv[2] ?? path.join(import.meta.dir, "..", "runs"))
  const reasons = fs
    .readdirSync(runs)
    .filter((name) => fs.existsSync(path.join(runs, name, "meta.json")))
    .map((name) => ({ name, reason: runEndReason(path.join(runs, name)) }))
  for (const item of reasons) console.log(`${item.name}: ${item.reason}${isComplete(item.reason) ? "" : " (not complete)"}`)
  console.log(`${reasons.filter((item) => isComplete(item.reason)).length}/${reasons.length} complete`)
}
