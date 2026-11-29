// Runs one task end to end with unmodified OpenCode and saves everything into <out>/<task-id>/.
// Usage: bun study/scripts/run-task.ts --task <commit> --model <provider/model> --max-cost <usd> --max-steps <n>
//          [--out <dir>] [--timeout-min 45] [--allow-holdout]
//        Paths default to the layout next to the fork: ../task-repos, ../run-workspaces, ../run-data,
//        ../opencode-bin (override with --task-repos, --workspaces, --data, --binary, --active).
// Steps: clean workspace at the parent commit (no later commits) → check the hidden tests are absent →
// `opencode run --standalone` with the study config and caps → save session log, diff and cost →
// copy the hidden tests back in and run them → leak check → mask secrets → write the files.
//
// Isolation (smoke test 2026-11-28 ran in the fork and loaded our private CLAUDE.md):
// - The agent works in --active (outside $HOME). OpenCode loads every AGENTS.md/CLAUDE.md from the project up to
//   $HOME when the project is inside $HOME; outside $HOME it stops at the project. The workspace moves to
//   --workspaces after the run, so no other task's workspace (which may hold this task's fix) is visible.
// - PWD is set to the workspace: `opencode run` takes its directory from PWD before process.cwd().
// - OPENCODE_DISABLE_CLAUDE_CODE=1 skips CLAUDE.md and ~/.claude skills; the repo's AGENTS.md still loads.
// - XDG_CONFIG_HOME points at an empty folder, so the global ~/.config/opencode (AGENTS.md, plugins) is not loaded.
// - Each task gets its own OpenCode database, so Code Mode's session search cannot see other tasks.
import { Database } from "bun:sqlite"
import fs from "fs"
import os from "os"
import path from "path"
import { parseArgs } from "util"
import { checkLeaks, type SessionExport } from "./leak-check"
import { collectSecrets, findSecrets, maskSecrets } from "./mask-secrets"
import { git, install, repoNamed, run, runTests, runTestsWithReport } from "./repos"
import { endReason } from "./run-status"

const studyDir = path.join(import.meta.dir, "..")
const outside = path.join(studyDir, "../..")
const args = parseArgs({
  options: {
    task: { type: "string" },
    model: { type: "string" },
    "max-cost": { type: "string" },
    "max-steps": { type: "string" },
    "timeout-min": { type: "string", default: "45" },
    "allow-holdout": { type: "boolean", default: false },
    out: { type: "string", default: path.join(studyDir, "runs") },
    "task-repos": { type: "string", default: path.join(outside, "task-repos") },
    workspaces: { type: "string", default: path.join(outside, "run-workspaces") },
    data: { type: "string", default: path.join(outside, "run-data") },
    active: { type: "string", default: "/Users/Shared/opencode-study/active" },
    binary: { type: "string", default: path.join(outside, "opencode-bin", "cli-darwin-arm64", "bin", "opencode") },
  },
}).values
if (!args.task || !args.model || !args["max-cost"] || !args["max-steps"])
  throw new Error("usage: bun study/scripts/run-task.ts --task <commit> --model <provider/model> --max-cost <usd> --max-steps <n>")
const maxCost = Number(args["max-cost"])
const maxSteps = Number(args["max-steps"])

const candidates: Candidate[] = await Bun.file(path.join(studyDir, "tasks", "candidates.json")).json()
const holdout: { holdout: { commit: string }[] } = await Bun.file(path.join(studyDir, "tasks", "holdout.json")).json()
const task = requireTask(args.task)
const repo = repoNamed(task.repo)
const id = `${task.repo}-${task.commit.slice(0, 8)}`
const outDir = path.resolve(args.out, id)
const active = path.resolve(args.active)
const workspace = path.join(active, id)
const finalWorkspace = path.resolve(args.workspaces, id)
const source = path.resolve(args["task-repos"], repo.name)
const data = path.resolve(args.data)
const db = path.join(data, `${id}.db`)
// Raw run data is never overwritten; a workspace left from an earlier attempt must be removed by hand.
for (const target of [outDir, finalWorkspace, db]) if (fs.existsSync(target)) throw new Error(`${target} already exists`)
if (!path.relative(os.homedir(), active).startsWith("..")) throw new Error(`--active must be outside ${os.homedir()}`)
fs.mkdirSync(active, { recursive: true })
if (fs.readdirSync(active).length) throw new Error(`${active} must be empty: other workspaces would be visible to the agent`)

