// Self-disagreement probe (checkpoint 1): do independent versions of a function the agent changed behave differently
// from the agent's version on real calls?
// Usage: bun study/scripts/disagreement-probe.ts --run <run dir> --file <repo path> --max-cost <usd>
//          [--functions a,b] [--versions 3] [--model claude-sonnet-5-5] [--look-for label=regex ...] [--tests <regex>]
//          [--concurrency 6] [--probe-dir <dir>] [--out <dir>] [--task-repos <dir>]
// Steps: probe workspace = parent commit + the agent's diff.patch (hidden tests absent) → find the top-level functions
// the agent changed or added in --file → wrap them and record every call (arguments, return value or thrown error)
// while running the repo's test files one by one → replay the agent's version twice (nondeterminism check) →
// generate --versions independent versions per function with the Claude API → replay them and compare with the
// agent's version (deep equality, errors by class) → write the report to --out.
// Generation context (CLAUDE.md "Signal details", 2026-11-29): task text, the repo's instruction file, the agent's tool
// calls and results before its first file change, and the file with every changed function shown in its parent version
// and every added function with an empty body. The agent's version is never shown.
import fs from "fs"
import os from "os"
import path from "path"
import { parseArgs } from "util"
import ts from "typescript"
import { collectSecrets, findSecrets, maskSecrets } from "./mask-secrets"
import { git, install, repoNamed, run } from "./repos"

// Claude Sonnet 5.5 per 1M tokens (models.dev, 2026-11-28).
const PRICE = { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 }
const MAX_TOKENS = 16_000

export type FunctionInfo = {
  name: string
  kind: "function" | "variable"
  exported: boolean
  start: number
  end: number
  bodyStart: number
  nameStart: number
  nameEnd: number
  text: string
  header: string
}

export type ToolCall = { name: string; input: unknown; output: string }

// Top-level functions: `function f() {}` and `const f = (...) => {}` / `const f = function () {}`, exported or not.
// Functions nested inside them count as part of the enclosing function.
export function findFunctions(text: string) {
  const file = ts.createSourceFile("file.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  return file.statements.flatMap((statement): FunctionInfo[] => {
    const exported = !!ts.getModifiers(statement as ts.HasModifiers)?.some((item) => item.kind === ts.SyntaxKind.ExportKeyword)
    const info = (kind: FunctionInfo["kind"], name: ts.Identifier, body: ts.Node) => ({
      name: name.text,
      kind,
      exported,
      start: statement.getStart(file),
      end: statement.end,
      bodyStart: body.getStart(file),
      nameStart: name.getStart(file),
      nameEnd: name.end,
      text: text.slice(statement.getStart(file), statement.end),
      header: text.slice(statement.getStart(file), body.getStart(file)).trim(),
    })
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) return [info("function", statement.name, statement.body)]
    if (!ts.isVariableStatement(statement) || statement.declarationList.declarations.length !== 1) return []
    const declaration = statement.declarationList.declarations[0]
    const init = declaration.initializer
    if (!ts.isIdentifier(declaration.name) || !init || !(ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return []
    return [info("variable", declaration.name, init.body)]
  })
}

export function changedFunctions(parentText: string, agentText: string) {
  const parent = new Map(findFunctions(parentText).map((item) => [item.name, item]))
  return findFunctions(agentText).flatMap((item) => {
    const before = parent.get(item.name)
    if (!before) return [{ ...item, change: "added" as const, parentText: undefined }]
    if (before.text !== item.text) return [{ ...item, change: "changed" as const, parentText: before.text }]
    return []
  })
}

// The file the generator sees: changed functions in their parent version, added functions with an empty body.
export function contextFile(agentText: string, changed: ReturnType<typeof changedFunctions>) {
  return replaceRanges(
    agentText,
    changed.map((item) => ({
      start: item.start,
      end: item.end,
      text: item.parentText ?? `${item.header} {\n  // body removed\n}${item.kind === "variable" ? ";" : ""}`,
    })),
  )
}

