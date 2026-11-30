import { describe, expect, test } from "bun:test"
import { hunkSignals, mergeCoverage, parseLcov, runtimeLines, shellCalls, testsTheAgentRan, type Coverage } from "./coverage-signals"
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

describe("testsTheAgentRan: node and failed commands", () => {
  const files = [
    "packages/knip/test/index.test.ts",
    "packages/knip/test/plugins/jest.test.ts",
    "packages/knip/test/plugins/vitest.test.ts",
    "packages/knip/test/workspaces/a.test.ts",
    "packages/knip/test/cli/cli.test.ts",
    "packages/knip/test/e2e/run.test.ts",
  ]
  const ran = (command: string, output = "", workdir = `${ROOT}/packages/knip`) =>
    testsTheAgentRan([{ command, workdir, status: "completed", output }], files, ROOT).map((item) => ({
      files: item.files.map((file) => file.replace("packages/knip/", "")),
      unclear: item.unclear,
    }))

  test("node --test with files, shell globs and quoted globs, relative to its directory", () => {
    expect(ran("node --test test/plugins/jest.test.ts 2>&1 | tail -20")).toEqual([{ files: ["test/plugins/jest.test.ts"], unclear: undefined }])
    expect(ran("node --test test/plugins/*.test.ts test/workspaces/a.test.ts")[0]!.files).toEqual([
      "test/plugins/jest.test.ts",
      "test/plugins/vitest.test.ts",
      "test/workspaces/a.test.ts",
    ])
    expect(ran("node --test 'test/**/*.test.ts'")[0]!.files).toEqual(files.map((file) => file.replace("packages/knip/", "")))
    expect(ran("cd packages/knip && node --test --test-name-pattern jest ./test/plugins/jest.test.ts", "", ROOT)[0]!.files).toEqual([
      "test/plugins/jest.test.ts",
    ])
    expect(ran("node --test packages/knip/test/plugins/vitest*.test.ts", "", ROOT)[0]!.files).toEqual(["test/plugins/vitest.test.ts"])
  })

  test("a subshell's cd applies until its closing parenthesis", () => {
    const result = testsTheAgentRan(
      [
        {
          command: "git status --short && (cd packages/knip && node --test test/plugins/jest.test.ts 2>&1 | grep pass); node --test packages/knip/test/index.test.ts",
          workdir: ROOT,
          status: "completed",
          output: "ℹ pass 1",
        },
      ],
      files,
      ROOT,
    )
    expect(result.map((item) => [item.cwd, item.files])).toEqual([
      ["packages/knip", ["packages/knip/test/plugins/jest.test.ts"]],
      [".", ["packages/knip/test/index.test.ts"]],
    ])
  })

  test("knip's run-test.js: whole suite, --smoke and --e2e", () => {
    expect(ran("node scripts/run-test.js")[0]!.files).toHaveLength(6)
    expect(ran("node scripts/run-test.js --runtime bun --smoke")[0]!.files).toEqual([
      "test/index.test.ts",
      "test/plugins/jest.test.ts",
      "test/plugins/vitest.test.ts",
      "test/workspaces/a.test.ts",
    ])
    expect(ran("node scripts/run-test.js --e2e")[0]!.files).toEqual(["test/e2e/run.test.ts"])
  })

  test("cases the command alone cannot settle keep no files and say why", () => {
    expect(ran("node --test")).toEqual([{ files: [], unclear: "node --test without files uses node's default patterns" }])
    expect(ran("node scripts/run-test.js --shard 1/4")).toEqual([{ files: [], unclear: "--shard runs a subset" }])
  })

  test("a runner that was not found ran nothing", () => {
    expect(ran("pnpm test --runtime bun --smoke", "zsh: command not found: pnpm")).toEqual([])
    expect(ran("cd ../.. && npm test", "sh: pnpm: command not found")).toEqual([])
    expect(ran("bun test test/plugins/jest.test.ts", "1 pass\n0 fail")[0]!.files).toEqual(["test/plugins/jest.test.ts"])
    // A missing tool elsewhere in the command does not cancel the test run.
    expect(ran("which corepack; node --test test/plugins/jest.test.ts", "corepack not found\n✔ jest")[0]!.files).toEqual([
      "test/plugins/jest.test.ts",
    ])
  })

  test("shellCalls keeps the output text of each shell call", () => {
    const sessions = [
      {
        messages: [
          {
            content: [
              { type: "tool", name: "shell", state: { status: "completed", input: { command: "pnpm test" }, content: [{ type: "text", text: "zsh: command not found: pnpm" }] } },
              { type: "tool", name: "read", state: { status: "completed", input: {} } },
            ],
          },
        ],
      },
    ]
    expect(shellCalls(sessions)).toEqual([{ command: "pnpm test", workdir: undefined, status: "completed", output: "zsh: command not found: pnpm" }])
  })
})

