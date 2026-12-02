// The thermal view. It renders /triage.json and decides nothing: rank, score, level and every signal value come from
// the report (packages/plugins/triage/src/report.ts). Definitions follow CLAUDE.md "Signal details".

const SIGNALS = [
  {
    key: "ungrounded_identifier",
    name: "Ungrounded identifier",
    pill: "Ungrounded name",
    definition:
      "A name on an added line (environment variable, config or object key, property, URL, string value) that appears in nothing the agent saw: the user's messages, tool outputs, the existing code. Names the agent defines in its own diff are shown as defined by the agent.",
  },
  {
    key: "not_executed",
    name: "Not executed",
    pill: "Not executed",
    definition:
      "At least one added executable line never ran in the tests the agent ran in its session. Line coverage only: a line counts as run even when a branch on it did not.",
  },
  {
    key: "only_agent_tests",
    name: "Only the agent's tests",
    pill: "Only the agent's tests",
    definition:
      "At least one added executable line ran in test files the agent added or changed, and in no test file that existed before.",
  },
  {
    key: "out_of_scope",
    name: "Out of scope",
    pill: "Out of scope",
    definition:
      "The hunk changes existing lines (not only adds) in a file the task does not name and that contains none of the functions the task names.",
  },
]
// Color (developer decision 2026-12-01): a continuous scale over hunk.heat, the risk score over the highest possible
// one (report.ts). 0 is gray; above 0 runs from light amber to deep red, interpolated in OKLCH so equal steps look
// equal. Lightness only falls along the scale, so a higher score is never lighter. No data is striped gray (CSS).
const AMBER = [0.8, 0.14, 78]
const RED = [0.45, 0.17, 27]
const GRAY = [138, 151, 168]

function heatRgb(t) {
  const [L, C, h] = AMBER.map((value, index) => value + (RED[index] - value) * t)
  const a = C * Math.cos((h * Math.PI) / 180)
  const b = C * Math.sin((h * Math.PI) / 180)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
  return linear.map((x) => Math.round(255 * Math.min(1, Math.max(0, x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055))))
}

// Sets the --lvl color the stylesheet uses for a hunk's strip segment, card edge, chip and diff tint.
function tone(hunk) {
  const rgb = hunk.level === "fired" ? heatRgb(hunk.heat) : GRAY
  return `--lvl:rgb(${rgb});--lvl-rgb:${rgb}`
}

function scoreText(hunk) {
  return hunk.level === "nodata" ? "No data" : hunk.score.toFixed(2)
}

const app = document.getElementById("app")
const report = await fetch("/triage.json")
  .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`triage.json: HTTP ${response.status}`))))
  .catch((error) => {
    app.innerHTML = `<p class="fatal">Could not load the report: ${esc(error.message)}</p>`
    throw error
  })

const hunks = report.source
// Every list of signals on the page runs heaviest first: critical signals, then by weight (report.weights).
SIGNALS.sort(
  (a, b) =>
    report.weights.critical.includes(b.key) - report.weights.critical.includes(a.key) ||
    (report.weights.weights[b.key] ?? 0) - (report.weights.weights[a.key] ?? 0),
)
const sizes = hunks.map((hunk) => hunk.added + hunk.removed)
const total = sizes.reduce((sum, size) => sum + size, 0)
const cumulative = sizes.map((_, index) => sizes.slice(0, index + 1).reduce((sum, size) => sum + size, 0))
// Shown rank: report.ts ranks ties like 1, 2, 2, 4; the page numbers the distinct ranks in order (1, 2, 2, 3) so the
// numbers run without gaps. Order and the report's rank are unchanged.
const places = new Map([...new Set(hunks.map((hunk) => hunk.rank))].map((rank, position) => [rank, position + 1]))
const maxScore = Object.values(report.weights.weights).reduce((sum, weight) => sum + weight, 0)
const storeKey = `triage:${report.session.id}:${report.generated_at}`
const state = {
  budget: 20,
  selected: 0,
  open: new Set([0]),
  reviewed: new Set(JSON.parse(localStorage.getItem(storeKey) ?? "[]")),
  // Wide view (panels in a row above the hunks) is the default; columns puts them in a left column.
  wide: true,
  // Open folds (details[data-fold]); all start closed. Kept by key, so a fold stays open from hunk to hunk.
  folds: new Set(),
}

document.title = `/triage · ${report.session.title}`
app.innerHTML = [topbar(), banners(), bench(), unranked(), footer(), help()].join("")
applyLayout()
applyBudget()
applySelection()
applyReviewed()
setTimeout(() => document.body.classList.remove("boot"), 900)

// Hunks are read whole, in order, while the lines read stay within the budget (the rule of study/scripts/metrics.ts).
function inBudget(index) {
  return cumulative[index] <= (state.budget / 100) * total
}