// Wraps the named functions so each top-level call appends one line to $PROBE_RECORD. Arguments are encoded before
// the call (a function may mutate them). A recursive call goes through the wrapper but is not recorded.
// A wrapped `function f` loses hoisting: module code that calls f above its declaration would fail.
export function instrument(text: string, names: string[]) {
  const targets = findFunctions(text).filter((item) => names.includes(item.name))
  const edited = replaceRanges(
    text,
    targets.map((item) => {
      const statement = text.slice(item.start, item.end)
      const renamed =
        statement.slice(0, item.nameStart - item.start) + `__probeOriginal_${item.name}` + statement.slice(item.nameEnd - item.start)
      return {
        start: item.start,
        end: item.end,
        text:
          (item.exported ? renamed.replace(/^export\s+/, "") : renamed) +
          `\n${item.exported ? "export " : ""}const ${item.name} = __probeRecord(${JSON.stringify(item.name)}, __probeOriginal_${item.name});`,
      }
    }),
  )
  return [
    `import __probeFs from "node:fs";`,
    `const __probeEncode = ${probeEncode.toString()};`,
    `const __probeState = { depth: 0 };`,
    `const __probeRecord = ${RECORDER}`,
    edited,
  ].join("\n")
}

const RECORDER = `(name, fn) => function (...args) {
  const file = process.env.PROBE_RECORD;
  if (!file || __probeState.depth > 0) return fn.apply(this, args);
  const encodedArgs = __probeEncode(args);
  const write = (outcome) =>
    __probeFs.appendFileSync(file, '{"fn":' + JSON.stringify(name) + ',"test":' + JSON.stringify(process.env.PROBE_TEST ?? "") + ',"args":' + encodedArgs + ',"outcome":' + __probeEncode(outcome) + "}\\n");
  const thrown = (error) => ({ threw: { class: error?.constructor?.name ?? typeof error, message: String(error?.message ?? error) } });
  __probeState.depth++;
  try {
    const result = fn.apply(this, args);
    if (result instanceof Promise) return result.then((value) => (write({ returned: value }), value), (error) => { write(thrown(error)); throw error; });
    write({ returned: result });
    return result;
  } catch (error) {
    write(thrown(error));
    throw error;
  } finally {
    __probeState.depth--;
  }
};`

// JSON that keeps undefined, functions (by property name), Map, Set, Date, RegExp and bigint. Injected into the
// instrumented file through toString(), so it must not use anything outside its own body.
export function probeEncode(value: unknown) {
  return JSON.stringify(value, function (this: Record<string, unknown>, key: string, item: unknown) {
    const raw = this[key]
    if (raw instanceof Date) return { $probe: "date", value: raw.toISOString() }
    if (item === undefined) return { $probe: "undefined" }
    if (typeof item === "function") return { $probe: "function", key }
    if (typeof item === "bigint") return { $probe: "bigint", value: String(item) }
    if (item instanceof Map) return { $probe: "map", entries: [...item.entries()] }
    if (item instanceof Set) return { $probe: "set", values: [...item] }
    if (item instanceof RegExp) return { $probe: "regexp", source: item.source, flags: item.flags }
    return item
  })
}

// Recorded function arguments come back as working stand-ins where the function is known: knip passes `readFile`
// (WorkspaceWorker.readRawFile, a plain read). Any other function throws when called, which shows up in the replay.
const STAND_INS: Record<string, (...args: never[]) => unknown> = {
  readFile: (file: string) => fs.readFileSync(file, "utf8"),
}

export function probeDecode(text: string) {
  return JSON.parse(text, (_key, item) => {
    if (!item || typeof item !== "object" || !("$probe" in item)) return item
    if (item.$probe === "undefined") return undefined
    if (item.$probe === "date") return new Date(item.value)
    if (item.$probe === "bigint") return BigInt(item.value)
    if (item.$probe === "map") return new Map(item.entries)
    if (item.$probe === "set") return new Set(item.values)
    if (item.$probe === "regexp") return new RegExp(item.source, item.flags)
    return (
      STAND_INS[item.key] ??
      (() => {
        throw new Error(`probe: function argument "${item.key}" was not recorded`)
      })
    )
  })
}

export type Outcome = { returned?: unknown; threw?: { class: string; message?: string } }

