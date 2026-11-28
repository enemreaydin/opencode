# Evaluation plan
I created this file before running any evaluations. If I change anything later on, I will add it at the end of the file (Changes section) with the reason behind it.

What I want to show: if a reviewer reads only the riskiest 20% of the agent's changed lines (in the order /triage gives), they find more of the bugs than with a random order or with the model's own confidence per hunk.

## Tasks
I will choose a list of 40 candidate tasks, 10 of them hold-out; how many of the rest are run depends on the cost per task in the pilot since my budget is limited. I will choose them to be committed after the last training date of the model I will use (Anthropic Sonnet 5.5 - June 2026), so only commits from July 2026 or later. The agent is unmodified OpenCode at upstream commit 2204311ec6 with Sonnet 5.5. The task prompts will give only the expected function signatures, so the hidden tests can call the agent's code. 

The 10 hold-out tasks are picked at random with a fixed seed and listed in study/tasks/ before the first run. I will use them only once, for the final numbers.

The pilot uses development tasks only. If the budget runs short, I drop development tasks, never hold-out tasks. The hold-out tasks run last.

## Bugs
A bug means a failing hidden test. The hidden tests are the ones the real commit added. The agent never sees them. I only count hidden tests that pass on the human solution.

To find which hunk a bug is in, I will use the stack trace of the failing test and compare the agent's change with the human solution. I will check every label myself. A bug that spans several hunks counts as found if any of them is in the top 20%. Bugs with no matching hunk (i.e. missing code) are left out of the metric, and I will report how many there were.

## Ordering
There will be 4 signals: ungrounded identifier, self-disagreement, not executed, out of scope. Hunks with an ungrounded identifier come first, ordered among themselves by the other signals. The other signals have equal weights (weights.json). I will report churn separately and won't include it in the score. Remaining ties are broken at random with a fixed seed.

I will take hunks in order until the next one would go past 20% of the lines. That hunk doesn't count. The baselines use the same rule. The random baseline is the average of 1000 shuffles. For the confidence baseline, I will ask the same model to rate each hunk after the session.

I'll also report the full recall curve and the result with each signal removed. If the results are weak, I'll report them as they are.

## Changes