function topbar() {
  const first = report.task.split("\n").find((line) => line.trim()) ?? ""
  return `<header class="topbar"><div class="topbar-in">
    <div class="glyph" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
    <span class="brand">/triage</span>
    <span class="task-chip" title="${esc(report.session.id)}">${esc(report.session.title)}</span>
    <span class="prompt" title="${esc(report.task)}"><b>Task:</b> ${esc(first)}</span>
    <span class="topmeta"><span class="keys"><kbd>k</kbd> next · <kbd>j</kbd> previous · <kbd>m</kbd> reviewed · <kbd>?</kbd> keys</span>
      <span class="view-switch" role="group" aria-label="Layout"><button data-action="layout" data-wide="1" title="Panels in a row above the hunks (w)">Wide</button><button data-action="layout" data-wide="0" title="Panels in a column left of the hunks (w)">Columns</button></span></span>
  </div></header>`
}

function banners() {
  const items = [
    report.sample ? `<div class="banner sample"><b>Sample data.</b> ${esc(report.sample)}</div>` : "",
    ...report.warnings.map((warning) => `<div class="banner warn">${esc(warning)}</div>`),
  ].filter(Boolean)
  return items.length ? `<div class="banners">${items.join("")}</div>` : ""
}

function bench() {
  return `<main class="bench${state.wide ? " wide" : ""}" id="bench">
    <aside class="instrument">${budgetPanel()}${rosterPanel()}${legendPanel()}</aside>
    <section class="stream-col">
      <div class="stream-head"><h1>Ranked source hunks</h1>
        <span class="muted num">${plural(hunks.length, "hunk")} · ${plural(total, "changed line")}${report.session.model ? ` · ${esc(report.session.model)}` : ""}</span></div>
      <div class="stream" id="stream">${hunks.length ? hunks.map((hunk, index) => (hunk.group === 1 && hunks[index - 1]?.group !== 1 ? groupDivider() : "") + card(hunk, index)).join("") : '<div class="empty">The agent changed no source files.</div>'}</div>
    </section>
    <aside class="inspector" id="inspector"></aside>
  </main>`
}

function budgetPanel() {
  return `<section class="panel well budget">
    <div class="budget-head"><label for="budget" class="panel-title">Review budget</label>
      <span class="budget-pct num"><span id="pct">${state.budget}</span><small>%</small></span></div>
    <input id="budget" class="slider" type="range" min="0" max="100" step="1" value="${state.budget}" aria-label="Review budget, percent of changed source lines">
    <div class="slider-scale num">${[0, 20, 50, 100].map((mark) => `<span style="left:${mark}%">${mark}%</span>`).join("")}</div>
    <div class="dist-label">Source hunks in review order, width = changed lines</div>
    <div class="dist"><div class="dist-track">${hunks
      .map(
        (hunk, index) =>
          `<button class="seg lvl-${hunk.level}" data-seg="${index}" style="flex:${sizes[index]} 1 0;${tone(hunk)}" title="#${places.get(hunk.rank)} ${esc(hunk.file)} · score ${scoreText(hunk)} · ${plural(sizes[index], "line")}"></button>`,
      )
      .join("")}<span class="threshold" id="threshold"></span></div></div>
    <div class="readout">
      <div class="readout-row"><span><b id="lines-in" class="num">0</b> of ${total} changed source lines</span><span class="muted num" id="hunks-in"></span></div>
      <div class="readout-row"><span class="muted">Reviewed in budget</span><span class="num"><b id="reviewed-pct"></b> <span class="muted" id="reviewed-in"></span></span></div>
      <div class="progress"><i id="reviewed-bar"></i></div>
      <div class="readout-row sub"><span></span><span class="muted num" id="reviewed-all"></span></div>
      <div class="cut-note" id="cut-note"></div>
    </div>
  </section>`
}

function rosterPanel() {
  const computed = SIGNALS.filter((signal) => report.computed[signal.key]).length
  const rows = SIGNALS.map((signal) => {
    const on = report.computed[signal.key]
    const role = report.weights.critical.includes(signal.key)
      ? '<span class="role critical">critical</span>'
      : `<span class="role">weight ${report.weights.weights[signal.key].toFixed(2)}</span>`
    return `<div class="roster-row${on ? "" : " off"}"><span class="mark${on ? " on" : " na"}"></span><span>${signal.name}</span>${on ? role : '<span class="role">not computed</span>'}</div>`
  })
  return `<section class="panel">${fold(
    "roster",
    `<span class="panel-title">Signals in this run<small>${computed} of ${SIGNALS.length} computed</small></span>`,
    `<div class="roster">${rows.join("")}</div>
    <div class="roster-note">${report.weights.critical.length ? "A critical signal puts a hunk first, whatever its score. The other signals add their weight." : "Each signal that fires adds its weight; the weights were learned on the study's development tasks."} Markdown and .github/ hunks come after all code hunks${report.weights.critical.length ? " unless critical" : ""}.</div>`,
  )}</section>`
}

