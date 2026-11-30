// Static signals per source hunk (CLAUDE.md "Signal details"), from the saved session and diff only. Never uses the
// human solution: it is the answer key and does not exist in real use.
// - ungrounded_identifier (critical) = 1 if the hunk's added lines contain at least one target name that appears in
//   nothing the agent saw: the task text, tool outputs before the agent first wrote the name (its own text and its own
//   files read back do not count), or the repository at the parent commit. A name the agent declares itself in its
//   source changes (a type property, a variable, a function) counts as grounded and is shown as "defined by the agent".
//   Targets: string values (not import paths), property names read (`x.name`), object keys, environment variables.
//   Names shorter than 3 characters and a small allowlist are filtered.
// - out_of_scope = 1 if the hunk changes existing lines (not only adds) in a file that the task text does not name and
//   that contains none of the functions the task names (its signatures and the names it writes in backticks).
// Usage: bun study/scripts/static-signals.ts --run <run dir> [--out <dir>] [--task-repos <dir>]
import fs from "fs"
import os from "os"
import path from "path"
import { parseArgs } from "util"
import ts from "typescript"
import { isSourceHunk, parseHunks, type Hunk } from "./diff-hunks"
import { git, repoNamed } from "./repos"

export type Target = { name: string; line: number; kind: "string" | "property" | "key" | "env" }

const ALLOWLIST = new Set(["NODE_ENV", "CI", "HOME", "PATH", "PWD", "TERM", "true", "false", "null", "undefined"])
const SCRIPT = /\.[cm]?[jt]sx?$/

