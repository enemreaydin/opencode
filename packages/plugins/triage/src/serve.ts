// Serves the thermal view and one report on 127.0.0.1 (a free port), so nothing leaves the machine.
import path from "path"
import type { Report } from "./report.ts"

const VIEW = path.join(import.meta.dir, "..", "view")
const FILES: Record<string, string> = { "/": "index.html", "/style.css": "style.css", "/view.js": "view.js" }

export function serve(report: Report, port = 0) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(request) {
      const pathname = new URL(request.url).pathname
      if (pathname === "/triage.json") return Response.json(report, { headers: { "cache-control": "no-store" } })
      const file = FILES[pathname]
      if (!file) return new Response("not found", { status: 404 })
      return new Response(Bun.file(path.join(VIEW, file)), { headers: { "cache-control": "no-store" } })
    },
  })
  return { url: server.url.href, stop: () => server.stop(true) }
}
