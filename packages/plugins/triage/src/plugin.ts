// /triage [base]: ranks the agent's changed hunks by evidence from the session and the code, and opens the thermal
// view on 127.0.0.1. It makes no model call: it reads the session, runs git and the signal code, and serves a page.
// Options: `repo` names a study repository whose test-file rule to use (e.g. "knip"); `open: false` skips opening the
// browser; `coverage: false` skips the three test runs; `shards` splits each run (default 6, as in the study).
// Progress and the page's URL go to the TUI part (src/tui.ts) as events, shown as toasts, not into the transcript.
import { Plugin } from "@opencode/plugin"
import { buildReport, testRule } from "./build.ts"
import { TriageEvents } from "./events.ts"
import { serve } from "./serve.ts"
import { readSessions, type Message } from "./session.ts"

export default Plugin.define({
  id: "opencode.triage",
  async setup(ctx) {
    const options = ctx.options as { repo?: unknown; open?: unknown; coverage?: unknown; shards?: unknown }
    const rule = testRule(typeof options.repo === "string" ? options.repo : undefined)
    const coverage = options.coverage === false ? false : { shards: typeof options.shards === "number" ? options.shards : 6 }
    const open = options.open !== false
    // One page per session; running /triage again replaces it.
    const servers = new Map<string, ReturnType<typeof serve>>()
    const events = (await ctx.rpc.register(TriageEvents, {})).events

    async function report(sessionID: string, base: string) {
      const info = await ctx.session.get({ sessionID })
      const sessions = await readSessions(async (id) => (await ctx.session.context({ sessionID: id })) as Message[], sessionID)
      return buildReport({
        directory: info.location.directory,
        base: base.trim() || "HEAD",
        session: {
          id: info.id,
          title: info.title ?? info.id,
          model: info.model ? `${info.model.providerID}/${info.model.id}` : null,
        },
        sessions,
        rule,
        coverage,
      })
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "triage",
        description: "rank the agent's changes by evidence and open the thermal view [base, default HEAD]",
        execute: async (input) => {
          await events.emit("started", { sessionID: input.sessionID, coverage: coverage !== false })
          const built = await report(input.sessionID, input.prompt.text).catch(async (error: unknown) => {
            await events.emit("failed", { sessionID: input.sessionID, message: error instanceof Error ? error.message : String(error) })
            throw error
          })
          servers.get(input.sessionID)?.stop()
          const server = serve(built)
          servers.set(input.sessionID, server)
          console.log(`triage: ${server.url} (${built.source.length} source hunks)`)
          if (open) Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", server.url], { stdout: "ignore", stderr: "ignore" })
          await events.emit("ready", { sessionID: input.sessionID, url: server.url, hunks: built.source.length, opened: open })
        },
      })
    })

    return () => {
      for (const server of servers.values()) server.stop()
    }
  },
})
