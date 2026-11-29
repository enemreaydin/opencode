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

NOTE: The decisions below are my own. Claude writes the text of the entries, and I review each one before committing.

- 2026-11-28: Changed how bugs are matched to hunks. Before: "I will check every label myself." Now: if the stack trace of a failing hidden test points to a line the agent changed, that hunk is labeled buggy automatically. Only when the stack trace points nowhere in the agent's diff, Claude Opus suggests a hunk and writes its evidence (the test, the line, the difference to the human solution); I read the evidence and accept or reject the suggestion. I will report how many labels came from each route. Reason: I can't reliably read TypeScript stack traces myself, so the old sentence would not have been true.
- 2026-11-28: Ties are no longer broken with one fixed seed. For /triage and the confidence baseline, the result is the average over 1000 random tie-breaks, like the random baseline. Reason: with one seed, the result partly depends on luck.
- 2026-11-28: The 20% is computed per task, and the results are summed over tasks (bugs found / all bugs). If a task's first hunk alone is over 20% of its lines, nothing is counted as found in that task, and I report how many such tasks there were.
- 2026-11-28: The hold-out set is picked per repository: 5 tasks from each, at random with a fixed seed. Reason: a fully random pick could take most hold-out tasks from one repository.
- 2026-11-28: Tests run with bun instead of npm. Both repositories install and pass their tests with bun.
- 2026-11-28: The agent sees only the commit subject, the linked issue if there is one, and the signatures where needed. It never sees the commit body. Reason: most commit bodies describe the fix step by step, which would give the agent the solution.
- 2026-11-28: Commits co-authored by an AI model are not used as tasks. Reason: their solution and hidden tests may be partly written by a model from the same family as the agent.
- 2026-11-28: Commits whose subject does not describe the code change are not used (for example a "test: add test" commit that also fixes code). Reason: the agent sees only the subject, so the task would ask for something other than what the hidden tests check.
- 2026-11-28: A failing hidden test counts as a bug even when the task text is vague and the agent's reading of it was reasonable. Reason: deciding afterwards which failures "don't count" would leave room to adjust the results.
- 2026-11-28: When a signature in the task text has no written return type, I copy the type from the human solution.
- 2026-11-28: A linked issue that is actually a pull request is not used as task text, because a PR description often contains the solution.
- 2026-11-28: PR and issue numbers (like "(#2026)") are removed from the task text. The agent keeps its web tools, but it is not allowed to open the task repository's own pages (its GitHub pages and its package pages on npm, unpkg and jsdelivr). If the agent still opens one of them, the task counts as leaked: it is left out of the results and the number of leaked tasks is reported.
- 2026-11-28: If a blocked page only appears in web search results and the agent did not open it, the task is marked "tried but blocked", not leaked, and the number of such tasks is reported. Reason: knip tasks often search for knip's own docs, and counting this as a leak would exclude most of them.
- 2026-11-28: A task also counts as leaked if the agent reads or names any file of this study outside its own workspace (the task list, run scripts, logs or other task workspaces). Reason: the free-model smoke test showed that OpenCode loads instruction files from parent folders, and the agent used them to find the real fix. Runs are now isolated so this can't happen, and the check is a backup.
- 2026-11-29: The agent's shell is also blocked from reaching the task repositories (their GitHub pages and API, raw files, packages and docs, and git clone/fetch of them) and from using the GitHub CLI. Reason: in a free-model smoke test the agent used curl to download the real fix after webfetch was blocked. The leak check stays as a backup.
- 2026-11-29: es-toolkit is dropped; all tasks now come from knip. A new hold-out set is drawn from the new pool with a new seed. The old hold-out set is not used as a hold-out; its 5 knip tasks, which were never run, go back into the pool like every other candidate. Reason: in the pilot, the agent solved all 3 es-toolkit tasks with no failing hidden test (Sonnet knows lodash, which es-toolkit mirrors, very well), while both knip tasks had bugs. A tool that finds bugs can only be measured where bugs happen. The decision is based on the 5 development pilot runs only; no hold-out task has been run. Consequence: the results describe one repository and tasks on which the agent makes mistakes.
- 2026-11-29: Self-disagreement is no longer part of the score; it is still computed on every task and reported separately. Reason: in the probe on a pilot bug, all 3 independent versions repeated the agent's mistakes, because the same model with the same context shares the same wrong idea. The mutation-testing fallback is not used: both pilot bugs are missing code (a missing option, a missing case), which mutation cannot change, and Stryker has no ready-made bun runner.
- 2026-11-29: New signal "only checked by the agent's own tests": a hunk's changed lines ran in tests the agent added or changed, but in no test that already existed in the repository. I designed this signal after seeing the 2 pilot bugs, where the agent misunderstood the task and then wrote a test that confirmed its own misunderstanding. The hold-out set, which I have not seen, is the real test of it.
- 2026-11-29: Commits whose fail-to-pass tests check only where the code lives (an import path the task text doesn't name), not what it does, are not used (63b075fe). Reason: the agent would fail them even with correct code, the same problem as the signature rule.