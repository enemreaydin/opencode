import { describe, expect, test } from "bun:test"
import { confidencePrompt, parseRatings, promptHunks } from "./confidence"
import { repoNamed } from "./repos"

// Synthetic diff: a code hunk that adds and removes, a hunk that only removes, a Markdown hunk with a code fence,
// and a test file (not a source hunk).
const PATCH = `diff --git a/packages/knip/src/a.ts b/packages/knip/src/a.ts
index 1111111..2222222 100644
--- a/packages/knip/src/a.ts
+++ b/packages/knip/src/a.ts
@@ -10,4 +10,5 @@ export function a() {
 const x = 1
-const y = 2
+const y = 3
+const z = 4
 return x
@@ -40,5 +41,2 @@ export function b() {
 const keep = 1
-const gone = 2
-const gone2 = 3
-const gone3 = 4
 return keep
diff --git a/packages/docs/guide.md b/packages/docs/guide.md
index 3333333..4444444 100644
--- a/packages/docs/guide.md
+++ b/packages/docs/guide.md
@@ -1,2 +1,5 @@
 # Guide
+\`\`\`ts
+knip()
+\`\`\`
 End
diff --git a/packages/knip/test/a.test.ts b/packages/knip/test/a.test.ts
new file mode 100644
index 0000000..5555555
--- /dev/null
+++ b/packages/knip/test/a.test.ts
@@ -0,0 +1 @@
+test("a", () => {})
`

describe("promptHunks", () => {
  const hunks = promptHunks(PATCH, repoNamed("knip"))

  test("only source hunks, with ids, final-version line numbers and counts", () => {
    expect(hunks.map((hunk) => [hunk.id, hunk.start, hunk.end, hunk.added, hunk.removed])).toEqual([
      ["packages/knip/src/a.ts#1", 10, 14, 2, 1],
      ["packages/knip/src/a.ts#2", 41, 42, 0, 3],
      ["packages/docs/guide.md#1", 1, 5, 3, 0],
    ])
  })

  test("a hunk that only removes lines is placed after the last line before the removal", () => {
    expect(hunks[1]!.removedAfter).toBe(41)
  })

  test("the hunk text starts at its @@ header and has no trailing newline", () => {
    expect(hunks[0]!.text.split("\n")[0]).toBe("@@ -10,4 +10,5 @@ export function a() {")
    expect(hunks[0]!.text.endsWith("return x")).toBe(true)
  })
})

describe("confidencePrompt", () => {
  const prompt = confidencePrompt(promptHunks(PATCH, repoNamed("knip")))

  test("one block per source hunk, a removal-only hunk says where, the test file is not listed", () => {
    expect(prompt).toContain("Hunk packages/knip/src/a.ts#1: packages/knip/src/a.ts, lines 10–14 (+2 −1)\n```diff\n@@ -10,4 +10,5 @@")
    expect(prompt).toContain("Hunk packages/knip/src/a.ts#2: packages/knip/src/a.ts, lines removed after line 41 (+0 −3)")
    expect(prompt).not.toContain("a.test.ts")
    expect(prompt.startsWith("Your work on this task is finished. Do not change any file and do not run any command.")).toBe(true)
    expect(prompt.endsWith('{"<first hunk id>": <0–100>, "<second hunk id>": <0–100>}')).toBe(true)
  })

  test("a hunk containing a code fence gets a longer fence", () => {
    expect(prompt).toContain("(+3 −0)\n````diff\n@@ -1,2 +1,5 @@")
  })
})

describe("parseRatings", () => {
  const ids = ["a.ts#1", "b.ts#1"]

  test("a valid answer, also inside one json fence; extra keys are ignored and reported", () => {
    expect(parseRatings('{"a.ts#1": 80, "b.ts#1": 35.5}', ids)).toEqual({ ok: true, hunks: { "a.ts#1": 80, "b.ts#1": 35.5 }, ignored: [] })
    expect(parseRatings('```json\n{"a.ts#1": 0, "b.ts#1": 100, "c.ts#1": 5}\n```', ids)).toEqual({
      ok: true,
      hunks: { "a.ts#1": 0, "b.ts#1": 100 },
      ignored: ["c.ts#1"],
    })
  })

  test("invalid: prose around the object, not an object, a missing hunk, a value outside 0–100 or not a number", () => {
    expect(parseRatings('Here you go: {"a.ts#1": 80, "b.ts#1": 35}', ids)).toEqual({ ok: false, reason: "not one JSON object" })
    expect(parseRatings("[80, 35]", ids)).toEqual({ ok: false, reason: "not one JSON object" })
    expect(parseRatings('{"a.ts#1": 80}', ids)).toEqual({ ok: false, reason: "missing hunks: b.ts#1" })
    expect(parseRatings('{"a.ts#1": 101, "b.ts#1": "35"}', ids)).toEqual({ ok: false, reason: "not a number from 0 to 100: a.ts#1, b.ts#1" })
  })
})
