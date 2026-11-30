// Learned weights (developer decision 2026-11-30), a second system next to the pre-registered equal weights in
// weights.json, which stays as it is. For each scored signal, on the source hunks of the eligible development tasks:
// lift = rate on buggy hunks / rate on clean hunks, with 0.5 added to each of the four counts (fired and not fired,
// on buggy and on clean hunks), so a rate is (fired + 0.5) / (hunks + 1). Weight = ln(lift); a signal with lift <= 1
// gets weight 0. There is no critical flag: the ungrounded identifier is an ordinary weighted signal.
// The counts come from the development evaluation (results/evaluation/development.json, signals.per_signal), so the
// learned system's development results are in-sample.
// Usage: bun study/scripts/learn-weights.ts   (writes study/weights-learned.json)
import fs from "fs"
import path from "path"

export type SignalCounts = { on_buggy: number; on_clean: number }

export function learnWeights(perSignal: Record<string, SignalCounts>, buggy: number, clean: number) {
  const signals = Object.fromEntries(
    Object.entries(perSignal).map(([name, counts]) => {
      const lift = (counts.on_buggy + 0.5) / (buggy + 1) / ((counts.on_clean + 0.5) / (clean + 1))
      return [name, { fired_on_buggy: counts.on_buggy, fired_on_clean: counts.on_clean, lift, weight: lift > 1 ? Math.log(lift) : 0 }]
    }),
  )
  return {
    critical: [] as string[],
    weights: Object.fromEntries(Object.entries(signals).map(([name, item]) => [name, item.weight])),
    learned_from: { buggy_hunks: buggy, clean_hunks: clean, signals },
  }
}

if (import.meta.main) {
  const studyDir = path.join(import.meta.dir, "..")
  const report: { signals: { eligible_buggy_hunks: number; eligible_clean_hunks: number; per_signal: Record<string, SignalCounts> } } = await Bun.file(
    path.join(studyDir, "results", "evaluation", "development.json"),
  ).json()
  const learned = learnWeights(report.signals.per_signal, report.signals.eligible_buggy_hunks, report.signals.eligible_clean_hunks)
  const out = path.join(studyDir, "weights-learned.json")
  fs.writeFileSync(
    out,
    JSON.stringify(
      {
        note: "Learned on the eligible development tasks (in-sample there); weights.json holds the pre-registered equal weights. See learn-weights.ts.",
        ...learned,
      },
      null,
      2,
    ) + "\n",
  )
  for (const [name, item] of Object.entries(learned.learned_from.signals))
    console.log(`${name.padEnd(22)} buggy ${item.fired_on_buggy}/${learned.learned_from.buggy_hunks}  clean ${item.fired_on_clean}/${learned.learned_from.clean_hunks}  lift ${item.lift.toFixed(2)}  weight ${item.weight.toFixed(3)}`)
  console.log(`→ ${out}`)
}
