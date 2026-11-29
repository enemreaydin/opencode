// What /triage needs from the session: the user's messages (the task text), the tool calls in order (what the agent
// saw and wrote), the shell commands (which tests it ran) and whether the session was compacted. Same message shape
// as the study's session.json (`opencode session export`), so the same study functions apply.

export type ToolPart = {
  type: "tool"
  name: string
  state: { status: string; input: unknown; content?: unknown }
  time?: { start?: number }
}
export type Message = { type: string; text?: string; content?: readonly ({ type: string } | ToolPart)[] }
export type SessionMessages = { id: string; messages: readonly Message[] }

// The session and every subagent session it started, found as in study/scripts/run-task.ts exportSessions: their IDs
// appear in the subagent tool results. `context` returns the messages after the last compaction only (accepted v1
// limit, developer decision 2026-11-29).
export async function readSessions(read: (sessionID: string) => Promise<readonly Message[]>, sessionID: string, seen = new Set<string>()): Promise<SessionMessages[]> {
  seen.add(sessionID)
  const messages = await read(sessionID)
  const children = toolParts(messages)
    .filter((part) => part.name === "subagent")
    .flatMap((part) => JSON.stringify(part.state ?? {}).match(/ses_[A-Za-z0-9]+/g) ?? [])
    .filter((child) => !seen.has(child))
  const nested = await Promise.all([...new Set(children)].map((child) => readSessions(read, child, seen)))
  return [{ id: sessionID, messages }, ...nested.flat()]
}

export function sessionInputs(sessions: SessionMessages[]) {
  const all = sessions.flatMap((session) => session.messages)
  // Ordered as static-signals.ts main() orders them: all sessions' tool parts, sorted by `time.start`. Exported tool
  // parts carry time.created/ran/completed, not start, so the sort keeps session order (raised with the developer
  // 2026-11-29; no development run has a subagent session). Kept identical so /triage matches the study.
  const parts = sessions
    .flatMap((session) => toolParts(session.messages))
    .toSorted((a, b) => (a.time?.start ?? 0) - (b.time?.start ?? 0))
  return {
    task: sessions[0].messages
      .filter((message) => message.type === "user" && message.text)
      .map((message) => message.text!)
      .join("\n\n"),
    parts: parts.map((part) => ({ name: part.name, input: part.state.input, output: outputText(part.state.content) })),
    // As coverage-signals.ts main(): shell calls of every session, with their status.
    shellCalls: parts
      .filter((part) => part.name === "shell" && hasCommand(part.state.input))
      .map((part) => {
        const input = part.state.input as { command: string; workdir?: string }
        return { command: input.command, workdir: input.workdir, status: part.state.status }
      }),
    compacted: all.some((message) => message.type === "compaction"),
  }
}

function toolParts(messages: readonly Message[]) {
  return messages.flatMap((message) => message.content ?? []).filter((part): part is ToolPart => part.type === "tool")
}

function hasCommand(input: unknown): input is { command: string } {
  return typeof input === "object" && input !== null && typeof (input as { command?: unknown }).command === "string"
}

// As static-signals.ts outputText.
function outputText(content: unknown) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part: { text?: string }) => part.text ?? "").join("\n")
}