function legendPanel() {
  const stops = [0, 0.25, 0.5, 0.75, 1].map((t) => `rgb(${heatRgb(t)}) ${t * 100}%`).join(", ")
  return `<section class="panel"><div class="panel-title">Review priority</div>
    <div class="heat-bar" style="background:linear-gradient(90deg, ${stops})"></div>
    <div class="heat-scale num"><span>score above 0</span><span><b>${report.weights.critical.length ? "highest" : maxScore.toFixed(2)}</b> · every signal fired</span></div>
    <div class="legend"><span class="lvl-none" style="${tone({ level: "none" })}"><i></i>Nothing fired</span><span class="lvl-nodata"><i></i>No data</span></div>
    ${fold("legend-note", "What do gray and striped mean?", '<div class="roster-note">Gray: no signal fired. Striped: nothing fired, and at least one signal could not be measured (for example no executable added line).</div>')}
  </section>`
}

// Review groups come from /triage (study metrics.ts reviewGroup); the page only marks where the non-code group starts.
function groupDivider() {
  return `<div class="group-divider"><span>Non-code: Markdown and .github/</span><small>Read after every code hunk.${report.weights.critical.length ? " A critical signal keeps a hunk with the code." : ""}</small></div>`
}

function card(hunk, index) {
  const fired = SIGNALS.filter((signal) => hunk.signals[signal.key] === 1)
  return `<article class="hunk lvl-${hunk.level}" id="hunk-${index}" data-hunk="${index}" style="${tone(hunk)}">
    <button class="hunk-head" data-toggle="${index}">
      <span class="rank num">#${places.get(hunk.rank)}</span>
      <span class="chip-lvl lvl-${hunk.level}" title="Risk score">${scoreText(hunk)}</span>
      <span class="path">${pathHtml(hunk.file)}</span>
      <span class="range">${range(hunk)}</span>
      ${hunk.group === 1 ? '<span class="sig group">non-code</span>' : ""}
      <span class="head-right"><span class="done-stamp">✓ Reviewed</span><span class="stat">+${hunk.added} −${hunk.removed}</span><span class="state"></span></span>
    </button>
    <div class="peek"><ul class="why">${
      fired.length
        ? fired.map((signal) => `<li>${why(hunk, signal.key)}</li>`).join("")
        : `<li class="quiet">${hunk.level === "nodata" ? noData(hunk) : "No signal fired."}</li>`
    }</ul></div>
    <div class="hunk-body">${hunk.coverage ? gutterKey() : ""}<div class="diff-scroll">${diffTable(hunk, `r-${index}`, hotLines(hunk))}</div></div>
  </article>`
}

// Added lines that made a signal fire: shown darker in the diff.
function hotLines(hunk) {
  const lines = new Set()
  const coverage = hunk.coverage?.lines ?? []
  if (hunk.signals.not_executed === 1) for (const line of coverage) if (line.agent_ran === 0) lines.add(line.line)
  if (hunk.signals.only_agent_tests === 1) for (const line of coverage) if (line.agent_tests > 0 && line.existing === 0) lines.add(line.line)
  for (const name of hunk.identifiers ?? []) if (name.status === "ungrounded") lines.add(name.line)
  return lines
}

function diffTable(hunk, prefix, hot) {
  const coverage = new Map((hunk.coverage?.lines ?? []).map((line) => [line.line, line]))
  const ungrounded = (hunk.identifiers ?? []).filter((name) => name.status === "ungrounded")
  const rows = hunk.lines.map((line) => {
    const cov = line.type === "add" ? coverage.get(line.new) : undefined
    const names = line.type === "add" ? ungrounded.filter((name) => name.line === line.new).map((name) => name.name) : []
    return `<tr class="${line.type}${line.type === "add" && hot.has(line.new) ? " hot" : ""}"${line.new ? ` id="${prefix}-${line.new}"` : ""}>
      <td class="ln">${line.old ?? ""}</td><td class="ln">${line.new ?? ""}</td>
      <td class="cov">${cov ? meter(cov) : ""}</td>
      <td class="code"><span class="sgn">${line.type === "add" ? "+" : line.type === "del" ? "−" : " "}</span>${mark(line.text, names)}</td></tr>`
  })
  // The hunk's enclosing context (git's @@ text): the heading of the code block.
  const head = hunk.context ? `<tr class="ctx-head"><td colspan="4">@@ ${esc(hunk.context)}</td></tr>` : ""
  return `<table class="diff">${head}${rows.join("")}</table>`
}

// Above a diff with a coverage gutter: what each of its three boxes means.
function gutterKey() {
  return `<div class="cov-legend gutter-key"><b>Coverage</b><span>${dot(true, false)}left half: tests from before the change</span><span>${dot(false, true)}right half: tests the agent wrote or edited</span><span>${dot(true, true)}both</span><span>${dot(false, false)}neither</span></div>`
}