describe("testsTheAgentRan: runs while the agent's change is stashed", () => {
  const files = ["packages/knip/test/plugins/jest.test.ts", "packages/knip/test/plugins/vitest.test.ts"]
  const workdir = `${ROOT}/packages/knip`
  const summary = (calls: { command: string; status?: string; output?: string }[]) =>
    testsTheAgentRan(
      calls.map((call) => ({ workdir, status: "completed", ...call })),
      files,
      ROOT,
    ).map((item) => ({ files: item.files.map((file) => file.replace("packages/knip/test/plugins/", "")), stashed: !!item.stashed }))

  test("a run between stash and pop keeps no files; runs before the stash and after the pop count", () => {
    expect(
      summary([
        { command: "bun test test/plugins/jest.test.ts; git stash push -q -- src && bun test test/plugins/jest.test.ts; git stash pop -q; bun test test/plugins/vitest.test.ts" },
      ]),
    ).toEqual([
      { files: ["jest.test.ts"], stashed: false },
      { files: [], stashed: true },
      { files: ["vitest.test.ts"], stashed: false },
    ])
  })

  test("every stash form counts, with or without paths; apply ends it like pop", () => {
    for (const stash of ["git stash", "git stash -q", "git stash -u -q", "git stash push src/plugins/jest/index.ts -q", "git stash save wip"])
      expect(summary([{ command: `${stash} && bun test test/plugins/jest.test.ts; git stash apply -q; bun test test/plugins/vitest.test.ts` }])).toEqual([
        { files: [], stashed: true },
        { files: ["vitest.test.ts"], stashed: false },
      ])
  })

  test("the stash carries across calls, errored ones included, until a pop", () => {
    expect(
      summary([
        { command: "git stash -q", status: "error" },
        { command: "bun test test/plugins/jest.test.ts" },
        { command: "git stash list; git stash show" },
        { command: "bun test test/plugins/jest.test.ts" },
        { command: "git stash pop" },
        { command: "bun test test/plugins/jest.test.ts" },
      ]),
    ).toEqual([
      { files: [], stashed: true },
      { files: [], stashed: true },
      { files: ["jest.test.ts"], stashed: false },
    ])
  })

  test("a stash git refused stashed nothing", () => {
    const refused = "error: pathspec ':(prefix:14)packages/knip/packages/knip/src' did not match any file(s) known to git"
    expect(summary([{ command: "git stash -q -- packages/knip/src; bun test test/plugins/jest.test.ts", output: refused }])).toEqual([
      { files: ["jest.test.ts"], stashed: false },
    ])
    expect(summary([{ command: "git stash; bun test test/plugins/jest.test.ts", output: "No local changes to save" }])).toEqual([
      { files: ["jest.test.ts"], stashed: false },
    ])
  })

  test("shellCalls orders the calls of all sessions by time.created", () => {
    const call = (command: string, created: number) => ({
      type: "tool",
      name: "shell",
      time: { created },
      state: { status: "completed", input: { command }, content: "" },
    })
    const sessions = [{ messages: [{ content: [call("git stash pop", 3), call("git stash", 1)] }] }, { messages: [{ content: [call("bun test", 2)] }] }]
    expect(shellCalls(sessions).map((item) => item.command)).toEqual(["git stash", "bun test", "git stash pop"])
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
