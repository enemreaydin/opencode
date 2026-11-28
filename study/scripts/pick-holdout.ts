// Picks the hold-out tasks: PER_REPO per repo, seeded random, from study/tasks/candidates.json.
// Usage: bun study/scripts/pick-holdout.ts
// Writes study/tasks/holdout.json. Hold-out tasks are used once, at the end (see EVALUATION_PLAN.md).
import path from "path"
import { shuffle } from "./shuffle"

// Not the candidate-order seed, so the pick does not reuse the random stream that ordered the candidates.
const SEED = 20261129
const PER_REPO = 5

const tasksDir = path.join(import.meta.dir, "../tasks")
const output = Bun.file(path.join(tasksDir, "holdout.json"))
// The hold-out is fixed once; drawing it again would let the split be chosen after seeing results.
if (await output.exists()) throw new Error("study/tasks/holdout.json already exists; the hold-out is picked only once")

const candidates: { repo: string; commit: string }[] = await Bun.file(path.join(tasksDir, "candidates.json")).json()
const holdout = [...new Set(candidates.map((candidate) => candidate.repo))].flatMap((repo) =>
  shuffle(
    candidates.filter((candidate) => candidate.repo === repo).map((candidate) => candidate.commit),
    SEED,
  )
    .slice(0, PER_REPO)
    .map((commit) => ({ repo, commit })),
)

await Bun.write(
  output,
  JSON.stringify(
    {
      seed: SEED,
      per_repo: PER_REPO,
      holdout,
      development: candidates
        .filter((candidate) => !holdout.some((task) => task.commit === candidate.commit))
        .map((candidate) => ({ repo: candidate.repo, commit: candidate.commit })),
    },
    null,
    2,
  ) + "\n",
)
