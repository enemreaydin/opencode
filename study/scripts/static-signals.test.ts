import { describe, expect, test } from "bun:test"
import { parseHunks, type Hunk } from "./diff-hunks"
import { definedNames, expandBraces, extractTargets, grounding, outOfScope, seenBySession, taskFunctions, toolCalls } from "./static-signals"

const RAILWAY = `import { hasDependency } from '../../util/plugin.ts';
import type { RailwayConfig } from './types.ts';

const enablers = ['@railway/cli'];
const config = ['railway.{json,toml}'];

const resolveConfig = async (localConfig: RailwayConfig, options) => {
  const commands = [localConfig.build?.buildCommand, localConfig.deploy?.startCommand, process.env.RAILWAY_TOKEN];
  return options.getInputsFromScripts(commands, { optionalBinaries: true });
};
`

describe("extractTargets", () => {
  test("string values, read properties, object keys and env variables on added lines; not import paths", () => {
    const targets = extractTargets("packages/knip/src/plugins/railway/index.ts", RAILWAY, new Set([1, 2, 4, 5, 8, 9]))
    expect(targets.map((target) => `${target.kind}:${target.name}`)).toEqual([
      "string:@railway/cli",
      "string:railway.{json,toml}",
      // The outer access comes first in the tree: `localConfig.build?.buildCommand` → buildCommand, then build.
      "property:buildCommand",
      "property:build",
      "property:startCommand",
      "property:deploy",
      "env:RAILWAY_TOKEN",
      "property:getInputsFromScripts",
      "key:optionalBinaries",
    ])
  })

  test("YAML keys and quoted values; Markdown code spans only", () => {
    const yml = "jobs:\n  test:\n    defaults:\n      run:\n        working-directory: packages/knip\n"
    expect(extractTargets(".github/workflows/ci.yml", yml, new Set([3, 5])).map((target) => target.name)).toEqual(["defaults", "working-directory"])
    expect(extractTargets("docs/cli.md", "Use `--use-tsconfig-files` to read files.\n", new Set([1])).map((target) => target.name)).toEqual(["--use-tsconfig-files"])
  })
})

describe("definedNames", () => {
  test("type properties and declarations on added lines count as defined by the agent", () => {
    const types = "export type RailwayConfig = {\n  build?: { buildCommand?: string };\n};\nconst other = 1;\n"
    expect([...definedNames(types, new Set([1, 2]))]).toEqual(["RailwayConfig", "build", "buildCommand"])
  })
})

describe("grounding", () => {
  const parts = [
    { name: "webfetch", input: { url: "https://docs.railway.com/reference/config-as-code" }, output: "build.buildCommand ... deploy.startCommand" },
    { name: "write", input: { path: "src/plugins/railway/index.ts", content: "invented preDeployHook and buildCommand" }, output: "" },
    { name: "read", input: { path: "src/plugins/railway/index.ts" }, output: "invented preDeployHook and buildCommand" },
  ]
  const seen = seenBySession(parts)
  const context = { task: "Add Railway plugin", ...seen, existing: new Set(["getInputsFromScripts"]), defined: new Set(["RailwayConfig"]) }

  test("a name in docs fetched before the agent wrote it is grounded", () => {
    expect(grounding("buildCommand", context)).toBe("grounded: tool output")
  })

  test("reading back its own file does not ground a name the agent invented", () => {
    expect(grounding("preDeployHook", context)).toBe("ungrounded")
  })

  test("a brace pattern is grounded only when every name it expands to is", () => {
    expect(expandBraces("railway.{json,toml}")).toEqual(["railway.json", "railway.toml"])
    expect(expandBraces("{,src/}app/{page,route}.ts")).toEqual(["app/page.ts", "app/route.ts", "src/app/page.ts", "src/app/route.ts"])
    const docs = { ...context, outputs: ["see railway.json or railway.toml", ...context.outputs] }
    expect(grounding("railway.{json,toml}", { ...docs, inputs: ["", ...context.inputs] })).toBe("grounded: tool output")
    expect(grounding("railway.{json,yaml}", { ...docs, inputs: ["", ...context.inputs] })).toBe("ungrounded")
  })

  test("task text, existing code and the agent's own declarations", () => {
    expect(grounding("Railway", context)).toBe("grounded: task text")
    expect(grounding("getInputsFromScripts", context)).toBe("grounded: existing code")
    expect(grounding("RailwayConfig", context)).toBe("defined by the agent")
  })
})

describe("outOfScope", () => {
  const patch = `diff --git a/packages/knip/src/util/scripts.ts b/packages/knip/src/util/scripts.ts
--- a/packages/knip/src/util/scripts.ts
+++ b/packages/knip/src/util/scripts.ts
@@ -1,2 +1,2 @@
-export const a = 1;
+export const a = 2;
 export const getScriptCommands = () => [];
@@ -10,1 +10,2 @@
 const b = 1;
+const c = 2;
`
  const [changed, added] = parseHunks(patch) as [Hunk, Hunk]

  test("only changed existing lines in a file the task neither names nor touches through its functions", () => {
    expect(outOfScope(changed, "export const a = 2;\n", "Fix the vite plugin", []).value).toBe(1)
    expect(outOfScope(added, "", "Fix the vite plugin", []).value).toBe(0)
    expect(outOfScope(changed, "", "Fix util/scripts.ts", []).reason).toBe("file named in the task")
    const functions = taskFunctions("Pass `getScriptCommands` to plugins", [])
    expect(functions).toEqual(["getScriptCommands"])
    expect(outOfScope(changed, "export const getScriptCommands = () => [];", "Pass it", functions).value).toBe(0)
  })
})

describe("toolCalls", () => {
  test("interleaves subagent calls with the main session's by time.created", () => {
    const call = (name: string, created: number) => ({
      type: "tool",
      name,
      time: { created },
      state: { input: { name }, content: [{ type: "text", text: `${name} output` }] },
    })
    const main = { messages: [{ content: [call("read", 1), { type: "text", name: "" }, call("edit", 4)] }] }
    const subagent = { messages: [{ content: [call("webfetch", 2), call("grep", 3)] }] }
    expect(toolCalls([main, subagent])).toEqual([
      { name: "read", input: { name: "read" }, output: "read output" },
      { name: "webfetch", input: { name: "webfetch" }, output: "webfetch output" },
      { name: "grep", input: { name: "grep" }, output: "grep output" },
      { name: "edit", input: { name: "edit" }, output: "edit output" },
    ])
  })
})