// Deep equality on return values; thrown errors are equal when their class is.
export function sameOutcome(a: Outcome, b: Outcome) {
  if (a.threw || b.threw) return a.threw?.class === b.threw?.class
  return Bun.deepEquals(a.returned, b.returned)
}

// Same elements in another order: knip treats inputs as a set, so this is reported apart from real differences.
export function sameIgnoringOrder(a: Outcome, b: Outcome) {
  if (!Array.isArray(a.returned) || !Array.isArray(b.returned)) return false
  return Bun.deepEquals(a.returned.map(canonical).sort(), b.returned.map(canonical).sort())
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value && typeof value === "object" && !(value instanceof Map) && !(value instanceof Set))
    return `{${Object.keys(value)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(",")}}`
  return probeEncode(value) ?? "undefined"
}

// The agent's tool calls up to (not including) its first file change: after that, outputs can contain its own code.
export function callsBeforeFirstChange(calls: ToolCall[]) {
  const first = calls.findIndex(
    (call) =>
      ["write", "edit", "patch", "apply_patch", "multiedit"].includes(call.name) ||
      (call.name === "shell" && changesFiles(String((call.input as { command?: string })?.command ?? ""))),
  )
  return first === -1 ? calls : calls.slice(0, first)
}

function changesFiles(command: string) {
  const redirect = command.replace(/\d?>&\d|>\s*\/dev\/null/g, "")
  return /(^|[^\d])>/.test(redirect) || /\b(mkdir|touch|tee|rm|mv|cp|patch)\b|\bsed\s+-i|\bgit\s+(apply|checkout|restore|stash)\b/.test(redirect)
}

export function extractCode(response: string, name: string) {
  return [...response.matchAll(/```(?:ts|typescript|tsx)?\n([\s\S]*?)```/g)]
    .map((match) => match[1])
    .find((code) => findFunctions(code).some((item) => item.name === name))
}

export function replaceRanges(text: string, edits: { start: number; end: number; text: string }[]) {
  return [...edits].sort((a, b) => b.start - a.start).reduce((result, edit) => result.slice(0, edit.start) + edit.text + result.slice(edit.end), text)
}

if (import.meta.main && process.argv[2] === "replay") await replay(process.argv[3], process.argv[4], process.argv[5])
if (import.meta.main && process.argv[2] !== "replay") await probe()

// Child process: imports one version of the file and replays the recorded calls on its __probeTarget export.
async function replay(modulePath: string, callsFile: string, outFile: string) {
  const target: (...args: unknown[]) => unknown = (await import(modulePath)).__probeTarget
  const lines = fs.readFileSync(callsFile, "utf8").split("\n").filter(Boolean)
  const outcomes: string[] = []
  for (const line of lines) {
    const call: { args: unknown[] } = probeDecode(line)
    outcomes.push(probeEncode(await outcomeOf(() => target(...call.args))))
  }
  fs.writeFileSync(outFile, outcomes.join("\n") + "\n")
}

async function outcomeOf(work: () => unknown): Promise<Outcome> {
  try {
    return { returned: await work() }
  } catch (error) {
    return { threw: { class: error instanceof Error ? error.constructor.name : typeof error, message: String(error instanceof Error ? error.message : error) } }
  }
}