// Coverage gutter for an executable added line: one circle, the left half filled when a test from before the change
// ran it, the right half when a test the agent wrote or edited ran it. Every count is in the hover text.
function meter(line) {
  const title = `tests from before the change: ${line.existing} hits · tests the agent wrote or edited: ${line.agent_tests} · tests the agent actually ran: ${line.agent_ran}`
  return `<span class="meter" title="${title}">${dot(line.existing > 0, line.agent_tests > 0)}</span>`
}

function dot(left, right) {
  return `<svg class="dot" viewBox="0 0 12 12" aria-hidden="true">${left ? '<path d="M6 1.5 A4.5 4.5 0 0 0 6 10.5 Z" />' : ""}${right ? '<path d="M6 1.5 A4.5 4.5 0 0 1 6 10.5 Z" />' : ""}<circle cx="6" cy="6" r="4.5" /></svg>`
}

function mark(text, names) {
  const escaped = esc(text)
  return names.reduce((html, name) => html.split(esc(name)).join(`<span class="name-hit">${esc(name)}</span>`), escaped)
}

function inspector(index) {
  const hunk = hunks[index]
  if (!hunk) return '<div class="panel"><div class="empty">Nothing to review.</div></div>'
  const computed = SIGNALS.filter((signal) => report.computed[signal.key]).length
  const reviewed = state.reviewed.has(hunk.id)
  return `<div class="panel lvl-${hunk.level}" style="${tone(hunk)}">
    <div class="insp-top"><b>Evidence</b><span class="muted num">${index + 1} of ${hunks.length} in order</span></div>
    <div class="insp-rank">
      <div class="big num">#${places.get(hunk.rank)}</div>
      <div class="insp-lvl"><span class="chip-lvl lvl-${hunk.level}">${scoreText(hunk)}</span><br>${hunk.critical ? "Critical signal · " : ""}score ${hunk.score.toFixed(2)} of ${maxScore.toFixed(2)}${hunk.group === 1 ? " · non-code, read after code" : ""}${hunk.tied > 1 ? `<br>Same rank as ${plural(hunk.tied - 1, "other hunk")}, shown in file order` : ""}</div>
    </div>
    <div class="heat" title="Signals: fired, not fired, no data">${SIGNALS.map((signal) => {
      const value = hunk.signals[signal.key]
      return `<i class="${value === 1 ? "on" : value === null || !report.computed[signal.key] ? "na" : ""}" title="${signal.name}"></i>`
    }).join("")}</div>
    <div class="insp-file"><span class="insp-path">${pathWrap(hunk.file)}</span> <span class="range">${range(hunk)}</span><span class="stat">+${hunk.added} −${hunk.removed} · ${plural(sizes[index], "changed line")}${hunk.coverage ? ` · ${plural(hunk.coverage.executable_added_lines, "executable added line")}` : ""}</span></div>
    <div class="insp-h">Signals<small>${computed} of ${SIGNALS.length} computed</small></div>
    ${signalList(hunk, index)}
    ${testsBlock()}
    <div class="actions">
      <button class="btn primary${reviewed ? " done" : ""}" data-action="review">${reviewed ? "✓ Reviewed" : "Mark reviewed"} <kbd>m</kbd></button>
      <button class="btn" data-action="prev" title="Previous (j)">↑</button>
      <button class="btn" data-action="next" title="Next (k)">↓</button>
    </div>
  </div>`
}

// Fired signals in full; the others folded under one line ("3 other signals did not fire").
function signalList(hunk, index) {
  const fired = SIGNALS.filter((signal) => hunk.signals[signal.key] === 1)
  const quiet = SIGNALS.filter((signal) => hunk.signals[signal.key] !== 1)
  const rows = (list) => list.map((signal) => signalRow(hunk, signal, index)).join("")
  if (!quiet.length) return rows(fired)
  const label = fired.length ? `${plural(quiet.length, "other signal")}: did not fire or no data` : `${plural(quiet.length, "signal")}: none fired`
  return `${rows(fired)}${fold("quiet-signals", label, rows(quiet), "fold-quiet")}`
}

function signalRow(hunk, signal, index) {
  const value = hunk.signals[signal.key]
  const computed = report.computed[signal.key]
  const critical = report.weights.critical.includes(signal.key)
  const na = !computed || value === null
  const fired = value === 1
  // Fired signals carry their definition and line chips; the others are one line, the definition on hover.
  return `<div class="sigrow${fired ? " fired" : " quiet"}${na ? " na" : ""}"${fired ? "" : ` title="${esc(signal.definition)}"`}>
    <span class="mark${fired ? " on" : na ? " na" : ""}"></span>
    <span class="name">${signal.name}${critical ? '<span class="tag">CRITICAL</span>' : `<em>weight ${report.weights.weights[signal.key].toFixed(2)}</em>`}</span>
    <span class="verdict">${verdict(hunk, signal.key, value, computed)}</span>
    ${fired ? lineChips(hunk, signal.key, index) : ""}
    ${signal.key === "ungrounded_identifier" && computed ? namesTable(hunk, fired) : ""}
    ${fired ? fold(`def-${signal.key}`, "What this signal means", `<span class="def">${signal.definition}</span>`, "fold-def") : ""}
  </div>`
}

