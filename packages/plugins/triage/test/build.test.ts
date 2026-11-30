import { afterAll, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { buildReport, testRule } from "../src/build.ts"
import { agentDiff } from "../src/diff.ts"
import { decodeReport } from "../src/report.ts"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "triage-build-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

function git(...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" })
  if (!result.success) throw new Error(result.stderr.toString())
  return result.stdout.toString()
}

// A project at its base commit, then the agent's work: an edited file, a new file, a test, and one staged change.
fs.mkdirSync(path.join(root, "src"))
fs.writeFileSync(path.join(root, "src/config.ts"), "export function load() {\n  return { port: Number(process.env.PORT) }\n}\n")
git("init", "-q")
git("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "add", "-A")
git("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base")
fs.writeFileSync(path.join(root, "src/config.ts"), "export function load() {\n  return { port: Number(process.env.APP_LISTEN_PORT) }\n}\n")
fs.writeFileSync(path.join(root, "src/limits.ts"), "export const limits = { maxBody: 1024 }\n")
fs.mkdirSync(path.join(root, "test"))
fs.writeFileSync(path.join(root, "test/config.test.ts"), "import { load } from '../src/config'\n")
git("add", "src/limits.ts")

test("the diff covers tracked, staged and untracked changes and leaves the user's index as it was", async () => {
  const staged = git("diff", "--cached", "--name-only")
  const diff = await agentDiff(path.join(root, "src"), "HEAD")
  expect(diff.root).toBe(fs.realpathSync(root))
  expect([...diff.patch.matchAll(/^diff --git a\/(\S+)/gm)].map((match) => match[1])).toEqual(["src/config.ts", "src/limits.ts", "test/config.test.ts"])
  expect(git("diff", "--cached", "--name-only")).toBe(staged)
  expect(git("status", "--porcelain")).toContain("?? test/")
})

test("the report ranks source hunks by static signals and shows tests unranked", async () => {
  const report = decodeReport(
    await buildReport({
      directory: root,
      base: "HEAD",
      session: { id: "ses_test", title: "Port from env", model: null },
      sessions: [
        {
          id: "ses_test",
          messages: [
            { type: "user", text: "Read the port from the environment" },
            { type: "assistant", content: [{ type: "tool", name: "read", state: { status: "completed", input: { path: "src/config.ts" }, content: "export function load() {" } }] },
          ],
        },
      ],
      rule: testRule(),
      coverage: false,
    }),
  )
  expect(report.source.map((hunk) => [hunk.id, hunk.level, hunk.signals.ungrounded_identifier, hunk.signals.out_of_scope])).toEqual([
    ["src/config.ts#1", "critical", 1, 1],
    // An object key the agent wrote counts as a target; definedNames covers declarations (types, variables), not keys.
    ["src/limits.ts#1", "critical", 1, 0],
  ])
  expect(report.source[0].identifiers.find((name) => name.name === "APP_LISTEN_PORT")?.status).toBe("ungrounded")
  expect(report.source[1].identifiers.find((name) => name.name === "maxBody")?.status).toBe("ungrounded")
  expect(report.support.map((hunk) => [hunk.id, hunk.role])).toEqual([["test/config.test.ts#1", "test"]])
  expect(report.computed.not_executed).toBe(false)
  expect(report.task).toBe("Read the port from the environment")
})
