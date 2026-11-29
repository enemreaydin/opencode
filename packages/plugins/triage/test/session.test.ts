import { expect, test } from "bun:test"
import path from "path"
import { testsTheAgentRan } from "../../../../study/scripts/coverage-signals.ts"
import { readSessions, sessionInputs, type Message } from "../src/session.ts"

const run = path.join(import.meta.dir, "../../../../study/runs/knip-6da55767")

test("the session's user messages are the task text, and its shell calls give the study's test runs", async () => {
  const exported: { info: { id: string }; messages: Message[] }[] = await Bun.file(path.join(run, "session.json")).json()
  const inputs = sessionInputs(exported.map((session) => ({ id: session.info.id, messages: session.messages })))
  expect(inputs.task).toBe((await Bun.file(path.join(run, "prompt.txt")).text()).trim())
  expect(inputs.compacted).toBe(false)
  expect(inputs.parts.length).toBeGreaterThan(0)
  const meta: { workspace: { during_run: string } } = await Bun.file(path.join(run, "meta.json")).json()
  const ran = testsTheAgentRan(inputs.shellCalls, ["packages/knip/test/plugins/railway.test.ts", "packages/knip/test/plugins/next.test.ts"], meta.workspace.during_run)
  expect(ran).toEqual([
    { command: "bun test test/plugins/railway.test.ts 2>&1", cwd: "packages/knip", files: ["packages/knip/test/plugins/railway.test.ts"] },
    { command: "bun test test/plugins/railway.test.ts 2>&1", cwd: "packages/knip", files: ["packages/knip/test/plugins/railway.test.ts"] },
  ])
})

test("subagent sessions named in subagent tool results are read too, once each", async () => {
  const messages: Record<string, Message[]> = {
    ses_main: [
      { type: "user", text: "Fix it" },
      { type: "assistant", content: [{ type: "tool", name: "subagent", state: { status: "completed", input: {}, content: "done in ses_child1" } }] },
      { type: "assistant", content: [{ type: "tool", name: "subagent", state: { status: "completed", input: {}, content: "ses_child1 again" } }] },
    ],
    ses_child1: [{ type: "compaction" }, { type: "assistant", content: [{ type: "tool", name: "read", state: { status: "completed", input: {}, content: "text" } }] }],
  }
  const reads: string[] = []
  const sessions = await readSessions(async (id) => {
    reads.push(id)
    return messages[id]
  }, "ses_main")
  expect(reads).toEqual(["ses_main", "ses_child1"])
  const inputs = sessionInputs(sessions)
  expect(inputs.task).toBe("Fix it")
  expect(inputs.compacted).toBe(true)
  expect(inputs.parts.map((part) => part.name)).toEqual(["subagent", "subagent", "read"])
})