function verdict(hunk, key, value, computed) {
  if (!computed) return "Not computed for this run."
  if (value === null) return hunk.coverage ? "No data." : "No data: no executable added line."
  if (value === 1) return why(hunk, key)
  if (key === "out_of_scope") return `Not fired: ${esc(hunk.scope_reason)}.`
  if (key === "ungrounded_identifier")
    return hunk.identifiers.length ? `Not fired: all ${plural(hunk.identifiers.length, "name")} found in what the agent saw or defined.` : "Not fired: no target names on the added lines."
  return "Not fired."
}

// One plain sentence for a fired signal, naming the lines or names that made it fire.
function why(hunk, key) {
  const coverage = hunk.coverage?.lines ?? []
  if (key === "ungrounded_identifier") {
    const names = [...new Set(hunk.identifiers.filter((name) => name.status === "ungrounded").map((name) => name.name))]
    const shown = names.slice(0, 3).map((name) => `<code>${esc(name)}</code>`).join(", ") + (names.length > 3 ? ` and ${names.length - 3} more` : "")
    return `The agent wrote ${names.length === 1 ? "a name" : "names"} it never saw in your messages, its tool outputs or the existing code: ${shown}.`
  }
  if (key === "not_executed") {
    const lines = coverage.filter((line) => line.agent_ran === 0).map((line) => line.line)
    if (lines.length > 1 && lines.length === coverage.length)
      return `None of its ${lines.length} executable added lines ran in any test the agent ran (${lineList(lines).replace(/^Lines /, "lines ")}).`
    return `${lineList(lines)} never ran in any test the agent ran${coverage.length > 1 ? ` (${lines.length} of ${coverage.length} executable added lines)` : ""}.`
  }
  if (key === "only_agent_tests") {
    const lines = coverage.filter((line) => line.agent_tests > 0 && line.existing === 0).map((line) => line.line)
    return `${lineList(lines)} ran only in tests the agent wrote or changed itself; no test that existed before reaches ${lines.length === 1 ? "it" : "them"}.`
  }
  return "It changes existing lines in a file the task does not mention."
}

function noData(hunk) {
  const missing = SIGNALS.filter((signal) => signal.key in report.weights.weights && (hunk.signals[signal.key] === null || !report.computed[signal.key]))
  if (missing.some((signal) => !report.computed[signal.key])) return "No signal fired. The coverage signals were not computed for this run."
  if (hunk.group === 1) return "No signal fired. Not code, so the coverage signals do not apply."
  return `No signal fired. No executable added line, so ${missing.length === 1 ? `“${missing[0].name}” has` : "the coverage signals have"} no data.`
}

// "Line 135", "Lines 137–140", "Lines 12, 14–16 and 2 more ranges".
function lineList(lines) {
  const groups = runs(lines.toSorted((a, b) => a - b)).map((run) => (run.length > 1 ? `${run[0]}–${run.at(-1)}` : `${run[0]}`))
  const text = groups.slice(0, 3).join(", ") + (groups.length > 3 ? ` and ${groups.length - 3} more ranges` : "")
  return `${lines.length === 1 ? "Line" : "Lines"} ${text}`
}

function lineChips(hunk, key, index) {
  // Out of scope is about the file, not lines.
  if (key === "out_of_scope") return ""
  const coverage = hunk.coverage?.lines ?? []
  const lines =
    key === "not_executed"
      ? coverage.filter((line) => line.agent_ran === 0).map((line) => line.line)
      : key === "only_agent_tests"
        ? coverage.filter((line) => line.agent_tests > 0 && line.existing === 0).map((line) => line.line)
        : [...new Set(hunk.identifiers.filter((name) => name.status === "ungrounded").map((name) => name.line))]
  return lines.length
    ? `<span class="linechips">${runs(lines.toSorted((a, b) => a - b))
        .map((run) => `<button data-line="r-${index}-${run[0]}">L${run[0]}${run.length > 1 ? `–${run.at(-1)}` : ""}</button>`)
        .join("")}</span>`
    : ""
}