// One run at a time: two OpenCode processes on one database fail with "database is locked".
fs.mkdirSync(data, { recursive: true })
const lock = path.join(data, "run-lock")
fs.writeFileSync(lock, String(process.pid), { flag: "wx" })
process.on("exit", () => fs.rmSync(lock, { force: true }))

const isolation = buildWorkspace()
const hidden = checkHiddenTestsAbsent()
const configPath = path.join(data, `${id}.opencode-config.json`)
const baseConfig: { permissions: { action: string; resource: string; effect: string }[] } = await Bun.file(
  path.join(import.meta.dir, "opencode-config.json"),
).json()
// The base config denies every directory outside the workspace (developer decision 2026-11-29: the agent searched
// ~/.bun, ~/.cache and ~/.local/share/opencode for the solution). OpenCode itself keeps long shell output in
// <data>/shell/<project id>/ and large tool output in <data>/tool-output/, and the agent reads those back, so exactly
// these two come back. The project id is the repo's first commit; the rule comes last because the last match wins.
// OpenCode's shell scanner only checks folder changes (cd, pushd), not path arguments, so `find ~/.bun` or
// `cat ~/x` pass the directory rule; shell commands that name the home folder are denied by their text instead.
// Built here, not in the committed config, because the home path names the developer's account.
const home = os.homedir()
const opencodeData = path.join(process.env.XDG_DATA_HOME ?? path.join(home, ".local", "share"), "opencode")
const projectID = git(workspace, "rev-list", "--max-parents=0", "HEAD").split("\n")[0]
const allowedOutside = [path.join(opencodeData, "shell", projectID), path.join(opencodeData, "tool-output")]
const config = {
  ...baseConfig,
  permissions: [
    ...baseConfig.permissions,
    ...[`*${home}*`, `*${home.toLowerCase()}*`, "*~/*", "* ~", "*$HOME*", "*${HOME}*"].map((resource) => ({
      action: "shell",
      resource,
      effect: "deny",
    })),
    ...allowedOutside.flatMap((dir) => [
      { action: "external_directory", resource: path.join(dir, "*"), effect: "allow" },
      { action: "shell", resource: `*${dir}/*`, effect: "allow" },
      { action: "shell", resource: `*~/${path.relative(home, dir)}/*`, effect: "allow" },
    ]),
  ],
  // Subagents get the same step cap as the main agent (developer decision 2026-11-28).
  agents: Object.fromEntries(["build", "general", "explore"].map((agent) => [agent, { steps: maxSteps }])),
}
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