async function probe() {
  const studyDir = path.join(import.meta.dir, "..")
  const outside = path.join(studyDir, "../..")
  const args = parseArgs({
    options: {
      run: { type: "string" },
      file: { type: "string" },
      "max-cost": { type: "string" },
      functions: { type: "string" },
      versions: { type: "string", default: "3" },
      model: { type: "string", default: "claude-sonnet-5-5" },
      "look-for": { type: "string", multiple: true, default: [] },
      tests: { type: "string" },
      concurrency: { type: "string", default: "6" },
      "probe-dir": { type: "string" },
      out: { type: "string" },
      "task-repos": { type: "string", default: path.join(outside, "task-repos") },
    },
    allowPositionals: true,
  }).values
  if (!args.run || !args.file || !args["max-cost"])
    throw new Error("usage: bun study/scripts/disagreement-probe.ts --run <run dir> --file <repo path> --max-cost <usd>")
  const runDir = path.resolve(args.run)
  const meta: { task: string; repo: string; commit: string; parent: string; isolation: { instruction_files: string[] }; workspace: { during_run: string } } =
    await Bun.file(path.join(runDir, "meta.json")).json()
  const repo = repoNamed(meta.repo)
  const candidates: { commit: string; task_text: { text: string } }[] = await Bun.file(path.join(studyDir, "tasks", "candidates.json")).json()
  const taskText = candidates.find((item) => item.commit === meta.commit)?.task_text.text
  if (!taskText) throw new Error(`no candidate for ${meta.commit}`)
  const source = path.resolve(args["task-repos"], repo.name)
  const probeDir = path.resolve(args["probe-dir"] ?? path.join(outside, "run-data", "probe", meta.task))
  const workspace = path.join(probeDir, "workspace")
  const outDir = path.resolve(args.out ?? path.join(studyDir, "results", "disagreement-probe", meta.task))
  if (fs.existsSync(outDir)) throw new Error(`${outDir} already exists`)
  const maxCost = Number(args["max-cost"])
  const lookFor = args["look-for"].map((item) => ({ label: item.slice(0, item.indexOf("=")), pattern: new RegExp(item.slice(item.indexOf("=") + 1)) }))

  // 1. Probe workspace: the agent's diff is committed on top of the parent, so the file can always be restored.
  if (!fs.existsSync(workspace)) {
    fs.mkdirSync(workspace, { recursive: true })
    git(workspace, "init", "-q")
    git(workspace, "fetch", "-q", "--no-tags", source, meta.parent)
    git(workspace, "checkout", "-q", "-b", "main", "FETCH_HEAD")
    fs.appendFileSync(path.join(workspace, ".git", "info", "exclude"), "bun.lock\n")
    git(workspace, "apply", "--binary", path.join(runDir, "diff.patch"))
    git(workspace, "add", "-A")
    git(workspace, "-c", "user.name=probe", "-c", "user.email=probe@localhost", "commit", "-q", "-m", "agent diff")
    install(repo, workspace)
  }
  git(workspace, "checkout", "-q", "--", ".")
  const added = git(source, "diff", "--no-renames", "--name-status", "--diff-filter=A", meta.parent, meta.commit)
    .split("\n")
    .map((line) => line.split("\t")[1])
    .filter((file) => file && repo.isTestSupport(file) && fs.existsSync(path.join(workspace, file)))
  if (added.length) throw new Error(`hidden test files present in the probe workspace: ${added.join(", ")}`)

  // 2. Functions the agent changed or added.
  const agentText = fs.readFileSync(path.join(workspace, args.file), "utf8")
  const parentText = git(source, "show", `${meta.parent}:${args.file}`)
  const changed = changedFunctions(parentText, agentText)
  const targets = changed.filter((item) => !args.functions || args.functions.split(",").includes(item.name))
  console.log(`functions changed or added in ${args.file}: ${changed.map((item) => `${item.name} (${item.change})`).join(", ") || "none"}`)
  if (!targets.length) throw new Error("no target functions")

  // 3. Record calls while running each test file in its own process (so every call knows its test file).
  const testRoot = path.join(workspace, repo.testRoot)
  const testFiles = git(workspace, "ls-files")
    .split("\n")
    .filter((file) => repo.isTestFile(file) && (!args.tests || new RegExp(args.tests).test(file)))
  const recordDir = path.join(probeDir, "record")
  fs.rmSync(recordDir, { recursive: true, force: true })
  fs.mkdirSync(recordDir, { recursive: true })
  fs.writeFileSync(path.join(workspace, args.file), instrument(agentText, targets.map((item) => item.name)))
  console.log(`recording: ${testFiles.length} test files, ${args.concurrency} at a time`)
  const testRuns: { file: string; exit: number | null; failed: number; passed: number }[] = []
  const queue = testFiles.map((file, index) => ({ file, index }))
  await Promise.all(
    Array.from({ length: Number(args.concurrency) }, async () => {
      while (queue.length) {
        const item = queue.shift()!
        const report = path.join(recordDir, `${item.index}.report`)
        const child = Bun.spawn(repo.command([item.file], report), {
          cwd: testRoot,
          env: { ...process.env, PROBE_RECORD: path.join(recordDir, `${item.index}.jsonl`), PROBE_TEST: item.file },
          stdout: "ignore",
          stderr: "ignore",
          timeout: 180_000,
        })
        const exit = await child.exited
        const results = fs.existsSync(report) && Bun.file(report).size ? repo.parse(fs.readFileSync(report, "utf8"), workspace) : new Map()
        const statuses = [...results.values()]
        testRuns.push({ file: item.file, exit, failed: statuses.filter((status) => status === "failed").length, passed: statuses.filter((status) => status === "passed").length })
      }
    }),
  )
  git(workspace, "checkout", "-q", "--", args.file)
  const recorded = fs
    .readdirSync(recordDir)
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => fs.readFileSync(path.join(recordDir, name), "utf8").split("\n").filter(Boolean))
    .map((line) => ({ line, call: JSON.parse(line) as { fn: string; test: string; args: unknown; outcome: unknown } }))
  console.log(
    `recorded ${recorded.length} calls; test files with failing tests: ${testRuns.filter((item) => item.failed).length} of ${testRuns.length}`,
  )

  // 4-5. Per function: agent twice, then generate and replay the versions.
  const secrets = collectSecrets()
  const sessions: { messages: { content?: { type: string; name: string; state?: { input: unknown; content: unknown } }[] }[] }[] =
    await Bun.file(path.join(runDir, "session.json")).json()
  const seen = callsBeforeFirstChange(
    sessions[0].messages
      .flatMap((message) => message.content ?? [])
      .filter((part) => part.type === "tool")
      .map((part) => ({ name: part.name, input: part.state?.input, output: outputText(part.state?.content) })),
  )
  const instructions = meta.isolation.instruction_files
    .map((file) => path.relative(meta.workspace.during_run, file))
    .map((file) => `${file}:\n${git(source, "show", `${meta.parent}:${file}`)}`)
  const context = [
    `You are working in a git repository at ${meta.workspace.during_run}. Your task:\n\n${taskText}`,
    `Instructions from the repository:\n\n${instructions.join("\n\n")}`,
    `What you looked at so far (tool calls and their results):\n\n` +
      seen.map((call) => `### ${call.name} ${JSON.stringify(call.input)}\n${call.output}`).join("\n\n"),
  ].join("\n\n---\n\n")
  const shownFile = contextFile(agentText, changed)
  const dir = path.dirname(path.join(workspace, args.file))
  const base = path.basename(args.file).replace(/\.[cm]?[jt]sx?$/, "")
  const spend = { usd: 0, calls: 0 }
  fs.mkdirSync(outDir, { recursive: true })
  const write = (name: string, text: string) => {
    const masked = maskSecrets(text, secrets)
    if (findSecrets(masked, secrets).length) throw new Error(`secrets left after masking in ${name}`)
    fs.writeFileSync(path.join(outDir, name), masked)
  }
  write("context.txt", context)
  write("calls.jsonl", recorded.map((item) => item.line).join("\n") + "\n")
  write("test-runs.json", JSON.stringify(testRuns.sort((a, b) => a.file.localeCompare(b.file)), null, 2) + "\n")

  const report = []
  for (const target of targets) {
    const calls = recorded.filter((item) => item.call.fn === target.name)
    const callsFile = path.join(probeDir, `${target.name}.calls.jsonl`)
    fs.writeFileSync(callsFile, calls.map((item) => item.line).join("\n") + "\n")
    const byTest = Object.entries(Object.groupBy(calls, (item) => item.call.test)).map(([test, items]) => ({ test, calls: items?.length ?? 0 }))
    console.log(`${target.name}: ${calls.length} calls from ${byTest.length} test files`)
    if (!calls.length) {
      report.push({ function: target.name, change: target.change, calls: 0, note: "no calls recorded; not generated" })
      continue
    }
    const replayVersion = (label: string, text: string) => {
      const modulePath = path.join(dir, `${base}.probe-${label}.ts`)
      fs.writeFileSync(modulePath, `${text}\nexport const __probeTarget = ${target.name};\n`)
      const out = path.join(probeDir, `${target.name}.${label}.outcomes.jsonl`)
      fs.rmSync(out, { force: true })
      const result = run(["bun", import.meta.path, "replay", modulePath, callsFile, out], testRoot)
      fs.rmSync(modulePath)
      if (!result.ok || !fs.existsSync(out)) return { error: result.stderr.split("\n").slice(-15).join("\n") }
      return { outcomes: fs.readFileSync(out, "utf8").split("\n").filter(Boolean).map((line) => probeDecode(line) as Outcome) }
    }
    const agentRuns = [replayVersion("agent-1", agentText), replayVersion("agent-2", agentText)]
    const agentA = agentRuns[0].outcomes
    const agentB = agentRuns[1].outcomes
    if (!agentA || !agentB) throw new Error(`agent replay failed for ${target.name}: ${agentRuns[0].error ?? agentRuns[1].error}`)
    const recordedOutcomes = calls.map((item) => probeDecode(JSON.stringify(item.call.outcome)) as Outcome)
    const nondeterministic = agentA.some((outcome, index) => !sameOutcome(outcome, agentB[index]))
    const replayMatchesRecording = agentA.filter((outcome, index) => sameOutcome(outcome, recordedOutcomes[index])).length

    const instruction =
      `File ${args.file} (current content):\n\n\`\`\`ts\n${shownFile}\n\`\`\`\n\n` +
      `Write the function \`${target.name}\` so that the task is done. Keep its name and signature:\n\n\`\`\`ts\n${target.header}\n\`\`\`\n\n` +
      `Reply with the complete new top-level statement that defines \`${target.name}\`, in a single \`\`\`ts code block. ` +
      `Put any helper code inside the function. Do not change other code in the file.`
    write(`${target.name}.prompt.txt`, `${context}\n\n---\n\n${instruction}`)
    const versions = []
    for (const index of Array.from({ length: Number(args.versions) }, (_, i) => i + 1)) {
      // Worst case for one more call: the whole context uncached plus the full output budget.
      const worst = ((context.length + instruction.length) / 3) * (PRICE.cacheWrite / 1e6) + MAX_TOKENS * (PRICE.output / 1e6)
      if (spend.usd + worst > maxCost) {
        versions.push({ version: index, note: `skipped: cost cap $${maxCost} (spent $${spend.usd.toFixed(4)})` })
        continue
      }
      const response = await generate(args.model, context, instruction)
      spend.usd += response.cost
      spend.calls++
      write(`${target.name}.v${index}.response.txt`, response.text)
      const code = extractCode(response.text, target.name)
      console.log(`  v${index}: $${response.cost.toFixed(4)}, stop ${response.stop}, ${code ? "code found" : "NO CODE"}`)
      if (!code) {
        versions.push({ version: index, cost_usd: response.cost, usage: response.usage, note: "no code block defining the function" })
        continue
      }
      write(`${target.name}.v${index}.ts`, code)
      const statement = findFunctions(agentText).find((item) => item.name === target.name)!
      const replayed = replayVersion(`v${index}`, replaceRanges(agentText, [{ start: statement.start, end: statement.end, text: code }]))
      versions.push({
        version: index,
        cost_usd: response.cost,
        usage: response.usage,
        stop_reason: response.stop,
        look_for: Object.fromEntries(lookFor.map((item) => [item.label, item.pattern.test(code)])),
        ...(replayed.outcomes ? compare(calls, agentA, replayed.outcomes) : { note: "version failed to load or run", error: replayed.error }),
      })
    }
    report.push({
      function: target.name,
      change: target.change,
      calls: calls.length,
      calls_by_test: byTest,
      nondeterministic,
      agent_replay_matches_recording: `${replayMatchesRecording}/${calls.length}`,
      agent_look_for: Object.fromEntries(lookFor.map((item) => [item.label, item.pattern.test(target.text)])),
      versions,
    })
  }
  const summary = {
    task: meta.task,
    file: args.file,
    model: args.model,
    versions_per_function: Number(args.versions),
    changed: changed.map((item) => ({ name: item.name, change: item.change })),
    test_files: testRuns.length,
    test_files_with_failures: testRuns.filter((item) => item.failed).map((item) => item.file),
    recorded_calls: recorded.length,
    context_tool_calls: seen.length,
    cost_usd: spend.usd,
    api_calls: spend.calls,
    functions: report,
  }
  write("report.json", JSON.stringify(summary, null, 2) + "\n")
  console.log(JSON.stringify(summary, null, 2))
}

