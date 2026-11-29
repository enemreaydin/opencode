// Picks the hold-out tasks: 10 knip tasks, seeded random, from study/tasks/candidates.json.
// Usage: bun study/scripts/pick-holdout.ts
// Writes study/tasks/holdout.json. Hold-out tasks are used once, at the end (see EVALUATION_PLAN.md).
// Second draw (developer decision 2026-11-29: knip only, 40 candidates). The first draw (5 es-toolkit + 5 knip,
// seed 20261129, this script at commit b9e760bffc) is kept as holdout-v1.json and never run; its 5 knip tasks were
// never run or looked at and are back in the pool.
import path from "path"
import { shuffle } from "./shuffle"

// Not a seed used before (candidate order 20261128, hold-out v1 20261129, pilot 20261130).
const SEED = 20261201
const REPO = "knip"
const COUNT = 10

const tasksDir = path.join(import.meta.dir, "../tasks")
const output = Bun.file(path.join(tasksDir, "holdout.json"))
// The hold-out is fixed once; drawing it again would let the split be chosen after seeing results.
if (await output.exists()) throw new Error("study/tasks/holdout.json already exists; the hold-out is picked only once")

const candidates: { repo: string; commit: string }[] = await Bun.file(path.join(tasksDir, "candidates.json")).json()
// The pilot tasks were run and looked at, so they are development tasks.
const pilot: { pilot: { commit: string }[] } = await Bun.file(path.join(tasksDir, "pilot.json")).json()
const pool = candidates.filter((candidate) => candidate.repo === REPO).map((candidate) => candidate.commit)
const holdout = shuffle(
  pool.filter((commit) => !pilot.pilot.some((task) => task.commit === commit)),
  SEED,
)
  .slice(0, COUNT)
  .map((commit) => ({ repo: REPO, commit }))

await Bun.write(
  output,
  JSON.stringify(
    {
      seed: SEED,
      repo: REPO,
      count: COUNT,
      holdout,
      development: pool.filter((commit) => !holdout.some((task) => task.commit === commit)).map((commit) => ({ repo: REPO, commit })),
    },
    null,
    2,
  ) + "\n",
)
