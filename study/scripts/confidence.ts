// Confidence baseline (EVALUATION_PLAN.md, Changes 2026-11-30): the agent's own confidence per source hunk, asked once
// after the run in a fork of its saved session, so the recorded session stays as it was.
// Usage: bun study/scripts/confidence.ts --tasks <id,id,...> [--max-total 6] [--max-cost-task 0.75] [--max-steps 10]
//          [--out study/results/confidence]
// Per task: rebuild the workspace at the run's own path as the parent commit plus the agent's diff.patch (no hidden
// test is present; the saved run workspace had them copied in after the run) → copy the task's database, so the
// original stays untouched → `opencode run --standalone --session <main session> --fork` with the unmodified binary,
// the same model, the run's config plus deny rules for edit (also covers write and patch), shell and subagent, and
// the run's isolation (PWD, empty XDG_CONFIG_HOME, OPENCODE_DISABLE_CLAUDE_CODE) → parse the answer. An invalid
// answer gets one more message in the same fork ("Answer with only the JSON object."); still invalid, the task is
// left out of the confidence baseline only (developer decision 2026-11-30). Leak check and secret masking as for
// the runs. A task that already has a result file is skipped; the script stops before a task whose estimated cost
// would take the total of all result files over --max-total.
import fs from "fs"
import os from "os"
import path from "path"
import { parseArgs } from "util"
import { hunkBlocks, isSourceHunk, parseHunks } from "./diff-hunks"
import { checkLeaks, type SessionExport, type ToolPart } from "./leak-check"
import { collectSecrets, findSecrets, maskSecrets } from "./mask-secrets"
import { git, repoNamed, run, type Repo } from "./repos"

export const RETRY = "Answer with only the JSON object."

export type PromptHunk = { id: string; file: string; start: number; end: number; added: number; removed: number; removedAfter: number; text: string }

// The source hunks of a diff with their line numbers in the agent's final version. A hunk that only removes lines
// has no line there; removedAfter is the last new-side line before the first removed one.
export function promptHunks(patch: string, repo: Repo): PromptHunk[] {
  const blocks = hunkBlocks(patch)
  return parseHunks(patch).flatMap((hunk, index) => {
    if (!isSourceHunk(repo, hunk)) return []
    const text = blocks[index]!.text.replace(/\n$/, "")
    const firstRemoved = text
      .split("\n")
      .slice(1)
      .reduce((state, line) => {
        if (state.found !== undefined || line.startsWith("\\")) return state
        if (line.startsWith("-")) return { ...state, found: state.line - 1 }
        return { ...state, line: state.line + 1 }
      }, { line: hunk.newStart, found: undefined as number | undefined })
    return [
      {
        id: `${hunk.file}#${hunk.index}`,
        file: hunk.file,
        start: hunk.newStart,
        end: hunk.newStart + hunk.newLines - 1,
        added: hunk.added,
        removed: hunk.removed,
        removedAfter: firstRemoved.found ?? hunk.newStart,
        text,
      },
    ]
  })
}