// Every target name on the added lines with where it was found; ungrounded first, then defined by the agent.
// When nothing is ungrounded the table is folded away behind a one-line summary.
function namesTable(hunk, fired) {
  if (!hunk.identifiers.length) return ""
  const order = (name) => (name.status === "ungrounded" ? 0 : name.status === "defined by the agent" ? 1 : 2)
  const rows = hunk.identifiers.toSorted((a, b) => order(a) - order(b))
  const table = (list) =>
    `<table class="names">${list
      .map(
        (name) =>
          `<tr><td>${esc(name.name)}</td><td class="muted">${name.kind} · L${name.line}</td><td class="${name.status === "ungrounded" ? "bad" : name.status === "defined by the agent" ? "own" : "muted"}">${esc(name.status.replace("grounded: ", ""))}</td></tr>`,
      )
      .join("")}</table>`
  const flagged = rows.filter((name) => order(name) < 2)
  const grounded = rows.filter((name) => order(name) === 2)
  const rest = grounded.length ? fold("names", `${fired ? plural(grounded.length, "other name") : plural(grounded.length, "name")}, found in what the agent saw`, table(grounded)) : ""
  return `${flagged.length ? table(flagged) : ""}${rest}`
}

function testsBlock() {
  if (!report.tests) return ""
  const ran = report.tests.ran
  // Identical runs (same command, folder and files) are listed once with a count.
  const key = (item) => JSON.stringify([item.command, item.cwd, item.files, item.unclear ?? "", item.stashed ?? false])
  const distinct = ran.filter((item, index) => ran.findIndex((other) => key(other) === key(item)) === index)
  const rows = distinct.map((item) => {
    const times = ran.filter((other) => key(other) === key(item)).length
    const files = item.stashed
      ? "run with the change stashed: tested the base code, not counted"
      : item.unclear
        ? `test files unclear: ${esc(item.unclear)}`
        : plural(item.files.length, "test file")
    return `<div class="ran"><code>${esc(item.command)}</code><span class="muted">${times > 1 ? `${times}× · ` : ""}in ${esc(item.cwd)} · ${files}</span></div>`
  })
  return fold(
    "tests",
    `<span class="insp-h">Tests the agent ran<small>${plural(ran.length, "run")}</small></span>`,
    `<div class="ran-list">${rows.length ? rows.join("") : '<span class="muted">The agent ran no tests in this session.</span>'}
      <div class="muted ran-files">Agent's test files: ${report.tests.agent_files.length ? report.tests.agent_files.map((file) => `<code>${pathWrap(file)}</code>`).join(", ") : "none"} · ${report.tests.existing_files} test files existed before</div></div>`,
    "fold-tests",
  )
}

function unranked() {
  if (!report.support.length) return ""
  const files = [...new Set(report.support.map((hunk) => hunk.file))]
  const lines = report.support.reduce((sum, hunk) => sum + hunk.added + hunk.removed, 0)
  const group = (role, label) => {
    const list = files.filter((file) => report.support.find((hunk) => hunk.file === file).role === role)
    if (!list.length) return ""
    return `<div class="group-label">${label}</div><div class="files">${list
      .map((file, position) => {
        const parts = report.support.filter((hunk) => hunk.file === file)
        return `<details class="file"><summary><span class="role">${role}</span><span class="path">${pathHtml(file)}</span><span class="stat">+${parts.reduce((sum, hunk) => sum + hunk.added, 0)} −${parts.reduce((sum, hunk) => sum + hunk.removed, 0)}</span></summary>
          <div class="diff-scroll">${parts.map((hunk) => diffTable(hunk, `s-${role}-${position}-${hunk.index}`, new Set())).join("")}</div></details>`
      })
      .join("")}</div>`
  }
  return `<section class="unranked"><div class="unranked-in">
    <div><h2>The agent's tests and fixtures</h2>
      <p>Not ranked. ${plural(files.length, "file")}, ${plural(lines, "changed line")}.</p>
      ${report.tests && coverageSummary() ? fold("coverage-summary", "How much of the added source code the tests reached", `${coverageSummary()}<p class="muted">Coverage runs took ${report.tests.duration_s} s.</p>`) : ""}</div>
    <div>${group("test", "Test files")}${group("fixture", "Fixtures")}</div>
  </div></section>`
}

// How many executable added source lines each kind of test run reached, summed over the ranked hunks.
function coverageSummary() {
  const lines = hunks.flatMap((hunk) => hunk.coverage?.lines ?? [])
  if (!report.tests || !lines.length) return ""
  const bar = (count, label) =>
    `<div class="cov-sum"><div>${count} of ${lines.length} ${label}</div><div class="progress"><i style="width:${(count / lines.length) * 100}%"></i></div></div>`
  return [
    bar(lines.filter((line) => line.agent_tests > 0).length, "executable added source lines ran in tests the agent wrote or edited"),
    bar(lines.filter((line) => line.existing > 0).length, "ran in tests from before the change"),
    bar(lines.filter((line) => line.agent_ran > 0).length, "ran in tests the agent actually ran"),
  ].join("")
}

function footer() {
  return `<footer class="colophon"><div>
    <span>Generated ${esc(new Date(report.generated_at).toLocaleString())}</span>
    <span>Project <code>${esc(report.project.directory)}</code> · base <code>${esc(report.project.base.slice(0, 12))}</code></span>
    <span>Session <code>${esc(report.session.id)}</code></span>
    <span>Order: <code>reviewGroup</code>, then <code>riskScore</code> (study/scripts/metrics.ts), weights study/weights-learned.json</span>
  </div></footer>`
}

