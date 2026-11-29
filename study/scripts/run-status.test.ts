import { describe, expect, test } from "bun:test"
import { endReason, isComplete } from "./run-status"

const step = (reason: string) => JSON.stringify({ type: "step_finish", part: { reason } })
const WEB = "Cancelled a request for input this run cannot answer: Web Search"

describe("endReason", () => {
  test("a cancelled web search after a normal last step is a finished run", () => {
    const reason = endReason("error", WEB, [step("tool-calls"), step("stop"), JSON.stringify({ type: "error", error: { message: WEB } })])
    expect(reason).toBe("finished (cancelled input request: Web Search)")
    expect(isComplete(reason)).toBe(true)
  })

  test("other errors, a run cut off mid-step and caps keep their recorded reason", () => {
    expect(endReason("error", "Overloaded", [step("stop")])).toBe("error")
    expect(endReason("error", WEB, [step("stop"), step("tool-calls")])).toBe("error")
    expect(endReason("cost cap", WEB, [step("stop")])).toBe("cost cap")
    expect(endReason("finished", null, [step("stop")])).toBe("finished")
    expect(isComplete("error")).toBe(false)
    expect(isComplete("timeout")).toBe(false)
  })
})
