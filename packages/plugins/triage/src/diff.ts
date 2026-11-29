// The diff's hunks for display: study/scripts/diff-hunks.ts parseHunks (ids, sizes, added lines) plus each hunk's
// lines with their old and new line numbers, which parseHunks does not keep.
import { parseHunks } from "../../../../study/scripts/diff-hunks.ts"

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
