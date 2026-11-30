// Opens the thermal view on a saved report: bun run preview [report.json] [--port 4192]
import path from "path"
import { parseArgs } from "util"
import { decodeReport } from "../src/report.ts"
import { serve } from "../src/serve.ts"

const args = parseArgs({ args: Bun.argv.slice(2), options: { port: { type: "string", default: "0" } }, allowPositionals: true })
const file = path.resolve(args.positionals[0] ?? path.join(import.meta.dir, "..", "fixtures", "knip-6da55767.json"))
const server = serve(decodeReport(await Bun.file(file).json()), Number(args.values.port))
console.log(`thermal view for ${path.basename(file)}: ${server.url}`)