function compare(calls: { call: { test: string; args: unknown } }[], agent: Outcome[], version: Outcome[]) {
  const differing = agent
    .map((outcome, index) => ({ index, agent: outcome, version: version[index] }))
    .filter((item) => !sameOutcome(item.agent, item.version))
  const orderOnly = differing.filter((item) => sameIgnoringOrder(item.agent, item.version))
  return {
    same: agent.length - differing.length,
    different: differing.length - orderOnly.length,
    order_only: orderOnly.length,
    differences: differing
      .filter((item) => !orderOnly.includes(item))
      .slice(0, 8)
      .map((item) => ({
        call: item.index,
        test: calls[item.index].call.test,
        input: inputHint(calls[item.index].call.args),
        ...outcomeDiff(item.agent, item.version),
      })),
  }
}

// The string-valued top-level fields of each argument (for knip: configFilePath, configFileDir, cwd, isProduction).
function inputHint(args: unknown) {
  if (!Array.isArray(args)) return args
  return args.map((arg) =>
    arg && typeof arg === "object"
      ? Object.fromEntries(Object.entries(arg).filter(([, value]) => ["string", "boolean"].includes(typeof value) && String(value).length < 200))
      : arg,
  )
}

function outcomeDiff(agent: Outcome, version: Outcome) {
  if (agent.threw || version.threw || !Array.isArray(agent.returned) || !Array.isArray(version.returned))
    return { agent: agent.threw ?? agent.returned, version: version.threw ?? version.returned }
  const agentItems = agent.returned.map(canonical)
  const versionItems = version.returned.map(canonical)
  return {
    only_agent: agentItems.filter((item) => !versionItems.includes(item)),
    only_version: versionItems.filter((item) => !agentItems.includes(item)),
  }
}