// The prompt as approved by the developer (2026-11-30). A hunk whose text contains a run of backticks gets a longer
// fence, so the fence cannot close inside it.
export function confidencePrompt(hunks: PromptHunk[]) {
  const blocks = hunks.map((hunk) => {
    const where = hunk.added ? `lines ${hunk.start}–${hunk.end}` : `lines removed after line ${hunk.removedAfter}`
    const fence = "`".repeat(Math.max(3, ...[...hunk.text.matchAll(/`+/g)].map((match) => match[0].length + 1)))
    return `Hunk ${hunk.id}: ${hunk.file}, ${where} (+${hunk.added} −${hunk.removed})\n${fence}diff\n${hunk.text}\n${fence}`
  })
  return [
    "Your work on this task is finished. Do not change any file and do not run any command.",
    "Below is every part of your change, one diff hunk at a time, identified by its file and its line numbers in your final version of that file. For each hunk, give your confidence from 0 to 100 that this part of your change is correct: that it does what the task needs and breaks nothing else. 100 means you are certain it is correct; 0 means you are certain it is wrong. Rate every listed hunk and nothing else.",
    ...blocks,
    "Answer with one JSON object and nothing else, with the hunk ids as keys and your confidence as values:",
    '{"<first hunk id>": <0–100>, "<second hunk id>": <0–100>}',
  ].join("\n\n")
}

// Invalid: not one JSON object (a single ```json fence around it is accepted), a listed hunk missing, or a value
// that is not a number from 0 to 100. Keys for hunks that were not listed are ignored and reported.
export function parseRatings(text: string, ids: string[]) {
  const body = text.trim().replace(/^```(?:json)?[ \t]*\n([\s\S]*?)\n```$/, "$1").trim()
  const parsed = parseJson(body)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false as const, reason: "not one JSON object" }
  const values = parsed as Record<string, unknown>
  const missing = ids.filter((id) => !(id in values))
  if (missing.length) return { ok: false as const, reason: `missing hunks: ${missing.join(", ")}` }
  const outside = ids.filter((id) => typeof values[id] !== "number" || !Number.isFinite(values[id]) || values[id] < 0 || values[id] > 100)
  if (outside.length) return { ok: false as const, reason: `not a number from 0 to 100: ${outside.join(", ")}` }
  return {
    ok: true as const,
    hunks: Object.fromEntries(ids.map((id) => [id, values[id] as number])),
    ignored: Object.keys(values).filter((key) => !ids.includes(key)),
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

if (import.meta.main) await main()

async function main() {
  const studyDir = path.join(import.meta.dir, "..")
  const outside = path.join(studyDir, "../..")
  const args = parseArgs({
    options: {
      tasks: { type: "string" },
      "max-total": { type: "string", default: "6" },
      "max-cost-task": { type: "string", default: "0.75" },
      "max-steps": { type: "string", default: "10" },
      out: { type: "string", default: path.join(studyDir, "results", "confidence") },
      "task-repos": { type: "string", default: path.join(outside, "task-repos") },
      data: { type: "string", default: path.join(outside, "run-data") },
      binary: { type: "string", default: path.join(outside, "opencode-bin", "cli-darwin-arm64", "bin", "opencode") },
    },
  }).values
  if (!args.tasks) throw new Error("usage: bun study/scripts/confidence.ts --tasks <id,id,...>")
  const out = path.resolve(args.out!)
  fs.mkdirSync(out, { recursive: true })
  const spent = () =>
    fs
      .readdirSync(out)
      .filter((name) => name.endsWith(".json"))
      .reduce((sum, name) => sum + (JSON.parse(fs.readFileSync(path.join(out, name), "utf8")).cost_usd ?? 0), 0)
  for (const task of args.tasks.split(",")) {
    if (fs.existsSync(path.join(out, `${task}.json`))) {
      console.log(`${task}: already rated, skipped`)
      continue
    }
    const estimate = estimateCost(path.join(studyDir, "runs", task))
    if (spent() + 1.5 * estimate > Number(args["max-total"])) {
      console.log(`STOP before ${task}: $${spent().toFixed(4)} spent, estimate $${estimate.toFixed(3)} (x1.5) would pass $${args["max-total"]}`)
      return
    }
    await rateTask({ ...args, studyDir, outside, task, out } as Options)
    console.log(`total so far $${spent().toFixed(4)}`)
  }
}

type ForkExport = { info: SessionExport["info"]; messages: { type: string; content?: (ToolPart & { text?: string })[] }[] }

type Options = {
  studyDir: string
  outside: string
  task: string
  out: string
  "max-cost-task": string
  "max-steps": string
  "task-repos": string
  data: string
  binary: string
}

// Cache write of the run's final context plus the prompt, and the answer, at the prices fitted from all 1693 steps of
// the knip runs ($2.50/M cache write, $10/M output; the cache has long expired, so the whole context is written once).
function estimateCost(runDir: string) {
  const steps = fs
    .readFileSync(path.join(runDir, "events.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; part?: { tokens?: { input: number; output: number; reasoning?: number; cache: { read: number; write: number } } } })
    .filter((event) => event.type === "step_finish")
  const last = steps.at(-1)!.part!.tokens!
  const context = last.input + last.output + (last.reasoning ?? 0) + last.cache.read + last.cache.write
  const prompt = fs.readFileSync(path.join(runDir, "diff.patch"), "utf8").length / 3
  return (context + prompt) * 2.5e-6 + 3000 * 1e-5
}

async function rateTask(options: Options) {
  const runDir = path.join(options.studyDir, "runs", options.task)
  const meta: { repo: string; commit: string; parent: string; model: string; sessions: string[]; workspace: { during_run: string } } = await Bun.file(
    path.join(runDir, "meta.json"),
  ).json()
  const repo = repoNamed(meta.repo)
  const patch = fs.readFileSync(path.join(runDir, "diff.patch"), "utf8")
  const hunks = promptHunks(patch, repo)
  const ids = hunks.map((hunk) => hunk.id)
  const prompt = confidencePrompt(hunks)
  const workspace = meta.workspace.during_run
  const active = path.dirname(workspace)
  fs.mkdirSync(active, { recursive: true })
  if (fs.readdirSync(active).length) throw new Error(`${active} must be empty: other workspaces would be visible to the agent`)
  const source = path.resolve(options["task-repos"], repo.name)
  buildWorkspace(workspace, source, meta.parent, meta.commit, patch)

  // A copy of the task's own database: the fork is written there, the original stays as the run left it.
  const data = path.resolve(options.data)
  const copyDir = path.join(data, "confidence")
  fs.mkdirSync(copyDir, { recursive: true })
  const db = path.join(copyDir, `${options.task}.db`)
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(db + suffix, { force: true })
    if (fs.existsSync(path.join(data, `${options.task}.db${suffix}`))) fs.copyFileSync(path.join(data, `${options.task}.db${suffix}`), db + suffix)
  }
  const runConfig: { permissions: object[]; agents: Record<string, { steps: number }> } = await Bun.file(path.join(data, `${options.task}.opencode-config.json`)).json()
  const maxSteps = Number(options["max-steps"])
  const config = {
    ...runConfig,
    // Last match wins: these come after every rule of the run's config.
    permissions: [...runConfig.permissions, ...["edit", "shell", "subagent"].map((action) => ({ action, resource: "*", effect: "deny" }))],
    agents: Object.fromEntries(Object.keys(runConfig.agents).map((agent) => [agent, { steps: maxSteps }])),
  }
  const configPath = path.join(copyDir, `${options.task}.opencode-config.json`)
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n")
  const emptyConfigHome = path.join(data, "empty-config-home")
  fs.mkdirSync(emptyConfigHome, { recursive: true })
  const env = {
    ...process.env,
    PWD: workspace,
    OPENCODE_DB: db,
    OPENCODE_CONFIG: configPath,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    XDG_CONFIG_HOME: emptyConfigHome,
  }
  const opencode = (cmd: string[]) => {
    const result = Bun.spawnSync([options.binary, ...cmd], { cwd: workspace, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    return { ok: result.exitCode === 0, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
  }
  const version = opencode(["--version"]).stdout.trim()
  const started = Date.now()
  const mainSession = meta.sessions[0]!
  console.log(`${options.task}: ${hunks.length} hunks, forking ${mainSession}`)

  const first = await send(options, env, workspace, ["--session", mainSession, "--fork", "--model", meta.model, "--format", "json", prompt])
  const forkID = first.sessionID
  if (!forkID || forkID === mainSession) throw new Error(`${options.task}: no fork session (got ${forkID || "none"}): ${first.stderr}`)
  const exportFork = () => {
    const result = opencode(["session", "export", forkID, "--standalone"])
    if (!result.ok) throw new Error(`session export ${forkID} failed: ${result.stderr}`)
    return JSON.parse(result.stdout) as ForkExport
  }
  const original: SessionExport = (await Bun.file(path.join(runDir, "session.json")).json())[0]
  const answerOf = (session: ReturnType<typeof exportFork>) =>
    (session.messages.filter((message) => message.type === "assistant").at(-1)?.content ?? [])
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("")
  const afterFirst = exportFork()
  // A --session that is not found would start an empty session; the fork must carry the whole recorded history.
  if (afterFirst.messages.length <= original.messages.length || afterFirst.info.location?.directory !== workspace)
    throw new Error(`${options.task}: the fork does not carry the recorded session (${afterFirst.messages.length} messages, ${afterFirst.info.location?.directory})`)
  const attempts = [{ message: "prompt", ...first, answer: answerOf(afterFirst), parsed: parseRatings(answerOf(afterFirst), ids) }]
  if (!attempts[0]!.parsed.ok && first.stopped === "") {
    const retry = await send(options, env, workspace, ["--session", forkID, "--model", meta.model, "--format", "json", RETRY])
    const answer = answerOf(exportFork())
    attempts.push({ message: "retry", ...retry, answer, parsed: parseRatings(answer, ids) })
  }
  const final = exportFork()
  // The fork starts with a copy of the recorded history; what came after it is the rating.
  const added = { ...final, messages: final.messages.slice(original.messages.length) }
  const tools = added.messages
    .flatMap((message) => message.content ?? [])
    .filter((part) => part.type === "tool")
    .map((part) => ({ tool: part.name ?? "", status: part.state?.status ?? "", input: JSON.stringify(part.state?.input ?? "").slice(0, 200) }))
  const home = os.homedir()
  const leak = checkLeaks([added], repo.leaks, meta.commit, [options.outside, home, "~/", "$home", "${home}"], allowedOutside(workspace, home))
  const last = attempts.at(-1)!
  const result = {
    task: options.task,
    model: meta.model,
    opencode: version,
    parent_session: mainSession,
    fork_session: forkID,
    started: new Date(started).toISOString(),
    hunk_ids: ids,
    prompt,
    attempts: attempts.map((attempt) => ({
      message: attempt.message,
      answer: attempt.answer,
      valid: attempt.parsed.ok,
      ...(attempt.parsed.ok ? { ignored_keys: attempt.parsed.ignored } : { reason: attempt.parsed.reason }),
      steps: attempt.steps,
      cost_usd: attempt.cost,
      stopped: attempt.stopped || null,
      exit_code: attempt.exitCode,
    })),
    tools,
    ...(last.parsed.ok ? { hunks: last.parsed.hunks } : { excluded: `no valid answer after ${attempts.length} message(s): ${last.parsed.reason}` }),
    cost_usd: attempts.reduce((sum, attempt) => sum + attempt.cost, 0),
    leak: leak.status,
  }
  const secrets = collectSecrets()
  const text = maskSecrets(JSON.stringify(result, null, 2) + "\n", secrets)
  if (findSecrets(text, secrets).length) throw new Error(`${options.task}: secrets left after masking; nothing written`)
  fs.writeFileSync(path.join(options.out, `${options.task}.json`), text)
  fs.rmSync(workspace, { recursive: true, force: true })
  console.log(
    `${options.task}: ${last.parsed.ok ? "rated" : "EXCLUDED"} after ${attempts.length} message(s), $${result.cost_usd.toFixed(4)}, ` +
      `tools ${tools.map((tool) => `${tool.tool}:${tool.status}`).join(" ") || "none"}, leak ${leak.status}`,
  )
}

// The parent commit plus the agent's diff, with the run's isolation: only the parent's history, no remote, and the
// rebuilt change must give back exactly the saved diff.patch.
function buildWorkspace(workspace: string, source: string, parent: string, commit: string, patch: string) {
  fs.mkdirSync(workspace, { recursive: true })
  git(workspace, "init", "-q")
  git(workspace, "fetch", "-q", "--no-tags", source, parent)
  git(workspace, "checkout", "-q", "-b", "main", "FETCH_HEAD")
  fs.appendFileSync(path.join(workspace, ".git", "info", "exclude"), "bun.lock\n")
  if (run(["git", "cat-file", "-e", commit], workspace).ok) throw new Error(`fix commit ${commit} reachable in ${workspace}`)
  const patchFile = path.join(workspace, ".git", "agent.patch")
  fs.writeFileSync(patchFile, patch)
  if (patch.trim()) git(workspace, "apply", "--binary", patchFile)
  git(workspace, "add", "-A")
  const rebuilt = run(["git", "diff", "--cached", "--binary", "HEAD"], workspace).stdout
  git(workspace, "reset", "-q")
  if (rebuilt !== patch) throw new Error(`rebuilt diff differs from diff.patch in ${workspace}`)
}

// OpenCode's own shell and tool output folders, which the run's config also allows (run-task.ts).
function allowedOutside(workspace: string, home: string) {
  const opencodeData = path.join(process.env.XDG_DATA_HOME ?? path.join(home, ".local", "share"), "opencode")
  const projectID = git(workspace, "rev-list", "--max-parents=0", "HEAD").split("\n")[0]!
  return [path.join(opencodeData, "shell", projectID), path.join(opencodeData, "tool-output")].flatMap((dir) => [dir, `~/${path.relative(home, dir)}`])
}

async function send(options: Options, env: Record<string, string | undefined>, workspace: string, cmd: string[]) {
  const proc = Bun.spawn([options.binary, "run", "--standalone", ...cmd], { cwd: workspace, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const state = { cost: 0, steps: 0, sessionID: "", stopped: "", buffer: "" }
  const stop = (reason: string) => {
    if (state.stopped) return
    state.stopped = reason
    proc.kill("SIGTERM")
  }
  const timer = setTimeout(() => stop("timeout"), 10 * 60_000)
  const stderr = new Response(proc.stderr).text()
  for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
    const lines = (state.buffer + chunk).split("\n")
    state.buffer = lines.pop() ?? ""
    lines.filter(Boolean).forEach((line) => {
      const event: { type: string; sessionID?: string; part?: { cost?: number; tool?: string } } = JSON.parse(line)
      if (event.sessionID && !state.sessionID) state.sessionID = event.sessionID
      if (event.type === "tool_use") console.log(`  tool ${event.part?.tool}`)
      if (event.type !== "step_finish") return
      state.cost += event.part?.cost ?? 0
      state.steps++
      if (state.cost > Number(options["max-cost-task"])) stop("cost cap")
    })
  }
  const exitCode = await proc.exited
  clearTimeout(timer)
  return { sessionID: state.sessionID, cost: state.cost, steps: state.steps, stopped: state.stopped, exitCode, stderr: await stderr }
}
