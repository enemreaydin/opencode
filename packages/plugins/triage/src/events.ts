// What /triage tells the TUI while it works: the server part emits these, the TUI part shows them as toasts, so the
// user sees that /triage is running (the coverage runs take a while) and gets the page's URL when it is ready.
// Standard Schema (from Effect Schema), so both sides get typed event data.
import { Schema } from "effect"

export const TriageEvents = {
  id: "opencode.triage",
  methods: {},
  events: {
    started: { schema: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String, coverage: Schema.Boolean })) },
    ready: {
      schema: Schema.toStandardSchemaV1(
        Schema.Struct({ sessionID: Schema.String, url: Schema.String, hunks: Schema.Number, opened: Schema.Boolean }),
      ),
    },
    failed: { schema: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String, message: Schema.String })) },
  },
} as const
