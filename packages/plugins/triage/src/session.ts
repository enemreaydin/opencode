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
  state?: { status: string; input: { command?: string; workdir?: string } & Record<string, unknown>; content: unknown }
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
    parts: toolCalls(sessions),
    // coverage-signals.ts shellCalls: the shell calls with status and output (a missing test runner ran nothing).
    shellCalls: shellCalls(sessions),
    compacted: sessions.flatMap((session) => session.messages).some((message) => message.type === "compaction"),
  }
}
