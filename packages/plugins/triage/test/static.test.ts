import { afterAll, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { parseHunks } from "../../../../study/scripts/diff-hunks.ts"
import { agentDiff } from "../src/diff.ts"
import { staticSignals } from "../src/static.ts"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "triage-static-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

function git(...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" })
  if (!result.success) throw new Error(result.stderr.toString())
  return result.stdout.toString()
}

// The agent edits a file, adds a folder and links a package entry to it (like knip-a75309ed's fixture).
fs.mkdirSync(path.join(root, "src"))
fs.writeFileSync(path.join(root, "src/config.ts"), "export const port = 1\n")
git("init", "-q")
git("add", "-A")
git("commit", "-q", "-m", "base")
fs.writeFileSync(path.join(root, "src/config.ts"), "export const port = Number(process.env.APP_PORT)\n")
fs.mkdirSync(path.join(root, "packages/base"), { recursive: true })
fs.writeFileSync(path.join(root, "packages/base/tsconfig.json"), "{}\n")
fs.mkdirSync(path.join(root, "vendor/@x"), { recursive: true })
fs.symlinkSync("../../packages/base", path.join(root, "vendor/@x/base"))

test("a symlink to a folder is skipped like a deleted file; regular files keep their signals", async () => {
  const diff = await agentDiff(root, "HEAD")
  const hunks = parseHunks(diff.patch)
  expect(hunks.map((hunk) => hunk.file)).toContain("vendor/@x/base")
  const signals = staticSignals({ root: diff.root, base: diff.commit, hunks, task: "Read the port from the environment", parts: [] })
  expect(signals.map((item) => item.id)).toEqual(["packages/base/tsconfig.json#1", "src/config.ts#1", "vendor/@x/base#1"])
  expect(signals.find((item) => item.id === "src/config.ts#1")).toMatchObject({ ungrounded_identifier: 1 })
  expect(signals.find((item) => item.id === "vendor/@x/base#1")).toMatchObject({ ungrounded_identifier: 0, identifiers: [] })
})
