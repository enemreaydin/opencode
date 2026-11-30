import { describe, expect, test } from "bun:test"
import path from "path"
import { decodeReport, rank } from "../src/report.ts"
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
    expect(ranked.map((item) => [item.id, item.rank, item.score, item.critical, item.level])).toEqual([
      ["b.ts#1", 1, 0, true, "critical"],
      ["a.ts#1", 2, 3, false, "score3"],
      ["d.ts#1", 3, 2, false, "score2"],
      ["c.ts#1", 4, 1, false, "score1"],
    ])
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

  test("score 0 is no data when a scored signal has none, and gray when everything was measured", () => {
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
      "index.ts#1": "score0",
      "docs.md#1": "score1",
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