function help() {
  return `<div class="help" id="help"><div class="help-card"><h3>Keys</h3><dl>
    <dt><kbd>k</kbd> <kbd>j</kbd></dt><dd>Next / previous hunk in review order. It opens; the one you leave folds.</dd>
    <dt><kbd>m</kbd></dt><dd>Mark the hunk reviewed and go to the next (again to unmark)</dd>
    <dt><kbd>o</kbd></dt><dd>Open or close the hunk</dd>
    <dt><kbd>w</kbd></dt><dd>Switch between the wide and the column layout</dd>
    <dt><kbd>?</kbd></dt><dd>Show or hide keys</dd>
  </dl></div></div>`
}

function applyBudget() {
  const count = hunks.filter((_, index) => inBudget(index)).length
  document.getElementById("pct").textContent = String(state.budget)
  const slider = document.getElementById("budget")
  slider.value = String(state.budget)
  slider.style.setProperty("--fill", `${state.budget}%`)
  document.getElementById("threshold").style.left = `${state.budget}%`
  document.getElementById("lines-in").textContent = String(count ? cumulative[count - 1] : 0)
  document.getElementById("hunks-in").textContent = `${count} of ${plural(hunks.length, "hunk")}`
  for (const [index] of hunks.entries()) {
    document.querySelector(`[data-seg="${index}"]`).classList.toggle("out", !inBudget(index))
    const element = document.getElementById(`hunk-${index}`)
    element.classList.toggle("in", inBudget(index))
    element.classList.toggle("out", !inBudget(index))
    element.querySelector(".state").textContent = inBudget(index) ? "In budget" : index === count ? "Would go past" : "Past budget"
  }
  document.querySelector(".budget-line")?.remove()
  if (hunks.length) {
    const line = document.createElement("div")
    line.className = "budget-line"
    line.innerHTML = `<span>${state.budget}% budget</span><small>${count ? cumulative[count - 1] : 0} of ${total} lines · ${plural(count, "hunk")} above</small>`
    const stream = document.getElementById("stream")
    stream.insertBefore(line, document.getElementById(`hunk-${count}`))
  }
  const first = sizes[0]
  document.getElementById("cut-note").innerHTML =
    hunks.length && state.budget > 0 && !count
      ? `The first hunk alone is ${first} of ${total} lines, so nothing fits ${state.budget}%. <button data-budget="${Math.ceil((first / total) * 100)}">Raise to ${Math.ceil((first / total) * 100)}%</button> to take it.`
      : ""
  applyReviewed()
}

function applyLayout() {
  document.getElementById("bench").classList.toggle("wide", state.wide)
  for (const button of document.querySelectorAll(".view-switch button")) button.classList.toggle("on", (button.dataset.wide === "1") === state.wide)
}

function applySelection() {
  for (const element of document.querySelectorAll(".hunk")) element.classList.toggle("selected", Number(element.dataset.hunk) === state.selected)
  for (const element of document.querySelectorAll(".seg")) element.classList.toggle("selected", Number(element.dataset.seg) === state.selected)
  for (const [index] of hunks.entries()) document.getElementById(`hunk-${index}`).classList.toggle("open", state.open.has(index))
  document.getElementById("inspector").innerHTML = inspector(state.selected)
}

function applyReviewed() {
  for (const [index, hunk] of hunks.entries()) {
    document.getElementById(`hunk-${index}`).classList.toggle("reviewed", state.reviewed.has(hunk.id))
    document.querySelector(`[data-seg="${index}"]`).classList.toggle("reviewed", state.reviewed.has(hunk.id))
  }
  // Progress is measured against the budget (the hunks you decided to read); the overall count is shown below it.
  const within = hunks.filter((_, index) => inBudget(index))
  const doneIn = within.filter((hunk) => state.reviewed.has(hunk.id)).length
  const share = within.length ? Math.round((doneIn / within.length) * 100) : 0
  document.getElementById("reviewed-pct").textContent = within.length ? `${share}%` : "–"
  document.getElementById("reviewed-in").textContent = within.length ? `${doneIn} of ${plural(within.length, "hunk")}` : "no hunk in budget"
  document.getElementById("reviewed-bar").style.width = `${share}%`
  const done = hunks.filter((hunk) => state.reviewed.has(hunk.id)).length
  document.getElementById("reviewed-all").textContent = hunks.length ? `${done} of ${plural(hunks.length, "hunk")} reviewed overall` : ""
}

function select(index, { open = true, scroll = true } = {}) {
  if (index < 0 || index >= hunks.length) return
  state.selected = index
  if (open) state.open.add(index)
  applySelection()
  if (scroll) document.getElementById(`hunk-${index}`).scrollIntoView({ block: "start", behavior: "smooth" })
}

