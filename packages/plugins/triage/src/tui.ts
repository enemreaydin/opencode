// The TUI part of /triage: shows toasts while the server part builds the report, and the page's URL when it is ready.
// Nothing goes into the session transcript.
import type { Plugin } from "@opencode/plugin/tui"
import { TriageEvents } from "./events.ts"

const plugin: Plugin.Definition = {
  id: "opencode.triage",
  setup(ctx) {
    const events = ctx.client.rpc(TriageEvents).events
    const stops = [
      events.on("started", (event) =>
        ctx.ui.toast.show({
          title: "/triage running",
          message: event.data.coverage
            ? "Ranking the agent's changes. Running the tests three times for coverage, this takes a minute…"
            : "Ranking the agent's changes…",
          variant: "info",
          // Stays until the ready or failed toast replaces it.
          duration: 10 * 60_000,
          sessionID: event.data.sessionID,
        }),
      ),
      events.on("ready", (event) =>
        ctx.ui.toast.show({
          title: "/triage ready",
          message: `${event.data.url} · ${event.data.hunks} source hunks${event.data.opened ? " · opened in your browser" : ""}`,
          variant: "success",
          duration: 60_000,
          sessionID: event.data.sessionID,
        }),
      ),
      events.on("failed", (event) =>
        ctx.ui.toast.show({ title: "/triage failed", message: event.data.message, variant: "error", duration: 30_000, sessionID: event.data.sessionID }),
      ),
    ]
    return () => {
      for (const stop of stops) stop()
    }
  },
}

export default plugin
