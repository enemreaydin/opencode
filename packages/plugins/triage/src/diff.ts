// The diff's hunks for display: study/scripts/diff-hunks.ts parseHunks (ids, sizes, added lines) plus each hunk's
// lines with their old and new line numbers, which parseHunks does not keep.
import fs from "fs"
import os from "os"
import path from "path"
import { parseHunks } from "../../../../study/scripts/diff-hunks.ts"

// Everything changed since `base`, new files included: the commands of study/scripts/run-task.ts agentDiff
// (`git add -A`, `git diff --cached --binary`), run on a copy of the index so the user's staging is never touched.
export async function agentDiff(directory: string, base: string) {
  const top = (await git(directory, ["rev-parse", "--show-toplevel"])).trim()
  const real = (await git(top, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim()
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "triage-index-"))
  const index = path.join(scratch, "index")
  if (fs.existsSync(real)) fs.copyFileSync(real, index)
  const env = { ...process.env, GIT_INDEX_FILE: index }
  try {
    await git(top, ["add", "-A"], env)
    return {
      root: top,
      commit: (await git(top, ["rev-parse", base])).trim(),
      patch: await git(top, ["diff", "--cached", "--binary", base], env),
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

async function git(cwd: string, args: string[], env?: Record<string, string | undefined>) {
  const child = Bun.spawn(["git", ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (exit !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`)
  return stdout
}

export function displayHunks(patch: string) {
  const parsed = parseHunks(patch)
  // Split exactly as parseHunks does, so the n-th block here is the n-th hunk there.
  const blocks = patch
    .split(/^diff --git /m)
    .slice(1)
    .flatMap((block) => block.split(/^(?=@@ )/m).slice(1))
  if (blocks.length !== parsed.length) throw new Error(`diff: ${blocks.length} hunk blocks, parseHunks found ${parsed.length}`)
  return parsed.map((hunk, position) => {
    const text = blocks[position]
    const header = text.match(/^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@ ?(.*)$/m)
    const oldStart = Number(header?.[1] ?? 0)
    // A block ends at the next file's header; drop the trailing empty line and "\ No newline" markers.
    const body = text.split("\n").slice(1).filter((line, index, all) => !(index === all.length - 1 && line === "") && !line.startsWith("\\"))
    const lines = body.reduce(
      (state, line) => {
        const type = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx"
        const entry = {
          type,
          old: type === "add" ? null : state.old,
          new: type === "del" ? null : state.new,
          text: line.slice(1),
        } as const
        return {
          old: type === "add" ? state.old : state.old + 1,
          new: type === "del" ? state.new : state.new + 1,
          lines: [...state.lines, entry],
        }
      },
      { old: oldStart, new: hunk.newStart, lines: [] as { type: "ctx" | "add" | "del"; old: number | null; new: number | null; text: string }[] },
    ).lines
    return {
      id: `${hunk.file}#${hunk.index}`,
      file: hunk.file,
      index: hunk.index,
      context: header?.[2] ?? "",
      old_start: oldStart,
      new_start: hunk.newStart,
      added: hunk.added,
      removed: hunk.removed,
      lines,
      added_lines: hunk.addedLines,
    }
  })
}
