import { describe, expect, test } from "bun:test"
import { hunkSignals, mergeCoverage, parseLcov, runtimeLines, testsTheAgentRan, type Coverage } from "./coverage-signals"
import { parseHunks } from "./diff-hunks"

const ROOT = "/Users/Shared/opencode-study/active/knip-1d44f6a1"
const TESTS = [
  "packages/knip/test/plugins/next.test.ts",
  "packages/knip/test/plugins/next-turbopack-loaders.test.ts",
  "packages/knip/test/plugins/railway.test.ts",
  "packages/knip/test/util/scripts.test.ts",
]

describe("testsTheAgentRan", () => {
  test("bun test with a file, a filter or nothing; cd and workdir set the directory", () => {
    const ran = testsTheAgentRan(
      [
        // Real commands from the knip pilots.
        { command: "bun test test/plugins/next-turbopack-loaders.test.ts 2>&1 | tail -30", workdir: `${ROOT}/packages/knip`, status: "completed" },
        { command: "bun test test/plugins/next 2>&1 | tail -15; npx tsc --noEmit -p .", workdir: `${ROOT}/packages/knip`, status: "completed" },
        { command: "cd packages/knip && CI=1 bun test --timeout 30000 ./test/plugins/railway.test.ts", status: "completed" },
        { command: "cd packages/knip && bun test", status: "completed" },
      ],
      TESTS,
      ROOT,
    )
    expect(ran.map((item) => item.files)).toEqual([
      ["packages/knip/test/plugins/next-turbopack-loaders.test.ts"],
      ["packages/knip/test/plugins/next.test.ts", "packages/knip/test/plugins/next-turbopack-loaders.test.ts"],
      ["packages/knip/test/plugins/railway.test.ts"],
      TESTS,
    ])
  })

  test("reading a test file, a denied command and the package test script", () => {
    const ran = testsTheAgentRan(
      [
        { command: "cd packages/knip && cat test/plugins/next.test.ts", status: "completed" },
        { command: "bun test test/plugins/next.test.ts", status: "error" },
        { command: "cd packages/knip && pnpm test -- test/util", status: "completed" },
        { command: "cd packages/knip && pnpm run test", status: "completed" },
      ],
      TESTS,
      ROOT,
    )
    expect(ran.map((item) => item.files)).toEqual([["packages/knip/test/util/scripts.test.ts"], TESTS])
  })
})

describe("parseLcov / mergeCoverage", () => {
  test("paths relative to the test root become repo paths; hits add up", () => {
    const lcov = "SF:src/plugins/next/index.ts\nDA:1,1\nDA:5,0\nLF:2\nLH:1\nend_of_record\nSF:src/x.ts\nDA:2,3\nend_of_record\n"
    const one = parseLcov(lcov, "/w/packages/knip", "/w")
    expect([...one.keys()]).toEqual(["packages/knip/src/plugins/next/index.ts", "packages/knip/src/x.ts"])
    const merged = mergeCoverage([one, parseLcov("SF:src/x.ts\nDA:2,1\nDA:4,2\nend_of_record\n", "/w/packages/knip", "/w")])
    expect([...merged.get("packages/knip/src/x.ts")!]).toEqual([
      [2, 4],
      [4, 2],
    ])
  })
})

describe("runtimeLines", () => {
  test("type-only statements, blank and comment lines are not executable", () => {
    const text = `import type { X } from './x.ts';
import { y } from './y.ts';

// Railway config
export type Config = {
  build?: string;
};
interface Deploy {
  start: string;
}
export const z = (value: string) => {
  // inside
  return y(value);
};
`
    expect([...runtimeLines(text)]).toEqual([2, 11, 13, 14])
  })
})

describe("hunkSignals", () => {
  const PATCH = `diff --git a/packages/knip/src/a.ts b/packages/knip/src/a.ts
--- a/packages/knip/src/a.ts
+++ b/packages/knip/src/a.ts
@@ -1,2 +1,5 @@
 const a = 1;
+// comment
+const b = 2;
+const c = 3;
 export { a };
@@ -10,2 +13,3 @@
 const d = 4;
+const e = 5;
 const f = 6;
diff --git a/packages/knip/src/new.ts b/packages/knip/src/new.ts
new file mode 100644
--- /dev/null
+++ b/packages/knip/src/new.ts
@@ -0,0 +1,3 @@
+// a new file nobody loads
+
+export const g = 7;
diff --git a/packages/knip/src/gone.ts b/packages/knip/src/gone.ts
--- a/packages/knip/src/gone.ts
+++ b/packages/knip/src/gone.ts
@@ -1,2 +1,1 @@
 const h = 8;
-const i = 9;
`
  const cov = (lines: [number, number][]): Coverage => new Map([["packages/knip/src/a.ts", new Map(lines)]])

  test("rule (a): one line run only by the agent's tests flags the hunk; a line its runs missed is not executed", () => {
    const signals = hunkSignals(
      parseHunks(PATCH),
      {
        // Line 3 (b) runs in existing tests; line 4 (c) only in the agent's tests; line 14 (e) in both.
        existing: cov([[1, 1], [3, 2], [4, 0], [14, 1]]),
        agentTests: cov([[1, 1], [3, 1], [4, 1], [14, 1]]),
        agentRan: cov([[1, 1], [3, 1], [4, 1], [14, 0]]),
      },
      () => "// a new file nobody loads\n\nexport const g = 7;\n",
    )
    expect(signals.map((item) => [item.file.split("/").pop(), item.index, item.executable_added_lines, item.not_executed, item.only_agent_tests, item.no_data])).toEqual([
      // The comment line (2) is not in the coverage data, so it does not count.
      ["a.ts", 1, 2, 0, 1, false],
      ["a.ts", 2, 1, 1, 0, false],
      // Never loaded: the code line counts, ran nowhere.
      ["new.ts", 1, 1, 1, 0, false],
      // Only removes lines.
      ["gone.ts", 1, 0, 0, 0, true],
    ])
  })
})
