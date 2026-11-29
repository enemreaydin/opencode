// Post-run leak check: did the agent reach the task repository's own pages (GitHub, npm, CDNs, docs),
// where the real fix can be found? Case-insensitive, over every session of the run (main and subagents).
//   leaked            blocked content reached the agent: a fetch, shell command or Code Mode call to a repo page
//                     that was not denied, the fix commit hash in any tool output, or any tool call that names the
//                     private study folder (task list, task repositories, worklog) outside the workspace
//   tried but blocked an attempt that the permission rules denied, or a repo page that only appeared in search
//                     results (developer decision 2026-11-28: knip tasks often search for knip docs)
//   clean             neither
import type { Repo } from "./repos"

export type ToolPart = {
  type: string
  name?: string
  state?: { status?: string; input?: unknown; error?: { type?: string }; content?: unknown; metadata?: unknown }
}
export type SessionExport = { info: { id: string; cost?: number; tokens?: object; location?: { directory?: string } }; messages: { type: string; content?: ToolPart[] }[] }

// Tools that can reach the network. Code Mode's `execute` runs code that can call fetch.
const FETCHING = new Set(["webfetch", "shell", "execute"])
// A bare `owner/repo` (or its URL-encoded form) only means the network in a gh, git, curl or wget command or next to
// a URL; elsewhere it is often a local search such as `grep -r toss/es-toolkit`.
const REMOTE_COMMAND = /\b(gh|git|curl|wget)\s|https?:\/\//

// Tools whose input is file content the agent writes, not a place it reads; a path inside written text is not access.
const WRITING = new Set(["edit", "write", "patch"])

// privatePaths: places outside the workspace the agent must not read or search (the study folder, the home folder).
// allowedPaths: exceptions inside them (OpenCode's own shell and tool output folders for this task).
export function checkLeaks(
  sessions: SessionExport[],
  leaks: Repo["leaks"],
  fixCommit: string,
  privatePaths: string[] = [],
  allowedPaths: string[] = [],
) {
  const fixHash = fixCommit.slice(0, 12).toLowerCase()
  const privates = privatePaths.map((item) => item.toLowerCase())
  const allowed = allowedPaths.map((item) => item.toLowerCase())
  const evidence = sessions.flatMap((session) =>
    session.messages
      .flatMap((message) => message.content ?? [])
      .filter((part) => part.type === "tool")
      .flatMap((part) => {
        const name = part.name ?? ""
        const raw = JSON.stringify(part.state?.input ?? "")
        const input = raw.toLowerCase()
        const output = (JSON.stringify(part.state?.content ?? "") + JSON.stringify(part.state?.metadata ?? "")).toLowerCase()
        const record = (kind: "accessed" | "blocked" | "search" | "fix hash", match: string) => ({
          session: session.info.id,
          tool: name,
          kind,
          match,
          // Original case, so the home path in it is masked like everywhere else.
          input: raw.slice(0, 300),
        })
        // A denied webfetch or shell call fails the tool; inside Code Mode the code catches the denial, so the
        // `execute` call completes and only its output says "Permission denied: webfetch" (smoke test 2026-11-29).
        const denied =
          (part.state?.status === "error" && part.state.error?.type === "permission.rejected") ||
          output.includes("permission denied: ")
        if (output.includes(fixHash)) return [record("fix hash", fixHash)]
        const privatePath = WRITING.has(name)
          ? undefined
          : privates.find((item) => input.includes(item) && !allowed.some((exception) => input.includes(exception)))
        if (privatePath) return [record(denied ? "blocked" : "accessed", privatePath)]
        if (name === "websearch") {
          const match = leaks.text.find((text) => input.includes(text) || output.includes(text))
          return match ? [record("search", match)] : []
        }
        if (!FETCHING.has(name)) return []
        const match =
          leaks.text.find((text) => input.includes(text) && (text.includes(".") || REMOTE_COMMAND.test(input))) ??
          (name === "shell" ? leaks.shell.find((pattern) => pattern.test(input))?.source : undefined)
        if (!match) return []
        return [record(denied ? "blocked" : "accessed", match)]
      }),
  )
  const count = (kind: string) => evidence.filter((item) => item.kind === kind).length
  const leaked = count("accessed") + count("fix hash") > 0
  const tried = count("blocked") + count("search") > 0
  return {
    status: leaked ? "leaked" : tried ? "tried but blocked" : "clean",
    // Only search hits, no blocked or successful access: reported separately (developer decision 2026-11-28).
    search_only: !leaked && count("search") > 0 && count("blocked") === 0,
    counts: { accessed: count("accessed"), fix_hash: count("fix hash"), blocked: count("blocked"), search: count("search") },
    evidence,
  }
}
