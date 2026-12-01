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

test("calls made inside an execute program count as the agent's own calls: its test runs and its writes", () => {
  const execute = (created: number, calls: { tool: string; status: "completed" | "error"; input: Record<string, unknown> }[], result: string) => ({
    type: "tool",
    name: "execute",
    time: { created },
    state: { status: "completed", input: { code: "…" }, content: [{ type: "text", text: result }], metadata: { toolCalls: calls } },
  })
  const inputs = sessionInputs([
    {
      id: "ses_main",
      messages: [
        { type: "user", text: "Convert invoices" },
        {
          type: "assistant",
          content: [
            { type: "tool", name: "read", time: { created: 1 }, state: { status: "completed", input: { filePath: "src/money.ts" }, content: "export const cents = 1" } },
            // The program stopped at the failed edit, so it never reached its test run: the call list has no shell.
            execute(2, [{ tool: "edit", status: "error", input: { path: "src/config.ts", oldString: "a", newString: "b" } }], "edit failed"),
            execute(
              3,
              [
                { tool: "write", status: "completed", input: { path: "tests/money.test.ts", content: "convertCents" } },
                { tool: "shell", status: "completed", input: { command: "bun test 2>&1 | tail -25" } },
              ],
              " 40 pass\n 0 fail",
            ),
          ],
        },
      ],
    },
  ])
  expect(inputs.parts.map((part) => [part.name, part.output])).toEqual([
    ["read", "export const cents = 1"],
    ["edit", ""],
    ["execute", "edit failed"],
    ["write", ""],
    ["shell", ""],
    ["execute", " 40 pass\n 0 fail"],
  ])
  expect(inputs.shellCalls).toEqual([{ command: "bun test 2>&1 | tail -25", workdir: undefined, status: "completed", output: " 40 pass\n 0 fail" }])
  expect(testsTheAgentRan(inputs.shellCalls, ["tests/money.test.ts", "src/other.spec.ts"], "/repo")).toEqual([
    { command: "bun test 2>&1", cwd: ".", files: ["tests/money.test.ts", "src/other.spec.ts"] },
  ])
})

test("subagent sessions named in subagent tool results are read too, once each, and their calls interleave by time", async () => {
  const messages: Record<string, Message[]> = {
    ses_main: [
      { type: "user", text: "Fix it" },
      { type: "assistant", content: [{ type: "tool", name: "subagent", time: { created: 1 }, state: { status: "completed", input: {}, content: "done in ses_child1" } }] },
      { type: "assistant", content: [{ type: "tool", name: "subagent", time: { created: 3 }, state: { status: "completed", input: {}, content: "ses_child1 again" } }] },
    ],
    ses_child1: [
      { type: "compaction" },
      { type: "assistant", content: [{ type: "tool", name: "read", time: { created: 2 }, state: { status: "completed", input: {}, content: "text" } }] },
    ],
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
  // static-signals.ts toolCalls orders by time.created, so the subagent's read comes between the two main-session calls.
  expect(inputs.parts.map((part) => part.name)).toEqual(["subagent", "read", "subagent"])
})
