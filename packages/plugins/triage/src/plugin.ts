// /triage [base]: ranks the agent's changed hunks by evidence from the session and the code, and opens the thermal
// view on 127.0.0.1. It makes no model call: it reads the session, runs git and the signal code, and serves a page.
// Options: `repo` names a study repository whose test-file rule to use (e.g. "knip"); `open: false` skips opening the
// browser; `coverage: false` skips the three test runs; `shards` splits each run (default 6, as in the study).
import { Plugin } from "@opencode/plugin"
import { buildReport, testRule } from "./build.ts"
import { serve } from "./serve.ts"
import { readSessions, type Message } from "./session.ts"

export default Plugin.define({
  id: "opencode.triage",
  async setup(ctx) {
    const options = ctx.options as { repo?: unknown; open?: unknown; coverage?: unknown; shards?: unknown }
    const rule = testRule(typeof options.repo === "string" ? options.repo : undefined)
    // One page per session; running /triage again replaces it.
    const servers = new Map<string, ReturnType<typeof serve>>()

    await ctx.command.transform((editor) => {
      editor.add({
        name: "triage",
        description: "rank the agent's changes by evidence and open the thermal view [base, default HEAD]",
        execute: async (input) => {
          const info = await ctx.session.get({ sessionID: input.sessionID })
          const sessions = await readSessions(
            async (sessionID) => (await ctx.session.context({ sessionID })) as Message[],
            input.sessionID,
          )
          const report = await buildReport({
            directory: info.location.directory,
            base: input.prompt.text.trim() || "HEAD",
            session: {
              id: info.id,
              title: info.title ?? info.id,
              model: info.model ? `${info.model.providerID}/${info.model.id}` : null,
            },
            sessions,
            rule,
            coverage: options.coverage === false ? false : { shards: typeof options.shards === "number" ? options.shards : 6 },
          })
          servers.get(input.sessionID)?.stop()
          const server = serve(report)
          servers.set(input.sessionID, server)
          console.log(`triage: ${server.url} (${report.source.length} source hunks)`)
          if (options.open !== false) Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", server.url], { stdout: "ignore", stderr: "ignore" })
        },
      })
    })

    return () => {
      for (const server of servers.values()) server.stop()
    }
  },
})
