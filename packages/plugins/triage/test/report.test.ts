import { describe, expect, test } from "bun:test"
import path from "path"
import learned from "../../../../study/weights-learned.json" with { type: "json" }
import { decodeReport, rank, SIGNALS } from "../src/report.ts"
import { serve } from "../src/serve.ts"

const weights = { critical: ["ungrounded_identifier"], weights: { not_executed: 1, only_agent_tests: 1, out_of_scope: 1 }, reported_only: ["churn"], exploratory: ["self_disagreement"] }

function hunk(id: string, signals: { ungrounded_identifier: 0 | 1 | null; not_executed: 0 | 1 | null; only_agent_tests: 0 | 1 | null; out_of_scope: 0 | 1 | null }) {
  return { id, file: id.split("#")[0], index: 1, context: "", old_start: 1, new_start: 1, added: 1, removed: 0, lines: [], signals, coverage: null, identifiers: [], scope_reason: "only adds lines" }
}

describe("rank", () => {
  test("a critical signal goes first whatever the score, then the weighted sum, highest first", () => {
    const ranked = rank(
      [
        hunk("a.ts#1", { ungrounded_identifier: 0, not_executed: 1, only_agent_tests: 1, out_of_scope: 1 }),
        hunk("b.ts#1", { ungrounded_identifier: 1, not_executed: 0, only_agent_tests: 0, out_of_scope: 0 }),
        hunk("c.ts#1", { ungrounded_identifier: 0, not_executed: 1, only_agent_tests: 0, out_of_scope: 0 }),
        hunk("d.ts#1", { ungrounded_identifier: 0, not_executed: 1, only_agent_tests: 1, out_of_scope: 0 }),
      ],
      weights,
    )
    // heat = risk score over the highest possible one (every signal fired: 1 * (3 + 1) + 3 = 7).
    expect(ranked.map((item) => [item.id, item.rank, item.score, item.critical, item.level, item.heat])).toEqual([
      ["b.ts#1", 1, 0, true, "fired", 4 / 7],
      ["a.ts#1", 2, 3, false, "fired", 3 / 7],
      ["d.ts#1", 3, 2, false, "fired", 2 / 7],
      ["c.ts#1", 4, 1, false, "fired", 1 / 7],
    ])
  })

  test("with the learned weights, heat is the score over the sum of the weights and never falls before a lower hunk", () => {
    const ranked = rank(
      [
        hunk("a.ts#1", { ungrounded_identifier: 1, not_executed: 0, only_agent_tests: 0, out_of_scope: 0 }),
        hunk("b.ts#1", { ungrounded_identifier: 1, not_executed: 1, only_agent_tests: 1, out_of_scope: 1 }),
        hunk("c.ts#1", { ungrounded_identifier: 0, not_executed: 0, only_agent_tests: 1, out_of_scope: 0 }),
        hunk("d.ts#1", { ungrounded_identifier: 0, not_executed: 0, only_agent_tests: 0, out_of_scope: 1 }),
        hunk("e.ts#1", { ungrounded_identifier: 0, not_executed: 0, only_agent_tests: 0, out_of_scope: 0 }),
      ],
      { ...learned, reported_only: [], exploratory: [] },
    )
    const sum = SIGNALS.reduce((total, name) => total + learned.weights[name], 0)
    expect(ranked.map((item) => item.id)).toEqual(["b.ts#1", "c.ts#1", "d.ts#1", "a.ts#1", "e.ts#1"])
    expect(ranked.map((item) => item.heat)).toEqual(ranked.map((item) => item.score / sum))
    expect(ranked[0].heat).toBe(1)
    expect(ranked.map((item) => item.level)).toEqual(["fired", "fired", "fired", "fired", "none"])
    expect(ranked.every((item) => !item.critical)).toBe(true)
  })

  test("ties share a rank and keep file order", () => {
    const ranked = rank(
      [
        hunk("a.ts#1", { ungrounded_identifier: 0, not_executed: 0, only_agent_tests: 0, out_of_scope: 0 }),
        hunk("b.ts#1", { ungrounded_identifier: 0, not_executed: 1, only_agent_tests: 0, out_of_scope: 0 }),
        hunk("c.ts#1", { ungrounded_identifier: 0, not_executed: 0, only_agent_tests: 0, out_of_scope: 0 }),
      ],
      weights,
    )
    expect(ranked.map((item) => [item.id, item.rank, item.tied])).toEqual([
      ["b.ts#1", 1, 1],
      ["a.ts#1", 2, 2],
      ["c.ts#1", 2, 2],
    ])
  })

  test("code hunks come before Markdown and .github/ hunks unless those are critical; .json is code", () => {
    const ranked = rank(
      [
        hunk("README.md#1", { ungrounded_identifier: 0, not_executed: null, only_agent_tests: null, out_of_scope: 1 }),
        hunk(".github/workflows/ci.yml#1", { ungrounded_identifier: 1, not_executed: null, only_agent_tests: null, out_of_scope: 0 }),
        hunk("schema.json#1", { ungrounded_identifier: 0, not_executed: null, only_agent_tests: null, out_of_scope: 0 }),
        hunk("docs/guide.md#1", { ungrounded_identifier: 0, not_executed: null, only_agent_tests: null, out_of_scope: 0 }),
        hunk("a.ts#1", { ungrounded_identifier: 0, not_executed: 0, only_agent_tests: 0, out_of_scope: 0 }),
      ],
      weights,
    )
    expect(ranked.map((item) => [item.id, item.group, item.rank, item.tied])).toEqual([
      [".github/workflows/ci.yml#1", 0, 1, 1],
      ["schema.json#1", 0, 2, 2],
      ["a.ts#1", 0, 2, 2],
      ["README.md#1", 1, 4, 1],
      ["docs/guide.md#1", 1, 5, 1],
    ])
  })

  test("nothing fired is no data when a scored signal has none, and gray when everything was measured", () => {
    const ranked = rank(
      [
        hunk("types.ts#1", { ungrounded_identifier: 0, not_executed: null, only_agent_tests: null, out_of_scope: 0 }),
        hunk("index.ts#1", { ungrounded_identifier: 0, not_executed: 0, only_agent_tests: 0, out_of_scope: 0 }),
        hunk("docs.md#1", { ungrounded_identifier: 0, not_executed: null, only_agent_tests: null, out_of_scope: 1 }),
      ],
      weights,
    )
    expect(Object.fromEntries(ranked.map((item) => [item.id, item.level]))).toEqual({
      "types.ts#1": "nodata",
      "index.ts#1": "none",
      "docs.md#1": "fired",
    })
  })
})

describe("report", () => {
  test.each(["knip-6da55767.json", "sample-levels.json"])("fixture %s matches the schema", async (name) => {
    const report = decodeReport(await Bun.file(path.join(import.meta.dir, "..", "fixtures", name)).json())
    expect(report.source.length).toBeGreaterThan(0)
  })

  test("the server answers with the page and the report", async () => {
    const report = decodeReport(await Bun.file(path.join(import.meta.dir, "..", "fixtures", "sample-levels.json")).json())
    const server = serve(report)
    try {
      expect(server.url).toStartWith("http://127.0.0.1:")
      const page = await fetch(server.url)
      expect(await page.text()).toContain('src="/view.js"')
      expect(await (await fetch(new URL("/triage.json", server.url))).json()).toEqual(report)
      expect((await fetch(new URL("/view.js", server.url))).status).toBe(200)
      expect((await fetch(new URL("/missing", server.url))).status).toBe(404)
    } finally {
      server.stop()
    }
  })
})
