// Masks API keys and other secrets in saved run data; the fork is public.
// run-task.ts masks every file before it is written into study/runs/. Before a commit, check the saved data:
//   bun study/scripts/mask-secrets.ts --check study/runs
// The check exits with 1 and lists the files if anything that looks like a secret is left.
import fs from "fs"
import os from "os"
import path from "path"

const MASK = "[MASKED]"
// Formats of well-known keys and tokens.
const PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bgh[opsur]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer [A-Za-z0-9._~+/-]{20,}=*/g,
]
const SECRET_NAME = /key|token|secret|password|credential|auth/i

// Exact values to mask: environment variables with secret-looking names, and every stored OpenCode login.
// They are only held in memory, never written anywhere.
export function collectSecrets(env: Record<string, string | undefined> = process.env, authFile = defaultAuthFile()) {
  const fromEnv = Object.entries(env)
    .filter(([name, value]) => SECRET_NAME.test(name) && (value ?? "").length >= 8)
    .map(([, value]) => value ?? "")
  const fromAuth = fs.existsSync(authFile) ? strings(JSON.parse(fs.readFileSync(authFile, "utf8"))).filter((value) => value.length >= 12) : []
  return [...new Set([...fromEnv, ...fromAuth])].toSorted((a, b) => b.length - a.length)
}

export function maskSecrets(text: string, secrets: string[], home = os.homedir(), user = os.userInfo().username) {
  const exact = secrets.reduce((result, secret) => result.split(secret).join(MASK), text)
  const masked = PATTERNS.reduce((result, pattern) => result.replace(pattern, MASK), exact)
  // The home path and the account name (e.g. the owner column of `ls -l`) name the developer; the fork is public.
  // Case-insensitive: tools and logs sometimes lower-case paths.
  const withoutHome = home ? masked.replace(new RegExp(escape(home), "gi"), "~") : masked
  return user ? withoutHome.replace(new RegExp(`\\b${escape(user)}\\b`, "gi"), "user") : withoutHome
}

function escape(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function findSecrets(text: string, secrets: string[]) {
  return [
    ...secrets.filter((secret) => text.includes(secret)).map(() => "known secret value"),
    ...PATTERNS.filter((pattern) => text.replace(new RegExp(MASK.replace(/[[\]]/g, "\\$&"), "g"), "").match(pattern)).map(
      (pattern) => pattern.source,
    ),
  ]
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(strings)
  if (value && typeof value === "object") return Object.values(value).flatMap(strings)
  return []
}

function defaultAuthFile() {
  return path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"), "opencode", "auth.json")
}

if (import.meta.main) {
  const dir = process.argv[3]
  if (process.argv[2] !== "--check" || !dir) throw new Error("usage: bun study/scripts/mask-secrets.ts --check <dir>")
  const secrets = collectSecrets()
  const findings = fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .map((file) => ({ file, found: findSecrets(fs.readFileSync(file, "utf8"), secrets) }))
    .filter((item) => item.found.length)
  for (const item of findings) console.log(`${item.file}: ${item.found.join(", ")}`)
  console.log(findings.length ? `${findings.length} file(s) with possible secrets` : "no secrets found")
  process.exit(findings.length ? 1 : 0)
}
