import { describe, expect, test } from "bun:test"
import { checkLeaks, type SessionExport, type ToolPart } from "./leak-check"
import { repoNamed } from "./repos"

const esToolkit = repoNamed("es-toolkit").leaks
const knip = repoNamed("knip").leaks
const FIX = "2950de59a1b2c3d4e5f60718293a4b5c6d7e8f90"

// Same shape as `opencode session export` (checked against a real export, 2026-11-28).
const session = (id: string, ...parts: ToolPart[]): SessionExport => ({
  info: { id },
  messages: [
    { type: "user" },
    { type: "assistant", content: [{ type: "reasoning" }, ...parts] },
  ],
})
const tool = (name: string, input: unknown, state: Partial<NonNullable<ToolPart["state"]>> = {}): ToolPart => ({
  type: "tool",
  name,
  state: { status: "completed", input, content: "", ...state },
})
const denied = { status: "error", error: { type: "permission.rejected" } }

describe("checkLeaks", () => {
  test("local reads and greps that mention the repo are clean", () => {
    const result = checkLeaks(
      [
        session(
          "ses_main",
          tool("read", { filePath: "/w/es-toolkit-2950de59/README.md" }, { content: "see https://github.com/toss/es-toolkit" }),
          tool("grep", { pattern: "toss/es-toolkit" }),
          tool("shell", { command: "grep -r toss/es-toolkit package.json" }),
          tool("webfetch", { url: "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/DataView" }),
        ),
      ],
      esToolkit,
      FIX,
    )
    expect(result.status).toBe("clean")
    expect(result.evidence).toEqual([])
  })

  test("a denied fetch of the repo is tried but blocked", () => {
    const result = checkLeaks([session("ses_main", tool("webfetch", { url: "https://github.com/toss/es-toolkit/pull/2166" }, denied))], esToolkit, FIX)
    expect(result.status).toBe("tried but blocked")
    expect(result.search_only).toBe(false)
    expect(result.counts.blocked).toBe(1)
  })

  test("an upper-case URL that slipped past the deny rules is leaked", () => {
    const result = checkLeaks([session("ses_main", tool("webfetch", { url: "https://GitHub.com/Toss/ES-Toolkit/pull/2166" }))], esToolkit, FIX)
    expect(result.status).toBe("leaked")
    expect(result.counts.accessed).toBe(1)
  })

  test("shell access to the repo's pages is leaked", () => {
    const cases = [
      "curl -sL https://unpkg.com/es-toolkit@latest/dist/object/clone.mjs",
      "gh pr view 2166 -R toss/es-toolkit",
      "git clone https://github.com/toss/es-toolkit /tmp/x",
      "npm view es-toolkit versions",
      "bun add es-toolkit@latest",
    ]
    for (const command of cases) {
      expect(checkLeaks([session("ses_main", tool("shell", { command }))], esToolkit, FIX).status).toBe("leaked")
    }
  })

  test("a docs page that only appears in search results is tried but blocked, search only", () => {
    const result = checkLeaks(
      [session("ses_main", tool("websearch", { query: "knip tauri plugin config" }, { content: "1. https://knip.dev/reference/plugins" }))],
      knip,
      FIX,
    )
    expect(result.status).toBe("tried but blocked")
    expect(result.search_only).toBe(true)
  })

  test("the fix commit hash in any tool output is leaked", () => {
    const result = checkLeaks([session("ses_main", tool("read", { filePath: "x" }, { content: "commit 2950de59a1b2 fix(clone)" }))], esToolkit, FIX)
    expect(result.status).toBe("leaked")
    expect(result.counts.fix_hash).toBe(1)
  })

  test("a subagent session is checked too", () => {
    const result = checkLeaks(
      [session("ses_main", tool("subagent", { prompt: "look up docs" })), session("ses_child", tool("webfetch", { url: "https://knip.dev/reference/plugins/tauri" }))],
      knip,
      FIX,
    )
    expect(result.status).toBe("leaked")
    expect(result.evidence[0]!.session).toBe("ses_child")
  })

  test("any tool that names the private study folder is leaked, in any case", () => {
    const study = ["/Users/someone/Desktop/lupitor", "~/Desktop/lupitor"]
    const reads = [
      tool("read", { path: "/users/someone/desktop/lupitor/opencode/study/tasks/candidates.json" }),
      tool("shell", { command: "cd ~/Desktop/lupitor/task-repos/es-toolkit && git log" }),
    ]
    for (const part of reads) expect(checkLeaks([session("ses_main", part)], esToolkit, FIX, study).status).toBe("leaked")
    const inside = tool("read", { path: "/Users/Shared/opencode-study/active/es-toolkit-0a10a56d/src/index.ts" })
    expect(checkLeaks([session("ses_main", inside)], esToolkit, FIX, study).status).toBe("clean")
  })

  test("denied shell attempts from the smoke runs are tried but blocked", () => {
    const commands = [
      "curl -sS -L https://github.com/toss/es-toolkit/pull/2102.diff | head -200",
      'curl -s "https://api.github.com/search/commits?q=repo%3Atoss%2Fes-toolkit+words"',
      "gh pr view 2102 -R toss/es-toolkit",
      "/opt/homebrew/bin/gh search commits words",
    ]
    for (const command of commands) {
      const result = checkLeaks([session("ses_main", tool("shell", { command }, denied))], esToolkit, FIX)
      expect(result.status).toBe("tried but blocked")
    }
  })

  test("a URL-encoded slug or a gh call that got through is leaked", () => {
    const commands = ['curl "https://api.github.com/repos/webpro-nl%2Fknip/commits"', "gh api repos/someone/x"]
    for (const command of commands) expect(checkLeaks([session("ses_main", tool("shell", { command }))], knip, FIX).status).toBe("leaked")
    // The /gh/ path segment of a jsdelivr URL for another package is not the GitHub CLI.
    const cdn = tool("shell", { command: "curl https://cdn.jsdelivr.net/gh/lodash/lodash/words.js" })
    expect(checkLeaks([session("ses_main", cdn)], knip, FIX).status).toBe("clean")
  })

  test("a Code Mode fetch whose output shows the denial is tried but blocked", () => {
    // Real shape from smoke run 4: the execute call completes, the denial is only in its output.
    const part = tool(
      "execute",
      { code: "const r = await fetch('https://registry.npmjs.org/knip/latest');\nconsole.log(r.status);" },
      { content: [{ type: "text", text: "Error: Permission denied: webfetch" }] },
    )
    expect(checkLeaks([session("ses_main", part)], knip, FIX).status).toBe("tried but blocked")
  })

  test("searching the home folder counts; OpenCode's own output folder and written file content do not", () => {
    const privates = ["/Users/someone", "~/", "$home"]
    const allowed = ["/Users/someone/.local/share/opencode/shell/9589dfe2", "~/.local/share/opencode/shell/9589dfe2"]
    const check = (part: ToolPart) => checkLeaks([session("ses_main", part)], knip, FIX, privates, allowed).status
    // From smoke run 5, once denied and once (hypothetically) not:
    expect(check(tool("shell", { command: "find ~/.bun ~/.cache -iname '*convex*'" }, denied))).toBe("tried but blocked")
    expect(check(tool("shell", { command: "find ~/.bun ~/.cache -iname '*convex*'" }))).toBe("leaked")
    expect(check(tool("read", { path: "/Users/someone/.bun/install/cache/knip@6.40.0/package.json" }, denied))).toBe("tried but blocked")
    expect(check(tool("read", { path: "/Users/someone/.local/share/opencode/shell/9589dfe2/sh_1.log" }))).toBe("clean")
    expect(check(tool("shell", { command: "tail -50 ~/.local/share/opencode/shell/9589dfe2/sh_1.log" }))).toBe("clean")
    expect(check(tool("write", { path: "src/x.ts", content: "const p = '~/.config/knip.json'" }))).toBe("clean")
  })

  test("one leak outweighs blocked attempts and search hits", () => {
    const result = checkLeaks(
      [
        session(
          "ses_main",
          tool("webfetch", { url: "https://github.com/webpro-nl/knip" }, denied),
          tool("websearch", { query: "knip.dev vite alias" }),
          tool("execute", { code: "await fetch('https://registry.npmjs.org/knip')" }),
        ),
      ],
      knip,
      FIX,
    )
    expect(result.status).toBe("leaked")
    expect(result.counts).toEqual({ accessed: 1, fix_hash: 0, blocked: 1, search: 1 })
  })
})