// j/k: open the next hunk in review order and fold the one being left.
function step(delta) {
  const next = state.selected + delta
  if (next < 0 || next >= hunks.length) return
  state.open.delete(state.selected)
  select(next)
}

function toggleOpen(index) {
  if (state.open.has(index)) state.open.delete(index)
  else state.open.add(index)
}

function toggleReviewed() {
  const hunk = hunks[state.selected]
  if (!hunk) return
  const marking = !state.reviewed.has(hunk.id)
  if (marking) state.reviewed.add(hunk.id)
  else state.reviewed.delete(hunk.id)
  localStorage.setItem(storeKey, JSON.stringify([...state.reviewed]))
  // A hunk marked reviewed folds up; the next one opens.
  if (marking) state.open.delete(state.selected)
  applyReviewed()
  applySelection()
  if (marking) step(1)
}

// toggle does not bubble: listen in the capture phase.
document.addEventListener(
  "toggle",
  (event) => {
    const key = event.target.dataset?.fold
    if (!key) return
    if (event.target.open) state.folds.add(key)
    else state.folds.delete(key)
  },
  true,
)

document.addEventListener("input", (event) => {
  if (event.target.id !== "budget") return
  state.budget = Number(event.target.value)
  applyBudget()
})

document.addEventListener("click", (event) => {
  // A dropdown fold in the top panels closes when you click anywhere outside it.
  for (const open of document.querySelectorAll(".instrument details.fold[open]"))
    if (!open.contains(event.target) && getComputedStyle(open.querySelector(".fold-body")).position === "absolute") open.open = false
  const target = event.target.closest("[data-toggle], [data-seg], [data-line], [data-budget], [data-action]")
  if (!target) return
  if (target.dataset.toggle !== undefined) {
    const index = Number(target.dataset.toggle)
    if (state.selected !== index && state.open.has(index)) return select(index, { open: false, scroll: false })
    toggleOpen(index)
    return select(index, { open: false, scroll: false })
  }
  if (target.dataset.seg !== undefined) return select(Number(target.dataset.seg))
  if (target.dataset.budget !== undefined) {
    state.budget = Number(target.dataset.budget)
    return applyBudget()
  }
  if (target.dataset.line !== undefined) {
    const row = document.getElementById(target.dataset.line)
    if (!row) return
    row.scrollIntoView({ block: "center", behavior: "smooth" })
    row.classList.remove("flash")
    void row.offsetWidth
    row.classList.add("flash")
    return
  }
  const action = target.dataset.action
  if (action === "review") return toggleReviewed()
  if (action === "next") return step(1)
  if (action === "prev") return step(-1)
  if (action === "layout") {
    state.wide = target.dataset.wide === "1"
    applyLayout()
  }
})

document.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey || event.target.tagName === "INPUT") return
  const helpPanel = document.getElementById("help")
  if (event.key === "Escape") return helpPanel.classList.remove("show")
  if (event.key === "?") return helpPanel.classList.toggle("show")
  // Developer decision 2026-11-30: k steps down the review order, j back up.
  if (event.key === "k") return step(1)
  if (event.key === "j") return step(-1)
  if (event.key === "m") return toggleReviewed()
  if (event.key === "w") {
    state.wide = !state.wide
    return applyLayout()
  }
  if (event.key === "o") {
    toggleOpen(state.selected)
    applySelection()
  }
})

// A minimizable section, closed unless opened before (state.folds).
function fold(key, summary, body, extra = "") {
  return `<details class="fold ${extra}" data-fold="${key}"${state.folds.has(key) ? " open" : ""}><summary>${summary}</summary><div class="fold-body">${body}</div></details>`
}

function range(hunk) {
  const numbers = hunk.lines.map((line) => line.new).filter((line) => line !== null)
  const last = numbers.length ? Math.max(...numbers) : hunk.new_start
  return last > hunk.new_start ? `L${hunk.new_start}–${last}` : `L${hunk.new_start}`
}

// File name first, then its folder in gray; the folder is cut at its end when space runs out.
function pathHtml(file) {
  const slash = file.lastIndexOf("/")
  return `<b>${esc(file.slice(slash + 1))}</b>${slash >= 0 ? `<span class="dir">${esc(file.slice(0, slash))}</span>` : ""}`
}

// For narrow columns: may wrap after a slash, never inside a name.
function pathWrap(file) {
  const slash = file.lastIndexOf("/")
  return `${esc(file.slice(0, slash + 1)).replaceAll("/", "/<wbr>")}<b>${esc(file.slice(slash + 1))}</b>`
}

function runs(lines) {
  return lines.reduce((groups, line) => {
    const last = groups.at(-1)
    if (last && line === last.at(-1) + 1) last.push(line)
    else groups.push([line])
    return groups
  }, [])
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? "" : "s"}`
}

function esc(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char])
}
