import { describe, expect, test } from "bun:test"
import { failures, isSourceHunk, parseHunks, pointedHunk, sourceFrames } from "./diff-hunks"
import { repoNamed } from "./repos"

// Shape of a real diff.patch (git diff --cached --binary HEAD).
const PATCH = `diff --git a/src/compat/array/find.ts b/src/compat/array/find.ts
index 7c57bd68..67665908 100644
--- a/src/compat/array/find.ts
+++ b/src/compat/array/find.ts
@@ -4,6 +4,7 @@ import { ListIteratorTypeGuard } from '../_internal/ListIteratorTypeGuard.ts';
 import { ObjectIterateeCustom } from '../_internal/ObjectIteratee.ts';
 import { ObjectIteratorTypeGuard } from '../_internal/ObjectIterator.ts';
 import { iteratee } from '../util/iteratee.ts';
+import { toInteger } from '../util/toInteger.ts';

 /**
  * Finds the first element in an array-like object that matches a type guard predicate.
@@ -114,6 +115,7 @@ export function find<T>(
   if (!source) {
     return undefined;
   }
+  fromIndex = toInteger(fromIndex);
   if (fromIndex < 0) {
     fromIndex = Math.max(source.length + fromIndex, 0);
   }
diff --git a/src/compat/array/new.ts b/src/compat/array/new.ts
new file mode 100644
index 00000000..a194cbfd
--- /dev/null
+++ b/src/compat/array/new.ts
@@ -0,0 +1,2 @@
+export const a = 1;
+export const b = 2;
`

describe("parseHunks", () => {
  test("splits files into hunks and counts added and removed lines", () => {
    const hunks = parseHunks(PATCH)
    expect(hunks.map((hunk) => [hunk.file, hunk.index, hunk.newStart, hunk.added, hunk.removed])).toEqual([
      ["src/compat/array/find.ts", 1, 4, 1, 0],
      ["src/compat/array/find.ts", 2, 115, 1, 0],
      ["src/compat/array/new.ts", 1, 1, 2, 0],
    ])
    expect(hunks[1]!.addedLines).toEqual([118])
    expect(hunks[2]!.addedLines).toEqual([1, 2])
  })
})

describe("pointedHunk", () => {
  const hunks = parseHunks(PATCH)
  const marker = /^.*?\/es-toolkit-3274f5a7\//

  test("a frame on a line inside a hunk labels that hunk", () => {
    const stack = `AssertionError: expected 1 to be 2
    at find (/Users/Shared/opencode-study/active/es-toolkit-3274f5a7/src/compat/array/find.ts:119:12)
    at /Users/Shared/opencode-study/active/es-toolkit-3274f5a7/src/compat/array/find.spec.ts:96:12`
    const found = pointedHunk(sourceFrames(stack, marker), hunks)
    expect(found?.hunk.index).toBe(2)
    expect(found?.frame).toEqual({ file: "src/compat/array/find.ts", line: 119 })
  })

  test("frames only in unchanged code or node_modules label nothing", () => {
    const stack = `Error
    at iteratee (/Users/Shared/opencode-study/active/es-toolkit-3274f5a7/src/compat/util/iteratee.ts:40:3)
    at x (/Users/Shared/opencode-study/active/es-toolkit-3274f5a7/node_modules/vitest/dist/index.js:1:1)`
    expect(pointedHunk(sourceFrames(stack, marker), hunks)).toBeUndefined()
  })
})

describe("failures", () => {
  test("a passed (self-closing) test before a failing one does not take its failure", () => {
    // Shape of bun's JUnit report (knip-8dd4fa20).
    const report = `<testsuite>
    <testcase name="getInputsFromScripts (unknown scripts)" file="test/util/get-inputs-from-scripts.test.ts" line="55" assertions="0" />
    <testcase name="getInputsFromScripts (sst bind and env)" file="test/util/get-inputs-from-scripts.test.ts" line="90">
      <failure type="AssertionError" message="Expected values to be strictly deep-equal">AssertionError: x&#10;      at /w/packages/knip/src/a.ts:12:3</failure>
    </testcase>
</testsuite>`
    const found = failures(report)
    expect([...found.keys()]).toEqual(["getInputsFromScripts (sst bind and env)"])
    expect(found.get("getInputsFromScripts (sst bind and env)")).toContain("AssertionError: x\n      at /w/packages/knip/src/a.ts:12:3")
  })
})

describe("isSourceHunk", () => {
  test("everything outside test files and fixtures is source, including workflows, docs and schema.json", () => {
    const knip = repoNamed("knip")
    const files = [
      "packages/knip/src/plugins/next/index.ts",
      ".github/workflows/ci.yml",
      "packages/docs/src/content/docs/reference/cli.md",
      "packages/knip/schema.json",
      "packages/knip/test/plugins/next.test.ts",
      "packages/knip/fixtures/plugins/next/next.config.js",
    ]
    expect(files.map((file) => isSourceHunk(knip, { file }))).toEqual([true, true, true, true, false, false])
  })
})
