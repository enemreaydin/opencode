import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import {
  callsBeforeFirstChange,
  changedFunctions,
  contextFile,
  extractCode,
  instrument,
  probeDecode,
  probeEncode,
  sameIgnoringOrder,
  sameOutcome,
} from "./disagreement-probe"

const PARENT = `import { join } from './path.ts';

const keep = (a: number) => a + 1;

const resolve: Resolve = (program, { dir }) => {
  return [join(dir, 'a')];
};

export function old(x: string) {
  return x;
}
`

const AGENT = `import { join } from './path.ts';

const keep = (a: number) => a + 1;

const resolve: Resolve = (program, { dir }) => {
  const extra = 'b';
  return [join(dir, 'a'), join(dir, extra)];
};

export function old(x: string) {
  return x;
}

export const added = async (name: string) => name.toUpperCase();
`

describe("changedFunctions", () => {
  test("finds changed and added top-level functions, not unchanged ones", () => {
    const changed = changedFunctions(PARENT, AGENT)
    expect(changed.map((item) => [item.name, item.change])).toEqual([
      ["resolve", "changed"],
      ["added", "added"],
    ])
    expect(changed[0]!.header).toBe("const resolve: Resolve = (program, { dir }) =>")
  })
})

describe("contextFile", () => {
  test("shows the parent version of a changed function and an empty body for an added one", () => {
    const shown = contextFile(AGENT, changedFunctions(PARENT, AGENT))
    expect(shown).toContain("return [join(dir, 'a')];")
    expect(shown).not.toContain("extra")
    expect(shown).toContain("export const added = async (name: string) => {\n  // body removed\n};")
    expect(shown).not.toContain("toUpperCase")
  })
})

describe("instrument", () => {
  test("records each top-level call with arguments and outcome, and keeps behavior", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-test-"))
    const source = `export const twice = (items: number[], options: { read: (f: string) => string }) => {
  if (!items.length) throw new TypeError('empty');
  return items.map((item) => item * 2);
};
export function fact(n: number): number {
  return n <= 1 ? 1 : n * fact(n - 1);
}
`
    fs.writeFileSync(path.join(dir, "mod.ts"), instrument(source, ["twice", "fact"]))
    const record = path.join(dir, "calls.jsonl")
    process.env.PROBE_RECORD = record
    process.env.PROBE_TEST = "test/x.test.ts"
    const mod = await import(path.join(dir, "mod.ts"))
    expect(mod.twice([1, 2], { read: () => "" })).toEqual([2, 4])
    expect(() => mod.twice([], { read: () => "" })).toThrow(TypeError)
    expect(mod.fact(4)).toBe(24)
    delete process.env.PROBE_RECORD
    const lines = fs.readFileSync(record, "utf8").split("\n").filter(Boolean).map((line) => probeDecode(line))
    // The recursive calls of fact are not recorded: 3 top-level calls.
    expect(lines.map((line) => [line.fn, line.test])).toEqual([
      ["twice", "test/x.test.ts"],
      ["twice", "test/x.test.ts"],
      ["fact", "test/x.test.ts"],
    ])
    expect(lines[0].args[0]).toEqual([1, 2])
    expect(lines[0].outcome).toEqual({ returned: [2, 4] })
    expect(lines[1].outcome.threw.class).toBe("TypeError")
    expect(lines[2].outcome).toEqual({ returned: 24 })
    fs.rmSync(dir, { recursive: true })
  })
})

describe("probeEncode / probeDecode", () => {
  test("round-trips undefined, Map, Set and a known function argument", () => {
    const decoded = probeDecode(probeEncode([{ a: undefined, m: new Map([["k", 1]]), s: new Set(["x"]), readFile: () => "" }]))
    // A key whose value was undefined comes back missing (JSON.parse drops it); deep equality treats both alike.
    expect(decoded[0].a).toBeUndefined()
    expect(decoded[0].m.get("k")).toBe(1)
    expect(decoded[0].s.has("x")).toBe(true)
    expect(decoded[0].readFile(path.join(import.meta.dir, "disagreement-probe.test.ts"))).toContain("round-trips")
    const unknown = probeDecode(probeEncode({ other: () => 1 }))
    expect(() => unknown.other()).toThrow("was not recorded")
  })
})

describe("sameOutcome", () => {
  test("deep equality on returns, errors by class, order-only differences apart", () => {
    expect(sameOutcome({ returned: [{ a: 1, b: 2 }] }, { returned: [{ b: 2, a: 1 }] })).toBe(true)
    expect(sameOutcome({ threw: { class: "TypeError", message: "x" } }, { threw: { class: "TypeError", message: "y" } })).toBe(true)
    expect(sameOutcome({ threw: { class: "TypeError" } }, { returned: [] })).toBe(false)
    const a = { returned: [{ s: "x" }, { s: "y" }] }
    const b = { returned: [{ s: "y" }, { s: "x" }] }
    expect(sameOutcome(a, b)).toBe(false)
    expect(sameIgnoringOrder(a, b)).toBe(true)
  })
})

describe("callsBeforeFirstChange", () => {
  test("stops at the first edit or file-changing shell command; redirects to stderr or /dev/null are not changes", () => {
    const calls = [
      { name: "read", input: { path: "a" }, output: "" },
      { name: "shell", input: { command: "bun test x 2>&1 | tail -5; ls >/dev/null" }, output: "" },
      { name: "shell", input: { command: "cd x && mkdir shims && printf 'a' > shims/a.ts" }, output: "" },
      { name: "edit", input: {}, output: "" },
    ]
    expect(callsBeforeFirstChange(calls).length).toBe(2)
    expect(callsBeforeFirstChange([calls[0]!, calls[3]!]).length).toBe(1)
  })
})

describe("extractCode", () => {
  test("takes the code block that defines the function", () => {
    const response = "Here:\n```ts\nimport x from 'y';\n```\nand\n```ts\nconst resolve: Resolve = (p) => {\n  return [];\n};\n```"
    expect(extractCode(response, "resolve")).toBe("const resolve: Resolve = (p) => {\n  return [];\n};\n")
    expect(extractCode("no code", "resolve")).toBeUndefined()
  })
})
