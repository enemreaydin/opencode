// Picks the hold-out tasks: 10 knip tasks, seeded random, from study/tasks/candidates.json.
// Usage: bun study/scripts/pick-holdout.ts
// Writes study/tasks/holdout.json. Hold-out tasks are used once, at the end (see EVALUATION_PLAN.md).
// Second draw (developer decision 2026-11-29: knip only, 40 candidates). The first draw (5 es-toolkit + 5 knip,
// seed 20261129, this script at commit b9e760bffc) is kept as holdout-v1.json and never run; its 5 knip tasks were
// never run or looked at and are back in the pool.
import path from "path"
import { parseArgs } from "util"
import { shuffle } from "./shuffle"

// Not a seed used before (candidate order 20261128, hold-out v1 20261129, pilot 20261130).
const SEED = 20261201
const REPO = "knip"
const COUNT = 10

const tasksDir = path.join(import.meta.dir, "../tasks")
const output = Bun.file(path.join(tasksDir, "holdout.json"))
const args = parseArgs({ options: { round: { type: "string", default: "1" }, write: { type: "boolean", default: false } } }).values
if (args.round === "2") {
  await drawRoundTwo()
  process.exit(0)
}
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

// Round 2 (developer decision 2026-11-29, EVALUATION_PLAN.md Changes): 10 more hold-out tasks from the round-2
// candidates (human solution with at least 2 source hunks), so the hold-out grows to 20. The first 10 stay as they are.
// Usage: bun study/scripts/pick-holdout.ts --round 2 [--write]. Without --write it only prints the draw.
async function drawRoundTwo() {
  // Not a seed used before (also not metrics.ts tie-breaks 20261202).
  const seed = 20261203
  const count = 10
  const split: {
    holdout: { repo: string; commit: string; round?: number }[]
    development: { repo: string; commit: string; round?: number }[]
    round_2?: unknown
  } = await output.json()
  if (split.round_2) throw new Error("the round-2 hold-out is already in study/tasks/holdout.json; it is picked only once")
  const known = new Set([...split.holdout, ...split.development].map((task) => task.commit))
  const all: { repo: string; commit: string; round?: number; task_text: { subject: string } }[] = await Bun.file(
    path.join(tasksDir, "candidates.json"),
  ).json()
  const pool = all.filter((candidate) => candidate.repo === REPO && candidate.round === 2)
  if (pool.some((candidate) => known.has(candidate.commit))) throw new Error("a round-2 candidate is already in holdout.json")
  const drawn = shuffle(
    pool.map((candidate) => candidate.commit),
    seed,
  ).slice(0, count)
  console.log(`seed ${seed}: ${drawn.length} of ${pool.length} round-2 candidates`)
  for (const commit of drawn)
    console.log(`  ${commit.slice(0, 8)} ${pool.find((candidate) => candidate.commit === commit)?.task_text.subject}`)
  if (!args.write) return
  await Bun.write(
    output,
    JSON.stringify(
      {
        ...split,
        holdout: [...split.holdout, ...drawn.map((commit) => ({ repo: REPO, commit, round: 2 }))],
        development: [
          ...split.development,
          ...pool.filter((candidate) => !drawn.includes(candidate.commit)).map((candidate) => ({ repo: REPO, commit: candidate.commit, round: 2 })),
        ],
        round_2: { seed, count, pool: "candidates.json entries with round 2" },
      },
      null,
      2,
    ) + "\n",
  )
}