// Target names on the given lines of a file. TypeScript and JavaScript through the AST; JSON and YAML keys and quoted
// values by pattern; Markdown only its `code spans`.
export function extractTargets(file: string, text: string, lines: Set<number>): Target[] {
  if (SCRIPT.test(file)) return scriptTargets(text, lines)
  return text.split("\n").flatMap((content, index) => {
    if (!lines.has(index + 1)) return []
    const line = index + 1
    if (file.endsWith(".md")) return [...content.matchAll(/`([^`\s]+)`/g)].map((match) => ({ name: match[1]!, line, kind: "string" as const }))
    return [
      ...[...content.matchAll(/["']?([\w@./-]+)["']?\s*:(?:\s|$)/g)].map((match) => ({ name: match[1]!, line, kind: "key" as const })),
      ...[...content.matchAll(/"([^"\s]+)"|'([^'\s]+)'/g)].map((match) => ({ name: match[1] ?? match[2]!, line, kind: "string" as const })),
    ]
  }).filter(isTarget)
}

function scriptTargets(text: string, lines: Set<number>) {
  const source = ts.createSourceFile("file.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const lineOf = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
  const found: Target[] = []
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) found.push({ name: node.text, line: lineOf(node), kind: "string" })
    // `process.env` itself is not a target; the name read from it is an env variable.
    const envObject = /^(process\.env|import\.meta\.env|Bun\.env)$/
    if (ts.isPropertyAccessExpression(node) && !envObject.test(node.getText(source))) {
      const env = envObject.test(node.expression.getText(source))
      found.push({ name: node.name.text, line: lineOf(node.name), kind: env ? "env" : "property" })
    }
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && ts.isIdentifier(node.name))
      found.push({ name: node.name.text, line: lineOf(node.name), kind: "key" })
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found.filter((target) => lines.has(target.line)).filter(isTarget)
}

function isTarget(target: Target) {
  return target.name.length >= 3 && !/\s/.test(target.name) && /[A-Za-z]/.test(target.name) && !ALLOWLIST.has(target.name)
}

// Names the agent declares in its source changes: variables, functions, classes, types, interface and type-literal
// properties, enum members and parameters on added lines.
export function definedNames(text: string, lines: Set<number>) {
  const source = ts.createSourceFile("file.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const names = new Set<string>()
  const visit = (node: ts.Node) => {
    const declared =
      ts.isVariableDeclaration(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isPropertySignature(node) ||
      ts.isEnumMember(node) ||
      ts.isParameter(node) ||
      // Class methods and fields (Changes 2026-11-30); an object literal's methods and keys stay targets.
      ((ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(node)) && ts.isClassLike(node.parent)) ||
      (ts.isBindingElement(node) && inParameter(node))
    const name = declared ? (node as ts.NamedDeclaration).name : undefined
    if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) && lines.has(source.getLineAndCharacterOfPosition(name.getStart(source)).line + 1))
      names.add(name.text)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return names
}

// A destructured name of a parameter, `({ a, b: [c] }) => …`, at any depth of the pattern.
function inParameter(node: ts.BindingElement): boolean {
  const parent = node.parent.parent
  if (ts.isParameter(parent)) return true
  return ts.isBindingElement(parent) && inParameter(parent)
}

export type Session = {
  messages: { content?: { type: string; name: string; time?: { created?: number }; state?: { input: unknown; content: unknown } }[] }[]
}

// Every tool call of the exported sessions (main session and subagents), in the order they were made. Exported parts
// carry time.created (not time.start), so subagent calls interleave with the main session's calls.
export function toolCalls(sessions: Session[]) {
  return sessions
    .flatMap((session) => session.messages.flatMap((message) => message.content ?? []))
    .filter((part) => part.type === "tool")
    .toSorted((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0))
    .map((part) => ({ name: part.name, input: part.state?.input, output: outputText(part.state?.content) }))
}

// Tool calls in time order: each output is a source for the names the agent writes later. A name's first write is the
// first writing call (write, edit, patch, or a shell command) whose input contains it.
export function seenBySession(parts: { name: string; input: unknown; output: string }[]) {
  const writing = (part: { name: string }) => ["write", "edit", "patch", "apply_patch", "multiedit", "shell"].includes(part.name)
  return {
    outputs: parts.map((part) => part.output),
    inputs: parts.map((part) => (writing(part) ? JSON.stringify(part.input) : "")),
  }
}

type Context = { task: string; outputs: string[]; inputs: string[]; existing: Set<string>; defined: Set<string> }

// A brace pattern (`railway.{json,toml}`, `{,src/}app`) is grounded when every name it expands to is: the agent
// composes such globs from names it saw (developer decision 2026-11-29, after the Railway pilot flagged one).
export function grounding(name: string, context: Context) {
  const alternatives = expandBraces(name)
  if (alternatives.length === 1) return groundingOf(name, context)
  const statuses = alternatives.map((alternative) => groundingOf(alternative, context))
  if (statuses.includes("ungrounded")) return "ungrounded"
  if (statuses.includes("defined by the agent")) return "defined by the agent"
  return `grounded: ${[...new Set(statuses.map((status) => status.replace("grounded: ", "")))].join(", ")}`
}

// Expands every `{a,b}` group (no nesting): `railway.{json,toml}` → railway.json, railway.toml.
export function expandBraces(name: string): string[] {
  const group = name.match(/\{([^{}]*,[^{}]*)\}/)
  if (!group || group.index === undefined) return [name]
  const before = name.slice(0, group.index)
  const after = name.slice(group.index + group[0].length)
  return group[1]!.split(",").flatMap((option) => expandBraces(before + option + after))
}

function groundingOf(name: string, context: Context) {
  if (context.task.includes(name)) return "grounded: task text"
  const firstWrite = context.inputs.findIndex((input) => input.includes(name))
  const before = firstWrite === -1 ? context.outputs : context.outputs.slice(0, firstWrite)
  if (before.some((output) => output.includes(name))) return "grounded: tool output"
  if (context.existing.has(name)) return "grounded: existing code"
  if (context.defined.has(name)) return "defined by the agent"
  return "ungrounded"
}

// The task names a file by its path or, when the base name is not generic (index.*), by its base name.
export function outOfScope(hunk: Hunk, fileText: string, taskText: string, taskFunctions: string[]) {
  if (hunk.removed === 0) return { value: 0, reason: "only adds lines" }
  const base = path.basename(hunk.file)
  const named =
    taskText.includes(hunk.file) ||
    (!/^index\./.test(base) && taskText.includes(base)) ||
    taskText.includes(path.join(path.basename(path.dirname(hunk.file)), base))
  if (named) return { value: 0, reason: "file named in the task" }
  const functions = taskFunctions.filter((name) => new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(fileText))
  if (functions.length) return { value: 0, reason: `file contains ${functions.join(", ")}` }
  return { value: 1, reason: "changes existing lines in a file the task does not name" }
}

export function taskFunctions(taskText: string, signatures: { name: string }[]) {
  const backticked = [...taskText.matchAll(/`([A-Za-z_$][\w$]*)(?:\(\))?`/g)].map((match) => match[1]!)
  return [...new Set([...signatures.map((item) => item.name), ...backticked])]
}

if (import.meta.main) await main()

async function main() {
  const studyDir = path.join(import.meta.dir, "..")
  const outside = path.join(studyDir, "../..")
  const args = parseArgs({
    options: {
      run: { type: "string" },
      out: { type: "string" },
      "task-repos": { type: "string", default: path.join(outside, "task-repos") },
    },
  }).values
  if (!args.run) throw new Error("usage: bun study/scripts/static-signals.ts --run <run dir>")
  const runDir = path.resolve(args.run)
  const meta: { task: string; repo: string; commit: string; parent: string } = await Bun.file(path.join(runDir, "meta.json")).json()
  const repo = repoNamed(meta.repo)
  const source = path.resolve(args["task-repos"], repo.name)
  const candidates: { commit: string; task_text: { text: string }; signatures: { name: string }[] }[] = await Bun.file(
    path.join(studyDir, "tasks", "candidates.json"),
  ).json()
  const candidate = candidates.find((item) => item.commit === meta.commit)!
  const taskText = candidate.task_text.text
  const patch = fs.readFileSync(path.join(runDir, "diff.patch"), "utf8")
  const hunks = parseHunks(patch).filter((hunk) => isSourceHunk(repo, hunk))
  const files = finalFiles(source, meta.parent, path.join(runDir, "diff.patch"), [...new Set(parseHunks(patch).map((hunk) => hunk.file))])

  const seen = seenBySession(toolCalls(await Bun.file(path.join(runDir, "session.json")).json()))

  const addedBy = (file: string) => new Set(hunks.filter((hunk) => hunk.file === file).flatMap((hunk) => hunk.addedLines))
  const defined = new Set(
    [...files.keys()].filter((file) => SCRIPT.test(file) && hunks.some((hunk) => hunk.file === file)).flatMap((file) => [...definedNames(files.get(file)!, addedBy(file))]),
  )
  const targets = hunks.map((hunk) => extractTargets(hunk.file, files.get(hunk.file) ?? "", new Set(hunk.addedLines)))
  const existing = existingNames(source, meta.parent, [...new Set(targets.flat().flatMap((target) => expandBraces(target.name)))])
  const functions = taskFunctions(taskText, candidate.signatures)
  const context = { task: taskText, outputs: seen.outputs, inputs: seen.inputs, existing, defined }

  const result = {
    task: meta.task,
    task_functions: functions,
    hunks: hunks.map((hunk, index) => {
      const named = targets[index]!.map((target) => ({ ...target, status: grounding(target.name, context) }))
      const scope = outOfScope(hunk, files.get(hunk.file) ?? "", taskText, functions)
      return {
        file: hunk.file,
        index: hunk.index,
        new_start: hunk.newStart,
        added: hunk.added,
        removed: hunk.removed,
        ungrounded_identifier: named.some((target) => target.status === "ungrounded") ? 1 : 0,
        targets: named.filter((target, position) => named.findIndex((item) => item.name === target.name) === position),
        out_of_scope: scope.value,
        out_of_scope_reason: scope.reason,
      }
    }),
  }
  const outDir = path.resolve(args.out ?? path.join(studyDir, "results", "signals", meta.task))
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, "static.json"), JSON.stringify(result, null, 2) + "\n")
  for (const hunk of result.hunks)
    console.log(
      `  ${hunk.file}#${hunk.index}: ungrounded ${hunk.ungrounded_identifier}` +
        (hunk.ungrounded_identifier ? ` (${hunk.targets.filter((target) => target.status === "ungrounded").map((target) => target.name).join(", ")})` : "") +
        `, out_of_scope ${hunk.out_of_scope} (${hunk.out_of_scope_reason})`,
    )
  console.log(`  → ${path.join(outDir, "static.json")}`)
}

// The agent's final version of each changed file: the parent's version with diff.patch applied, in a scratch repo
// (no install needed). Only regular files are read: a symlink the agent added (knip-a75309ed links a fixture's
// node_modules entry to a folder) is skipped, like a deleted file (Changes 2026-11-30).
export function finalFiles(source: string, parent: string, patch: string, files: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "static-signals-"))
  git(dir, "init", "-q")
  for (const file of files) {
    // cat-file, not show: for a missing path with brackets ("[id].tsx", knip-1abd9e18) git show prints nothing and
    // exits 0, so a file the agent added would be written empty here and its patch would not apply.
    const content = Bun.spawnSync(["git", "cat-file", "blob", `${parent}:${file}`], { cwd: source })
    if (!content.success) continue
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content.stdout)
  }
  // An empty diff (the agent changed nothing, knip-97afba1e) has nothing to apply.
  if (fs.statSync(patch).size > 0) git(dir, "apply", "--binary", patch)
  const result = new Map(
    files.filter((file) => fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false })?.isFile()).map((file) => [file, fs.readFileSync(path.join(dir, file), "utf8")]),
  )
  fs.rmSync(dir, { recursive: true, force: true })
  return result
}

// Which of the names occur anywhere in the repository at the parent commit (git grep, fixed strings).
export function existingNames(source: string, parent: string, names: string[]) {
  if (!names.length) return new Set<string>()
  const result = Bun.spawnSync(["git", "grep", "-h", "-o", "-F", ...names.flatMap((name) => ["-e", name]), parent], { cwd: source, stdout: "pipe" })
  return new Set(result.stdout.toString().split("\n").filter(Boolean))
}

function outputText(content: unknown) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part: { text?: string }) => part.text ?? "").join("\n")
}