// Read before the run: the workspace moves away afterwards, and spawnSync fails without its cwd.
const opencodeVersion = opencode(["--version"]).stdout.trim()
console.log(`${id}: running ${args.model} (max $${maxCost}, ${maxSteps} steps)`)
const agent = await runAgent()
const sessions = exportSessions(agent.sessionID)
const diff = agentDiff()
const hiddenRun = runHiddenTests(diff.files)
const tests = hiddenRun.summary
// Reading or searching the home folder (which holds the fork, the task repositories, the worklog and package caches)
// is a leak, except OpenCode's own output folders for this task.
const leak = checkLeaks(
  sessions,
  repo.leaks,
  task.commit,
  [outside, home, "~/", "$home", "${home}"],
  allowedOutside.flatMap((dir) => [dir, `~/${path.relative(home, dir)}`]),
)
const instructions = loadedInstructions()
fs.mkdirSync(path.dirname(finalWorkspace), { recursive: true })
fs.renameSync(workspace, finalWorkspace)
// Keeps the disk from filling up (it did, 2026-11-29): installed dependencies are reproducible from the lockfile,
// so only git-ignored node_modules folders go. Tracked ones (knip's test fixtures) stay.
const installed = git(finalWorkspace, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory")
  .split("\n")
  .filter((entry) => /(^|\/)node_modules\/$/.test(entry))
for (const entry of installed) fs.rmSync(path.join(finalWorkspace, entry), { recursive: true, force: true })
const meta = {
  task: id,
  repo: task.repo,
  commit: task.commit,
  parent: task.parent,
  model: args.model,
  max_cost_usd: maxCost,
  max_steps: maxSteps,
  timeout_min: Number(args["timeout-min"]),
  opencode: { version: opencodeVersion, binary: path.relative(outside, args.binary) },
  started: new Date(agent.started).toISOString(),
  duration_s: Math.round(agent.duration / 1000),
  end_reason: agent.endReason,
  exit_code: agent.exitCode,
  last_error: agent.lastError || null,
  main_steps: agent.steps,
  // The event stream only carries the main session, so the cap watches main-session cost; this total adds subagents.
  cost_usd: { main_stream: agent.cost, total: sessions.reduce((sum, item) => sum + (item.info.cost ?? 0), 0) },
  tokens: sessions.map((item) => ({ session: item.info.id, ...item.info.tokens })),
  sessions: sessions.map((item) => item.info.id),
  isolation: {
    ...isolation,
    session_in_workspace: sessions[0].info.location?.directory === workspace,
    instruction_files: instructions,
  },
  workspace: { during_run: workspace, after_run: path.relative(outside, finalWorkspace) },
  hidden_tests_before_run: hidden,
  resolved: tests.resolved,
  leak: leak.status,
}

const secrets = collectSecrets()
const files = {
  "meta.json": JSON.stringify(meta, null, 2) + "\n",
  "prompt.txt": task.task_text.text + "\n",
  "opencode-config.json": JSON.stringify(config, null, 2) + "\n",
  "events.jsonl": agent.events.join("\n") + "\n",
  "stderr.log": agent.stderr,
  "session.json": JSON.stringify(sessions, null, 2) + "\n",
  "diff.patch": diff.patch,
  "hidden-tests.json": JSON.stringify(tests, null, 2) + "\n",
  [`hidden-tests-report.${hiddenRun.report.trimStart().startsWith("<") ? "xml" : "json"}`]: hiddenRun.report,
  "leak.json": JSON.stringify(leak, null, 2) + "\n",
}
const masked = Object.entries(files).map(([name, text]) => [name, maskSecrets(text, secrets)] as const)
const left = masked.filter(([, text]) => findSecrets(text, secrets).length)
if (left.length) throw new Error(`secrets left after masking in ${left.map(([name]) => name).join(", ")}; nothing written`)
fs.mkdirSync(outDir, { recursive: true })
for (const [name, text] of masked) fs.writeFileSync(path.join(outDir, name), text)
if (!meta.isolation.session_in_workspace) console.log(`WARNING ${id}: the session did not run in the workspace`)
console.log(
  `${id}: ${agent.endReason}, $${meta.cost_usd.total.toFixed(4)}, ${agent.steps} steps, ` +
    `hidden tests ${tests.resolved ? "resolved" : "not resolved"}, leak ${leak.status} → ${outDir}`,
)

type Candidate = {
  repo: string
  commit: string
  parent: string
  task_text: { text: string }
  fail_to_pass: string[]
  test_files: string[]
}

function requireTask(prefix: string) {
  const matches = candidates.filter((candidate) => candidate.commit.startsWith(prefix))
  if (matches.length !== 1) throw new Error(`--task ${prefix} matches ${matches.length} candidates`)
  // Hold-out tasks are used once, at the end (EVALUATION_PLAN.md).
  if (holdout.holdout.some((item) => item.commit === matches[0].commit) && !args["allow-holdout"])
    throw new Error(`${prefix} is a hold-out task; pass --allow-holdout only for the final run`)
  return matches[0]
}

// History up to the parent only (developer decision 2026-11-28): fetching just the parent commit brings its
// ancestors and nothing newer, so the fix cannot be found with git log, git show or reflog.
function buildWorkspace() {
  fs.mkdirSync(workspace, { recursive: true })
  git(workspace, "init", "-q")
  git(workspace, "fetch", "-q", "--no-tags", source, task.parent)
  git(workspace, "checkout", "-q", "-b", "main", "FETCH_HEAD")
  const checks = {
    head_is_parent: git(workspace, "rev-parse", "HEAD") === task.parent,
    fix_commit_absent: !run(["git", "cat-file", "-e", task.commit], workspace).ok,
    no_other_refs: git(workspace, "for-each-ref", "--format=%(refname)") === "refs/heads/main",
    no_remotes: git(workspace, "remote") === "",
    newest_commit_is_parent: git(workspace, "log", "--all", "-1", "--format=%H", "--date-order") === task.parent,
  }
  const failed = Object.entries(checks).filter(([, ok]) => !ok)
  if (failed.length) throw new Error(`workspace isolation failed: ${failed.map(([name]) => name).join(", ")}`)
  // bun migrates the repo's yarn/pnpm lockfile into bun.lock; keep it out of the agent's diff.
  fs.appendFileSync(path.join(workspace, ".git", "info", "exclude"), "bun.lock\n")
  install(repo, workspace)
  return checks
}

// Files the commit added must not exist yet. Files it changed keep their parent version: those are the
// existing tests (developer decision 2026-11-28).
function checkHiddenTestsAbsent() {
  const changes = testChanges()
  const present = changes.filter((change) => change.status === "A" && fs.existsSync(path.join(workspace, change.file)))
  if (present.length) throw new Error(`hidden test files present in the workspace: ${present.map((change) => change.file).join(", ")}`)
  const count = (status: string) => changes.filter((change) => change.status === status).length
  return { added_absent: count("A"), changed_parent_version_kept: count("M"), deleted: count("D") }
}

function testChanges() {
  return git(source, "diff", "--no-renames", "--name-status", task.parent, task.commit)
    .split("\n")
    .map((line) => line.split("\t"))
    .map(([status, file]) => ({ status, file }))
    .filter((change) => repo.isTestSupport(change.file))
}

async function runAgent() {
  const started = Date.now()
  const proc = Bun.spawn(
    [args.binary, "run", "--standalone", "--model", args.model!, "--format", "json", "--title", id, task.task_text.text],
    // stdin "ignore" is /dev/null: `opencode run` reads piped stdin and would otherwise wait for it.
    { cwd: workspace, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  )
  const state = { events: [] as string[], cost: 0, steps: 0, sessionID: "", stopped: "", buffer: "", lastError: "" }
  const stop = (reason: string) => {
    if (state.stopped) return
    state.stopped = reason
    proc.kill("SIGTERM")
  }
  const timer = setTimeout(() => stop("timeout"), Number(args["timeout-min"]) * 60_000)
  const stderr = new Response(proc.stderr).text()
  for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
    const lines = (state.buffer + chunk).split("\n")
    state.buffer = lines.pop() ?? ""
    lines.filter(Boolean).forEach((line) => {
      state.events.push(line)
      const event: { type: string; sessionID?: string; part?: { cost?: number; tool?: string }; error?: { message?: string } } =
        JSON.parse(line)
      if (event.sessionID && !state.sessionID) state.sessionID = event.sessionID
      // e.g. "Cancelled a request for input this run cannot answer: Web Search" ends a finished run with exit 1.
      if (event.type === "error") state.lastError = event.error?.message ?? "unknown"
      if (event.type === "tool_use") console.log(`  tool ${event.part?.tool}`)
      if (event.type !== "step_finish") return
      state.cost += event.part?.cost ?? 0
      state.steps++
      console.log(`  step ${state.steps}: $${state.cost.toFixed(4)}`)
      if (state.cost > maxCost) stop("cost cap")
    })
  }
  const exitCode = await proc.exited
  clearTimeout(timer)
  if (!state.sessionID) throw new Error(`opencode run produced no session (exit ${exitCode}): ${await stderr}`)
  // At the step cap OpenCode makes one last step without tools, so a capped run has more than maxSteps steps.
  // A cancelled input request (web search) after a normal last step is a finished run (run-status.ts).
  const reason = endReason(
    state.stopped || (exitCode !== 0 ? "error" : state.steps > maxSteps ? "step cap" : "finished"),
    state.lastError,
    state.events,
  )
  return { ...state, started, duration: Date.now() - started, exitCode, endReason: reason, stderr: await stderr }
}

// The main session plus every subagent session it started (their IDs appear in the subagent tool results).
function exportSessions(sessionID: string, seen = new Set<string>()): SessionExport[] {
  seen.add(sessionID)
  const result = opencode(["session", "export", sessionID, "--standalone"])
  if (!result.ok) throw new Error(`session export ${sessionID} failed: ${result.stderr}`)
  const session: SessionExport = JSON.parse(result.stdout)
  const children = session.messages
    .flatMap((message) => message.content ?? [])
    .filter((part) => part.type === "tool" && part.name === "subagent")
    .flatMap((part) => JSON.stringify(part.state ?? {}).match(/ses_[A-Za-z0-9]+/g) ?? [])
    .filter((child) => !seen.has(child))
  return [session, ...[...new Set(children)].flatMap((child) => exportSessions(child, seen))]
}

// Everything the agent changed, new files included, before the hidden tests are copied in.
function agentDiff() {
  git(workspace, "add", "-A")
  const patch = run(["git", "diff", "--cached", "--binary", "HEAD"], workspace).stdout
  const files = git(workspace, "diff", "--cached", "--name-only", "HEAD").split("\n").filter(Boolean)
  git(workspace, "reset", "-q")
  return { patch, files }
}

// Copies the commit's test files and fixtures over the workspace, then runs the hidden tests twice;
// a test passes only if it passes both times, as in candidate screening.
function runHiddenTests(changedByAgent: string[]) {
  const changes = testChanges()
  for (const change of changes) {
    const target = path.join(workspace, change.file)
    if (change.status === "D") {
      fs.rmSync(target, { force: true })
      continue
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, Bun.spawnSync(["git", "show", `${task.commit}:${change.file}`], { cwd: source }).stdout)
  }
  const firstRun = runTestsWithReport(repo, workspace, task.test_files)
  const first = firstRun.results
  const second = runTests(repo, workspace, task.test_files)
  const status = (test: string) => (first.get(test) === "passed" && second.get(test) === "passed" ? "passed" : (first.get(test) ?? "missing"))
  const failToPass = task.fail_to_pass.map((test) => ({ test, status: status(test) }))
  return {
    summary: {
      resolved: failToPass.every((item) => item.status === "passed"),
      fail_to_pass: failToPass,
      // Other tests in the hidden test files (they passed on the human solution too).
      other: [...first.keys()].filter((test) => !task.fail_to_pass.includes(test)).map((test) => ({ test, status: status(test) })),
      // Test files the agent edited itself; the hidden version replaced them (the agent's version is in diff.patch).
      agent_test_files_replaced: changedByAgent.filter((file) => changes.some((change) => change.file === file)),
    },
    // Raw report of the first run, kept for its stack traces (hunk labels).
    report: firstRun.report,
  }
}

// The instruction files OpenCode loaded (AGENTS.md and the like), read from this task's own database after the run.
// Verification only: it reads OpenCode's internal tables, so it is not used for any measurement.
function loadedInstructions() {
  const database = new Database(db, { readonly: true })
  const blobs = new Map(
    database
      .query("select hash, value from instruction_blob")
      .all()
      .map((row) => {
        const item = row as { hash: string; value: string | Uint8Array }
        return [item.hash, typeof item.value === "string" ? item.value : new TextDecoder().decode(item.value)] as const
      }),
  )
  const states = database.query("select initial_values, current_values from instruction_state").all() as Record<string, string>[]
  database.close()
  return [
    ...new Set(
      states.flatMap((state) =>
        [state.initial_values, state.current_values].flatMap((values) => {
          const text = blobs.get(JSON.parse(values)["core/instructions"]) ?? ""
          return [...text.matchAll(/"path":"([^"]+)"/g)].map((match) => match[1])
        }),
      ),
    ),
  ]
}

function opencode(cmd: string[]) {
  const result = Bun.spawnSync([args.binary, ...cmd], { cwd: workspace, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  return { ok: result.exitCode === 0, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}
