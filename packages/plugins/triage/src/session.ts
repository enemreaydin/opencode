// What /triage needs from the session: the user's messages (the task text), the tool calls in order (what the agent
// saw and wrote), the shell commands (which tests it ran) and whether the session was compacted. Same message shape
// as the study's session.json (`opencode session export`), so the study's own functions read it.
import { shellCalls } from "../../../../study/scripts/coverage-signals.ts"
import { toolCalls } from "../../../../study/scripts/static-signals.ts"

// A message part as the study's functions read it. Only tool parts have a name, state and time; like the study's
// session types, this one does not tell the part kinds apart, and every reader filters on `type === "tool"` first.
type Part = {
  type: string
  name: string
  time?: { created?: number }
  state?: {
    status: string
    input: { command?: string; workdir?: string } & Record<string, unknown>
    content: unknown
    // An `execute` part's calls (packages/core/src/codemode/tool.ts ExecuteCall), in the order its program made them.
    metadata?: { toolCalls?: { tool: string; status: string; input?: Record<string, unknown> }[] }
  }
}
export type Message = { type: string; text?: string; content?: Part[] }
export type SessionMessages = { id: string; messages: Message[] }

// The session and every subagent session it started, found as in study/scripts/run-task.ts exportSessions: their IDs
// appear in the subagent tool results. `context` returns the messages after the last compaction only (accepted v1
// limit, developer decision 2026-11-29).
export async function readSessions(read: (sessionID: string) => Promise<Message[]>, sessionID: string, seen = new Set<string>()): Promise<SessionMessages[]> {
  seen.add(sessionID)
  const messages = await read(sessionID)
  const children = messages
    .flatMap((message) => message.content ?? [])
    .filter((part) => part.type === "tool" && part.name === "subagent")
    .flatMap((part) => JSON.stringify(part.state ?? {}).match(/ses_[A-Za-z0-9]+/g) ?? [])
    .filter((child) => !seen.has(child))
  const nested = await Promise.all([...new Set(children)].map((child) => readSessions(read, child, seen)))
  return [{ id: sessionID, messages }, ...nested.flat()]
}

export function sessionInputs(sessions: SessionMessages[]) {
  return {
    task: sessions[0].messages
      .filter((message) => message.type === "user" && message.text)
      .map((message) => message.text!)
      .join("\n\n"),
    // static-signals.ts toolCalls: every session's tool calls in the order they were made.
    parts: toolCalls(expandExecute(sessions, false)),
    // coverage-signals.ts shellCalls: the shell calls with status and output (a missing test runner ran nothing).
    shellCalls: shellCalls(expandExecute(sessions, true)),
    compacted: sessions.flatMap((session) => session.messages).some((message) => message.type === "compaction"),
  }
}

// In code mode the model calls tools from inside one `execute` program (`tools.shell(...)`, `tools.edit(...)`); the
// study's functions only see top-level parts, so a test run or an edit made there was missed. Each call the program
// made becomes a part of its own, in program order and with the execute part's time, followed by the execute part,
// whose content is the program's result: what the agent saw comes after the program's writes, as it happened.
// A call has no output of its own. Shell calls get the program's result only for shellCalls, where it tells whether a
// test runner was found; as a source of names it would count output from after the program's writes as seen before.
function expandExecute(sessions: SessionMessages[], shellOutput: boolean): SessionMessages[] {
  return sessions.map((session) => ({
    ...session,
    messages: session.messages.map((message) => ({
      ...message,
      content: message.content?.flatMap((part) =>
        part.type === "tool" && part.name === "execute"
          ? [
              ...(part.state?.metadata?.toolCalls ?? []).map((call) => ({
                type: "tool",
                name: call.tool,
                time: part.time,
                state: {
                  status: call.status,
                  input: call.input ?? {},
                  content: shellOutput && call.tool === "shell" ? part.state?.content : [],
                },
              })),
              part,
            ]
          : [part],
      ),
    })),
  }))
}
