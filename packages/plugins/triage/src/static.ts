// Static signals for a live project, mirroring study/scripts/static-signals.ts main() step by step with its exported
// functions. Only the inputs differ: the agent's final files are read from the working tree (the study rebuilds them
// from the parent commit plus diff.patch, which gives the same text), the task text is the user's messages, and there
// are no task signatures (the study's come from candidates.json; live tasks only name functions in backticks).
import fs from "fs"
import path from "path"
import type { Hunk } from "../../../../study/scripts/diff-hunks.ts"
import { definedNames, expandBraces, extractTargets, grounding, outOfScope, seenBySession, taskFunctions } from "../../../../study/scripts/static-signals.ts"

const SCRIPT = /\.[cm]?[jt]sx?$/

export function staticSignals(input: {
  root: string
  base: string
  hunks: Hunk[]
  task: string
  parts: { name: string; input: unknown; output: string }[]
}) {
  const files = new Map(
    [...new Set(input.hunks.map((hunk) => hunk.file))]
      .filter((file) => fs.existsSync(path.join(input.root, file)))
      .map((file) => [file, fs.readFileSync(path.join(input.root, file), "utf8")]),
  )
  const seen = seenBySession(input.parts)
  const addedBy = (file: string) => new Set(input.hunks.filter((hunk) => hunk.file === file).flatMap((hunk) => hunk.addedLines))
  const defined = new Set(
    [...files.keys()].filter((file) => SCRIPT.test(file) && input.hunks.some((hunk) => hunk.file === file)).flatMap((file) => [...definedNames(files.get(file)!, addedBy(file))]),
  )
  const targets = input.hunks.map((hunk) => extractTargets(hunk.file, files.get(hunk.file) ?? "", new Set(hunk.addedLines)))
  const existing = existingNames(input.root, input.base, [...new Set(targets.flat().flatMap((target) => expandBraces(target.name)))])
  const functions = taskFunctions(input.task, [])
  const context = { task: input.task, outputs: seen.outputs, inputs: seen.inputs, existing, defined }
  return input.hunks.map((hunk, index) => {
    const named = targets[index].map((target) => ({ ...target, status: grounding(target.name, context) }))
    const scope = outOfScope(hunk, files.get(hunk.file) ?? "", input.task, functions)
    return {
      id: `${hunk.file}#${hunk.index}`,
      ungrounded_identifier: named.some((target) => target.status === "ungrounded") ? 1 : 0,
      identifiers: named.filter((target, position) => named.findIndex((item) => item.name === target.name) === position),
      out_of_scope: scope.value,
      scope_reason: scope.reason,
    }
  })
}

// As static-signals.ts existingNames: which names occur anywhere in the repository at the base commit.
function existingNames(root: string, base: string, names: string[]) {
  if (!names.length) return new Set<string>()
  const result = Bun.spawnSync(["git", "grep", "-h", "-o", "-F", ...names.flatMap((name) => ["-e", name]), base], { cwd: root, stdout: "pipe" })
  return new Set(result.stdout.toString().split("\n").filter(Boolean))
}
