// Runs the development tasks one after another with run-task.ts. Never in parallel: two OpenCode processes on one
// database fail with "database is locked".
// Usage: bun study/scripts/run-batch.ts --model <provider/model> --max-cost <usd per task> --max-steps <n> --max-total <usd>
//          [--timeout-min 45]
// Takes the development tasks of study/tasks/holdout.json (never the hold-out), skips tasks that already have a run
// folder, and stops when the batch has spent --max-total or a run fails. Prints one line per task.
import fs from "fs"
import path from "path"
import { parseArgs } from "util"

const studyDir = path.join(import.meta.dir, "..")
const args = parseArgs({
  options: {
    model: { type: "string" },
    "max-cost": { type: "string" },
    "max-steps": { type: "string" },
    "max-total": { type: "string" },
    "timeout-min": { type: "string", default: "45" },
  },
}).values
if (!args.model || !args["max-cost"] || !args["max-steps"] || !args["max-total"])
  throw new Error("usage: bun study/scripts/run-batch.ts --model <m> --max-cost <usd> --max-steps <n> --max-total <usd>")
const maxTotal = Number(args["max-total"])

const split: { holdout: { commit: string }[]; development: { repo: string; commit: string }[] } = await Bun.file(
  path.join(studyDir, "tasks", "holdout.json"),
).json()
const runDir = (task: { repo: string; commit: string }) => path.join(studyDir, "runs", `${task.repo}-${task.commit.slice(0, 8)}`)
const todo = split.development
  .filter((task) => !split.holdout.some((item) => item.commit === task.commit))
  .filter((task) => !fs.existsSync(runDir(task)))
console.log(`batch: ${todo.length} tasks to run (${split.development.length - todo.length} already have a run)`)

const totals = { usd: 0, done: 0, resolved: 0, leaked: 0, blocked: 0 }
for (const task of todo) {
  if (totals.usd >= maxTotal) {
    console.log(`batch: stopped, spent $${totals.usd.toFixed(4)} of the $${maxTotal} batch cap`)
    break
  }
  const child = Bun.spawn(
    [
      "bun",
      path.join(import.meta.dir, "run-task.ts"),
      "--task",
      task.commit,
      "--model",
      args.model,
      "--max-cost",
      args["max-cost"],
      "--max-steps",
      args["max-steps"],
      "--timeout-min",
      args["timeout-min"],
    ],
    { stdin: "ignore", stdout: "inherit", stderr: "inherit" },
  )
  const exit = await child.exited
  if (exit !== 0 || !fs.existsSync(path.join(runDir(task), "meta.json"))) {
    console.log(`batch: run-task failed for ${task.commit.slice(0, 8)} (exit ${exit}); stopping`)
    process.exit(1)
  }
  const meta: { task: string; cost_usd: { total: number }; resolved: boolean; leak: string; end_reason: string; main_steps: number } =
    await Bun.file(path.join(runDir(task), "meta.json")).json()
  totals.usd += meta.cost_usd.total
  totals.done++
  if (meta.resolved) totals.resolved++
  if (meta.leak === "leaked") totals.leaked++
  if (meta.leak === "tried but blocked") totals.blocked++
  console.log(
    `batch ${totals.done}/${todo.length} ${meta.task}: ${meta.end_reason}, $${meta.cost_usd.total.toFixed(4)}, ${meta.main_steps} steps, ` +
      `${meta.resolved ? "resolved" : "NOT resolved"}, leak ${meta.leak} | total $${totals.usd.toFixed(4)}, ` +
      `resolved ${totals.resolved}/${totals.done}, leaked ${totals.leaked}, blocked ${totals.blocked}`,
  )
}
console.log("batch: done")
