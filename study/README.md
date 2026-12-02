# /triage

`/triage` is an OpenCode command that ranks the hunks of an agent's diff by evidence from the agent's session. It shows them in a local page, the thermal view: hunks in review order, colored by risk, each with the reasons behind its color. It makes no model call.

This branch (`triage`) holds two things:

| Folder | What it is |
|---|---|
| `packages/plugins/triage/` | The plugin: the `/triage` command, the ranking and the thermal view. No core OpenCode file is changed. |
| `study/` | The experiment behind it: tasks, raw agent runs, labels, scripts and results. Every number in the report can be regenerated from here. |

## Try /triage

Requires Bun 1.4.4 or newer (the root `package.json` `packageManager` field) and git. Tested on macOS. The page opens with `open` on macOS and `xdg-open` on Linux.

```sh
git clone --branch triage https://github.com/enemreaydin/opencode.git
cd opencode
bun install
```

Save this as `triage.json` in the root of the clone. The relative path is resolved against the folder of this file.

```json
{ "plugins": [{ "package": "./packages/plugins/triage" }] }
```

Start OpenCode on any project with that config. The config path must be absolute, because `bun dev` runs from `packages/cli`:

```sh
OPENCODE_CONFIG=$PWD/triage.json bun dev /absolute/path/to/project --standalone
```

`--standalone` runs a private server, so this dev build does not replace an OpenCode service you may already have installed.

Give the agent a task. When it finishes, type `/triage`. The base is `HEAD`, so the uncommitted work and new files are ranked. If the agent committed its work, type `/triage <commit>` with the commit to compare against. A toast says the tests are running, then gives the page's URL (127.0.0.1 only) and opens it in the browser.

The coverage signals need a project whose tests run with `bun test`: the `test` script in `package.json` contains `bun test`, or `bunfig.toml` has a `[test]` section. In other projects those two signals show "no data", and the ranking uses the other two.

### Options

All are optional. They go in the plugin entry: `{ "package": "...", "options": { ... } }`.

| Option | Effect |
|---|---|
| `"repo": "knip"` | Use the study's test-file rule for knip. Without it, `test/`, `tests/`, `__tests__/`, `fixtures/`, `__fixtures__/` and `*.test.*` / `*.spec.*` files count as tests. |
| `"open": false` | Do not open the browser. The URL is still shown. |
| `"coverage": false` | Skip the three coverage test runs. |
| `"shards": 6` | Parallel `bun test` processes per coverage run. |

### The page

`k` moves to the next hunk, `j` to the previous one, `o` opens or closes a hunk, `m` marks it reviewed, `w` switches between the wide and column layouts, and `?` lists the keys. The slider sets a review budget as a share of the changed lines.

To see the page without running an agent, serve a saved report:

```sh
cd packages/plugins/triage
bun run preview                              # a real study run (knip-6da55767)
bun run preview fixtures/sample-levels.json  # made-up sample covering every color
```

It prints a URL and does not open the browser.

## Reproduce the results

The evaluation reads only files committed in `study/`. It needs no model call, no API key and no clone of knip. Run from the root of the clone:

```sh
bun study/scripts/evaluate.ts --split development --signals none --out /tmp/development.json
bun study/scripts/evaluate.ts --split holdout     --signals none --out /tmp/holdout.json
bun study/scripts/evaluate.ts --split large       --signals none --out /tmp/large.json
```

Each output is identical to the committed `study/results/evaluation/<split>.json`. The logs print the tables in the report: lines and hunks read until the first buggy hunk, first hunk buggy, recall at 20%, the baselines with bootstrap intervals, and the ablation.

The other result files regenerate in place. `git status` stays clean when they match:

```sh
bun study/scripts/describe.ts --split holdout   # also development, large: per-task tables and intervals
bun study/scripts/learn-weights.ts               # study/weights-learned.json
```

`--signals none` reuses the signal files in `study/results/signals/`. With `--signals eligible` or `--signals all`, the evaluation recomputes missing ones, which needs a knip clone (see below).

## Run the study again from scratch

This part spends money: one Sonnet 5.5 run cost $0.29 on average.

- **knip:** clone `https://github.com/webpro-nl/knip.git` into `../task-repos/knip`, next to the fork.
- **OpenCode:** the agent under study is unmodified OpenCode, built from upstream commit `2204311ec6`, at `../opencode-bin`.
- **Paths:** all can be changed with `--task-repos`, `--workspaces`, `--data`, `--binary` and `--active`.

| Step | Script |
|---|---|
| Find candidate commits | `find-candidates.ts <task-repos dir>` (`--large` for the large-diff set) |
| Pick the hold-out | `pick-holdout.ts` (fixed seed; prints the draw without `--write`) |
| Run one task | `run-task.ts --task <commit> --model <provider/model> --max-cost <usd> --max-steps <n>` |
| Run a split | `run-batch.ts --model ... --max-cost ... --max-steps ... --max-total <usd> [--split holdout --allow-holdout]` |
| Check the runs | `run-status.ts` |
| Hidden tests on the agent's code | `recheck-hidden-tests.ts` |
| Signals for one run | `static-signals.ts --run <run dir>`, `coverage-signals.ts --run <run dir>` |
| Model-confidence baseline | `confidence.ts --tasks <id,id,...>` (makes model calls) |
| Figures and facts | `figures.ts`, `resolved-by-size.ts` |

Every script starts with a comment that explains its usage and rules.

`run-task.ts` keeps the agent away from the answer:
- the workspace is at the parent commit and contains no later commits;
- the hidden tests are absent;
- knip's website, packages and repository are denied (`study/scripts/opencode-config.json`);
- every run is leak-checked.

## What is in study/

| Path | Contents |
|---|---|
| `EVALUATION_PLAN.md` | Hypothesis, metrics and rules, committed before any evaluation. Later decisions are only added in its "Changes" section, with date and reason. |
| `weights.json` | The pre-registered equal weights with the critical flag. |
| `weights-learned.json` | Weights learned on the development tasks; the plugin uses these. |
| `tasks/` | The commit screening, the task candidates with their task texts (`candidates.json`), the hold-out draws (`holdout-v1.json` was replaced before being run), the pilot. |
| `runs/<task>/` | Raw data per agent run: prompt, session log, diff, hidden-test results, leak check, cost. 113 runs; never edited after the run. |
| `results/hidden-tests/` | Hidden-test results used in the analysis (the commit's exact tests and fixtures over the agent's code). |
| `labels/final/` | Bug labels per failed task. `labels/suggested/` holds the suggestions they were reviewed from. |
| `results/signals/` | The four signals per hunk, per run. |
| `results/confidence/` | The model's self-reported confidence per hunk (baseline). |
| `results/evaluation/` | Evaluation output per split: `<split>.json`, logs and per-task descriptive results. |
| `results/facts/` | Supporting counts used in the report. |
| `results/disagreement-probe/` | The self-disagreement probe that failed and was dropped. |
| `scripts/` | Every script above, with tests. |

The order of work is visible in git:
- the plan and weights were committed before any pipeline code (`fc98642f67`);
- the tag `freeze-holdout` marks the system as frozen before the hold-out runs.

## Tests

```sh
cd packages/plugins/triage && bun test && bun run typecheck
cd study && bun test scripts/ && bun check --no-script -p tsconfig.json
```
