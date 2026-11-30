import { afterAll, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { parseHunks } from "../../../../study/scripts/diff-hunks.ts"
import { testRule } from "../src/build.ts"
import { coverageSignals } from "../src/coverage.ts"
import { agentDiff } from "../src/diff.ts"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "triage-coverage-test-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

function git(...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" })
  if (!result.success) throw new Error(result.stderr.toString())
}

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
  fs.writeFileSync(path.join(root, file), text)
}

// Base: a function and a test that already existed. The agent adds a branch that only its own new test reaches, and a
// branch that no test reaches.
write("package.json", JSON.stringify({ name: "demo", scripts: { test: "bun test" } }))
write("src/clamp.ts", "export function clamp(value: number) {\n  return Math.min(value, 10)\n}\n")
write("test/clamp.test.ts", "import { expect, test } from 'bun:test'\nimport { clamp } from '../src/clamp'\ntest('caps', () => expect(clamp(20)).toBe(10))\n")
git("init", "-q")
git("add", "-A")
git("commit", "-q", "-m", "base")
write(
  "src/clamp.ts",
  "export function clamp(value: number) {\n  if (value < 0) {\n    return 0\n  }\n  if (Number.isNaN(value)) {\n    return 10\n  }\n  return Math.min(value, 10)\n}\n",
)
write("test/negative.test.ts", "import { expect, test } from 'bun:test'\nimport { clamp } from '../src/clamp'\ntest('floors', () => expect(clamp(-1)).toBe(0))\n")

test("the three runs on a scratch clone give the study's coverage signals and leave the project untouched", async () => {
  const before = fs.readFileSync(path.join(root, "src/clamp.ts"), "utf8")
  const diff = await agentDiff(root, "HEAD")
  const rule = testRule()
  const hunks = parseHunks(diff.patch).filter((hunk) => !rule.isTestSupport(hunk.file))
  const result = await coverageSignals({
    root: diff.root,
    base: diff.commit,
    patch: diff.patch,
    hunks,
    shellCalls: [{ command: "bun test", workdir: diff.root, status: "completed" }],
    rule,
    shards: 1,
  })
  expect(result.agent_test_files).toEqual(["test/negative.test.ts"])
  expect(result.existing_test_files).toBe(1)
  const hunk = result.hunks[0]
  // Lines 3 (`return 0`) ran only in the agent's new test; line 6 (`return 10`) ran in no test at all.
  expect(hunk.lines.find((line) => line.line === 3)).toMatchObject({ agent_tests: 1, existing: 0 })
  expect(hunk.lines.find((line) => line.line === 6)).toMatchObject({ agent_ran: 0 })
  expect([hunk.not_executed, hunk.only_agent_tests]).toEqual([1, 1])
  expect(fs.readFileSync(path.join(root, "src/clamp.ts"), "utf8")).toBe(before)
}, 120_000)
