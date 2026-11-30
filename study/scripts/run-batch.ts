// Runs the tasks of one split one after another with run-task.ts. Never in parallel: two OpenCode processes on one
// database fail with "database is locked".
// Usage: bun study/scripts/run-batch.ts --model <provider/model> --max-cost <usd per task> --max-steps <n> --max-total <usd>
//          [--timeout-min 45] [--split development|holdout|large] [--allow-holdout]
// Takes the split's tasks from study/tasks/holdout.json: development (default; never a hold-out task), or the hold-out
// or the large-diff tasks (pre-registered 2026-11-30), which need --allow-holdout and pass it on to run-task.ts.
// Skips tasks that already have a run folder, and stops when the batch has spent --max-total or a run fails. The cap
// is checked before each task, so the last task can take the batch past it by at most --max-cost. Prints one line per
// task.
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
    split: { type: "string", default: "development" },
    "allow-holdout": { type: "boolean", default: false },
  },
}).values
if (!args.model || !args["max-cost"] || !args["max-steps"] || !args["max-total"])
  throw new Error("usage: bun study/scripts/run-batch.ts --model <m> --max-cost <usd> --max-steps <n> --max-total <usd>")
const maxTotal = Number(args["max-total"])
if (!["development", "holdout", "large"].includes(args.split!)) throw new Error("--split is development, holdout or large")
if (args.split !== "development" && !args["allow-holdout"]) throw new Error(`--split ${args.split} needs --allow-holdout`)

const split: { holdout: { repo: string; commit: string }[]; development: { repo: string; commit: string }[]; large?: { repo: string; commit: string }[] } = await Bun.file(
  path.join(studyDir, "tasks", "holdout.json"),
).json()
const runDir = (task: { repo: string; commit: string }) => path.join(studyDir, "runs", `${task.repo}-${task.commit.slice(0, 8)}`)
const tasks =
  args.split === "development" ? split.development.filter((task) => !split.holdout.some((item) => item.commit === task.commit)) : (split[args.split as "holdout" | "large"] ?? [])
const todo = tasks.filter((task) => !fs.existsSync(runDir(task)))
console.log(`batch: ${args.split}: ${todo.length} tasks to run (${tasks.length - todo.length} already have a run)`)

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
      ...(args["allow-holdout"] ? ["--allow-holdout"] : []),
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
