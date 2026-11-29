import { expect, test } from "bun:test"
import path from "path"
import { parseHunks } from "../../../../study/scripts/diff-hunks.ts"
import { displayHunks } from "../src/diff.ts"

const patch = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -3,4 +3,5 @@ export function a() {
   const x = 1
-  return x
+  const y = x + 1
+  return y
 }
@@ -20,2 +21,3 @@ export function b() {
   return 2
+  // unreachable
 }
\\ No newline at end of file
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const c = 3
+export const d = 4
`

test("display hunks keep parseHunks ids and sizes and number each line on both sides", () => {
  const hunks = displayHunks(patch)
  expect(hunks.map((hunk) => [hunk.id, hunk.added, hunk.removed, hunk.added_lines])).toEqual(
    parseHunks(patch).map((hunk) => [`${hunk.file}#${hunk.index}`, hunk.added, hunk.removed, hunk.addedLines]),
  )
  expect(hunks[0].context).toBe("export function a() {")
  expect(hunks[0].lines).toEqual([
    { type: "ctx", old: 3, new: 3, text: "  const x = 1" },
    { type: "del", old: 4, new: null, text: "  return x" },
    { type: "add", old: null, new: 4, text: "  const y = x + 1" },
    { type: "add", old: null, new: 5, text: "  return y" },
    { type: "ctx", old: 5, new: 6, text: "}" },
  ])
  expect(hunks[1].lines.map((line) => line.type)).toEqual(["ctx", "add", "ctx"])
  expect(hunks[2].lines.map((line) => line.new)).toEqual([1, 2])
})

test("added line numbers agree with parseHunks on a real agent diff", async () => {
  const real = await Bun.file(path.join(import.meta.dir, "../../../../study/runs/knip-6da55767/diff.patch")).text()
  const hunks = displayHunks(real)
  for (const hunk of hunks)
    expect(hunk.lines.filter((line) => line.type === "add").map((line) => line.new)).toEqual(hunk.added_lines)
})
