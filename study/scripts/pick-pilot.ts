// Picks the pilot tasks: 3 es-toolkit + 2 knip, seeded random, from the development tasks only (never hold-out).
// Usage: bun study/scripts/pick-pilot.ts
// Writes study/tasks/pilot.json.
import path from "path"
import { shuffle } from "./shuffle"

// Its own seed, so the pick does not reuse the random streams of the candidate order or the hold-out.
const SEED = 20261130
// Stratified by repo (developer decision 2026-11-28).
const PER_REPO: Record<string, number> = { "es-toolkit": 3, knip: 2 }

const tasksDir = path.join(import.meta.dir, "../tasks")
const output = Bun.file(path.join(tasksDir, "pilot.json"))
if (await output.exists()) throw new Error("study/tasks/pilot.json already exists; the pilot is picked only once")

const split: { holdout: { commit: string }[]; development: { repo: string; commit: string }[] } = await Bun.file(
  path.join(tasksDir, "holdout.json"),
).json()
const pilot = Object.entries(PER_REPO).flatMap(([repo, count]) =>
  shuffle(
    split.development.filter((task) => task.repo === repo).map((task) => task.commit),
    SEED,
  )
    .slice(0, count)
    .map((commit) => ({ repo, commit })),
)
if (pilot.some((task) => split.holdout.some((item) => item.commit === task.commit))) throw new Error("pilot contains a hold-out task")

await Bun.write(output, JSON.stringify({ seed: SEED, per_repo: PER_REPO, pilot }, null, 2) + "\n")