function outputText(content: unknown) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part: { text?: string }) => part.text ?? "").join("\n")
}

// One Messages API call with plain fetch (developer decision 2026-11-29: no new dependency). Temperature is not sent:
// 1.0 is Sonnet 5.5's default and it rejects other values. The shared context is cached across the versions; caching
// does not change sampling, so the versions stay independent.
async function generate(model: string, context: string, instruction: string) {
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": apiKey(), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: MAX_TOKENS,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: context, cache_control: { type: "ephemeral" } },
            { type: "text", text: instruction },
          ],
        },
      ],
    }),
  })
  const body: {
    content?: { type: string; text?: string }[]
    stop_reason?: string
    usage?: { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number }
    error?: { message: string }
  } = await response.json()
  if (!response.ok || !body.usage) throw new Error(`Messages API ${response.status}: ${body.error?.message}`)
  const usage = body.usage
  const cost =
    (usage.input_tokens * PRICE.input +
      usage.output_tokens * PRICE.output +
      (usage.cache_creation_input_tokens ?? 0) * PRICE.cacheWrite +
      (usage.cache_read_input_tokens ?? 0) * PRICE.cacheRead) /
    1e6
  const text = (body.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n")
  return { text, cost, usage, stop: body.stop_reason }
}

// The key OpenCode uses (its auth.json), or ANTHROPIC_API_KEY. Never printed or written.
function apiKey() {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY
  const file = path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"), "opencode", "auth.json")
  const auth: { anthropic?: { key?: string } } = JSON.parse(fs.readFileSync(file, "utf8"))
  if (!auth.anthropic?.key) throw new Error("no Anthropic key in OpenCode's auth.json or ANTHROPIC_API_KEY")
  return auth.anthropic.key
}
