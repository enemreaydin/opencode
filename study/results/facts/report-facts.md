# Report facts

Computed on 2026-12-01 from the committed results, with no new runs: results/evaluation/holdout-descriptive.json and large-descriptive.json (a), labels/final and results/hidden-tests (b). Lower is better for "hunks read to the first bug".

## (a) Per task, hunks read to the first bug: /triage against the baselines

Better, equal, worse: the number of eligible tasks on which /triage reads a smaller, the same or a larger share of hunks before the first buggy hunk (the rule describe.ts uses: equal means a difference of at most 1e-9). Confidence is compared only on tasks with ratings (knip-52511b59 has none).

| Tasks | System | Against random (better / equal / worse, of n) | Against confidence (better / equal / worse, of n) |
|---|---|---|---|
| Hold-out | equal weights | 4 / 2 / 0 of 6 | 1 / 2 / 3 of 6 |
| Hold-out | learned weights | 4 / 2 / 0 of 6 | 1 / 2 / 3 of 6 |
| Large-diff | equal weights | 4 / 0 / 0 of 4 | 1 / 1 / 1 of 3 |
| Large-diff | learned weights | 4 / 0 / 0 of 4 | 1 / 1 / 1 of 3 |
| Both together | equal weights | 8 / 2 / 0 of 10 | 2 / 3 / 4 of 9 |
| Both together | learned weights | 8 / 2 / 0 of 10 | 2 / 3 / 4 of 9 |

On the hunks metric the equal and learned weights give the same share on every one of the 10 tasks, so their counts are identical; they differ only on the lines metric (knip-ad541764).

Per task (share of hunks read until and including the first buggy hunk):

| Split | Task | Equal | Learned | Random | Confidence |
|---|---|---|---|---|---|
| hold-out | knip-4237010c | 75.0% | 75.0% | 75.0% | 100.0% |
| hold-out | knip-199180da | 12.5% | 12.5% | 57.0% | 12.5% |
| hold-out | knip-98191a04 | 50.9% | 50.9% | 58.0% | 14.3% |
| hold-out | knip-c4ed619d | 37.4% | 37.4% | 62.4% | 25.0% |
| hold-out | knip-e667552d | 66.8% | 66.8% | 66.8% | 33.3% |
| hold-out | knip-260dbb91 | 50.0% | 50.0% | 75.0% | 50.0% |
| large | knip-54af1716 | 33.3% | 33.3% | 66.8% | 66.7% |
| large | knip-52511b59 | 6.7% | 6.7% | 43.5% | – |
| large | knip-cd1cc4ce | 18.4% | 18.4% | 26.4% | 6.7% |
| large | knip-ad541764 | 10.0% | 10.0% | 37.0% | 10.0% |

## (b) Totals for the limitations, all sets

Counted bugs are those evaluate.ts counts (accepted, moved or missing code; no bug was rejected). Mismatch: the hidden test expects behaviour, a name or a shape that a reasonable reading of the task text does not imply (labeling rule 5, Changes 2026-11-30).

| Set | Labeled tasks | Bugs | In the diff | Missing code | Buggy hunks | Mismatch in the diff | Mismatch missing code |
|---|---|---|---|---|---|---|---|
| Development | 33 | 60 | 47 | 13 | 33 | 18 | 9 |
| Hold-out | 12 | 20 | 11 | 9 | 6 | 0 | 5 |
| Large-diff | 6 | 27 | 14 | 13 | 7 | 3 | 8 |
| **All** | 51 | 107 | 72 | 35 | 46 | 21 | 22 |

Share missing code: 35 of 107 bugs (33%); bugs with a mismatch: 43 of 107 (40%).

Regressions: tests in the commit's test files that are not fail-to-pass and fail on the agent's code (results/hidden-tests, field `other`), split as in the Changes entry of 2026-11-30 into tests the commit added and tests that already existed at the parent commit (the test name is in the parent's version of the file). They are not bugs (rule 4).

| Set | Added tests failing | Runs | Of them resolved | Existing tests failing | Runs |
|---|---|---|---|---|---|
| Development | 14 | 6 | 2 | 3 | 1 |
| Hold-out | 2 | 1 | 0 | 1 | 1 |
| Large-diff | 0 | 0 | 0 | 1 | 1 |
| **All** | 16 | 7 | 2 | 5 | 3 |

Runs: development added knip-16d03f75, knip-1a34cf82, knip-3c2c1a53, knip-5bd46260, knip-9618185e, knip-de958a76 (resolved: knip-1a34cf82, knip-9618185e), existing knip-16d03f75; hold-out added knip-a113a5f4 (not labeled: one source hunk), existing knip-a092e407; large-diff existing knip-ad541764.

The Changes entry of 2026-12-01 counts "2 regression tests" for the hold-out and large-diff tasks (knip-a092e407, knip-ad541764), the ones recorded in their label files. By the split above, both are existing tests, and knip-a113a5f4, which is not labeled, adds 2 failing tests the commit added.
