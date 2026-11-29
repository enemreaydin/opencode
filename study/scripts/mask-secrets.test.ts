import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { collectSecrets, findSecrets, maskSecrets } from "./mask-secrets"

// Made-up values in the shape of real keys.
const ANTHROPIC = "sk-ant-api03-" + "a1B2c3D4e5F6g7H8i9J0".repeat(3)
const GITHUB = "ghp_" + "Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2"

describe("maskSecrets", () => {
  test("masks key formats, exact known values and the home path", () => {
    const text = `key=${ANTHROPIC} token ${GITHUB} custom=plainsecretvalue123 dir=/Users/someone/work`
    const masked = maskSecrets(text, ["plainsecretvalue123"], "/Users/someone")
    expect(masked).toBe("key=[MASKED] token [MASKED] custom=[MASKED] dir=~/work")
    expect(findSecrets(masked, ["plainsecretvalue123"])).toEqual([])
  })

  test("masks the home path in any case and the account name as a whole word", () => {
    const text = '{"input":"/users/someone/desktop/x"} -rw-r--r--  1 someone  staff  12 a.ts  nosomeone'
    expect(maskSecrets(text, [], "/Users/someone", "someone")).toBe(
      '{"input":"~/desktop/x"} -rw-r--r--  1 user  staff  12 a.ts  nosomeone',
    )
  })

  test("masks inside JSON-escaped session text", () => {
    const text = JSON.stringify({ output: `export ANTHROPIC_API_KEY=${ANTHROPIC}\n` })
    expect(maskSecrets(text, [], "")).not.toContain("sk-ant-")
  })

  test("leaves ordinary text alone", () => {
    const text = "fix(clone): preserve DataView offset; sk-short; Bearer x"
    expect(maskSecrets(text, [], "")).toBe(text)
    expect(findSecrets(text, [])).toEqual([])
  })

  test("findSecrets reports what is left", () => {
    expect(findSecrets(`a ${GITHUB} b`, []).length).toBe(1)
    expect(findSecrets("a plainsecretvalue123 b", ["plainsecretvalue123"])).toEqual(["known secret value"])
  })
})

describe("collectSecrets", () => {
  test("takes secret-named environment variables and every stored login, longest first", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mask-secrets-"))
    const authFile = path.join(dir, "auth.json")
    fs.writeFileSync(authFile, JSON.stringify({ anthropic: { type: "api", key: ANTHROPIC } }))
    const secrets = collectSecrets({ MY_API_KEY: "envsecret-123456", HOME: "/Users/someone", SHORT_TOKEN: "abc" }, authFile)
    expect(secrets).toEqual([ANTHROPIC, "envsecret-123456"])
    fs.rmSync(dir, { recursive: true })
  })
})
