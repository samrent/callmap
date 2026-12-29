# Benchmark runs and changes

The runs in order, including those where callmap did not help. Costs are list price in US dollars. Raw data is in `results/`.

Commits: Django bb4be85, Excalidraw 65d0ecd, Flask 49943b5, httpx e347fb5, Hono 602ee77.

Not in the repository: the runner of the fifth run, the grading step of the sixth, and one exploratory run of 24 sessions on 27 December. That run asked the two broad questions of the sixth run, with the same key, inside a Claude Code session. Search against callmap, 8 sessions each: tool calls 11.0 → 6.9, tokens 406,357 → 338,481, cost $0.460 → $0.345 per session, key functions 54/60 → 56/60.

## Agent sessions

Whole agent sessions (`bench/agents.ts`, Claude Sonnet 5.6, 3 repeats, built-in search against search plus callmap). Every session in both arms scored 100%, so these questions cannot show a difference in accuracy.

| Second run, 23 December 2026, 7 questions | Sessions per arm | Cost | Context tokens | Tool calls |
|---|---|---|---|---|
| TypeScript, "list every use" | 6 | $0.194 → $0.156 | 367,819 → 251,089 | 15 → 8 |
| Python, "list every use" | 6 | $0.197 → $0.292 | 232,549 → 344,402 | 9 → 14 |
| Behaviour and call flows | 9 | $0.802 → $0.804 | 862,047 → 859,676 | 68 → 35 |
| All | 21 | $1.193 → $1.251 | 1,462,415 → 1,455,167 | 92 → 57 |

No overall cost saving. The grouping by language was chosen after seeing the results. Python loses where receivers have no known type: Django has 367 such `.delete` calls, `impact` then printed 25, and agents grepped for the rest.
The first run (4 questions, before answers included code and the text check) cost $0.843 against $0.847. Raw data is in `bench/results/`.

Third run, 24 December 2026, after unresolved uses were ordered by receiver name. Django only, 3 sessions per arm and question, search against callmap:

| Question | Cost | Context tokens | Tool calls | True answers shown by `impact`, before and after the ranking |
|---|---|---|---|---|
| `Storage.delete` (the case the ranking was built on) | $0.185 → $0.089 | 123,135 → 114,284 | 5 → 3 | 8/9, 9/9 |
| `BaseCache.set` | $0.258 → $0.231 | 241,101 → 218,575 | 12 → 11 | 19/19, 19/19 |
| `SessionBase.save` | $0.193 → $0.186 | 158,808 → 181,220 | 8 → 9 | 13/15, 13/15 |
| `Field.clean` (forms) | $0.186 → $0.156 | 204,001 → 191,392 | 13 → 7 | 29/29, 29/29 |
| `Signal.send` | $0.095 → $0.135 | 114,894 → 207,455 | 3 → 7 | 30/36, 30/36 |
| Last four, unseen when the ranking was written | $0.732 → $0.708 | 718,804 → 798,642 | 36 → 34 | 91/99, 91/99 |

Fourth run, same day, after `django/test/` stopped counting as tests (see the rule under Limits in the README). The two questions that had lost, 3 sessions per arm, search against callmap:

| Question | Cost | Context tokens | Tool calls | True answers shown by `impact` |
|---|---|---|---|---|
| `SessionBase.save` | $0.121 → $0.103 | 138,336 → 138,274 | 8 → 5 | 15/15 |
| `Signal.send` | $0.101 → $0.088 | 133,458 → 117,821 | 4 → 3 | 36/36 |

Agents searched again after `impact` in 1 of these 6 sessions, against 6 of 6 in the third run. These two questions are the ones the fix was made for, so this shows the fault is gone, not how often it occurs elsewhere.

On the unseen questions of the third run the ranking added no true answer. The 8 that are missing are all in `django/test/`, library code that callmap takes for tests and therefore only counts. The "wrong" column that `bench/agents.ts` prints also counts lines an agent names in order to exclude them; all 23 in this run were of that kind. Cost is noisy: the first session of a question often pays for writing the prompt cache.

Fifth run, 27 December 2026, on commit `7584690` (after the six fixes). All 11 questions, 3 sessions per arm, 66 sessions. The setup differs from the runs above, so compare only within this table: the sessions were subagents of a Claude Code session (Sonnet 5.6, medium effort) and not headless runs, callmap was called as a command and not over MCP, and every turn carried about 50,000 tokens of that session's own instructions. Cost is computed from token counts at list price.

| Search against callmap | Cost | Context tokens | Tool calls | Key places found |
|---|---|---|---|---|
| Lists of uses, 8 questions | $2.701 → $2.389 | 4,321,850 → 3,608,969 | 52 → 41 | 378/390 → 390/390 |
| Behaviour and call flows, 3 questions | $1.384 → $1.274 | 2,304,631 → 2,487,851 | 30 → 31 | 48/48 → 48/48 |
| All 11 | $4.085 → $3.663 | 6,626,481 → 6,096,820 | 82 → 72 | 426/438 → 438/438 |

Cost is 10% lower (95% interval when resampling the questions: 3% to 17%). The changes in context (-8%), turns (-6%) and time (-7%) have intervals that include zero. The 12 places search missed are one block: the `clean` calls in `django/test/testcases.py`, left out in 2 of 3 sessions of `Field.clean`. Agents still ran another search or read after callmap in 24 of 33 sessions. No answer listed a wrong place: all 21 lines the scorer flags are named in order to exclude them. The questions are the ones used while building the tool, not new ones. Raw data: `bench/results/2026-12-27-agents-harness.json`.

Sixth run, 28 December 2026, after the changes of that day (see the end of this page). Two broad questions, the ones codegraph publishes for Django ("How does Django's ORM build and execute a query from a QuerySet?") and Excalidraw ("How does Excalidraw render and update canvas elements?"). Clean headless sessions over MCP, Sonnet 5.6 and Opus 5.6, 3 sessions per combination, 36 in all, $10.62. "Before" is commit `7584690`. Means per session:

| | Tool calls | Turns | Tokens | Cost | Sessions that opened no file | Correct (0-10) | Complete (0-10) | Wrong claims |
|---|---|---|---|---|---|---|---|---|
| Search only | 11.3 | 3.9 | 118,156 | $0.306 | 0 of 12 | 9.4 | 8.3 | 9 |
| Before | 9.9 | 3.8 | 119,994 | $0.296 | 2 of 12 | 9.7 | 8.3 | 4 |
| Now | 6.3 (-44%) | 3.0 (-23%) | 95,715 (-19%) | $0.283 (-8%) | 6 of 12 | 9.7 | 7.8 | 4 |

95% intervals against search, resampling sessions within each question and model: calls -52% to -33%, tokens -35% to -1%, cost -18% to +6%, so the cost difference is not established. Excalidraw tokens -22%, Django -12%. By model: Sonnet 5.6 saves tokens on both (-29%, -38%), Opus 5.6 does not (+14%, -1%). Correctness and completeness were graded against the source by one judge per repository who did not know which arm wrote an answer. With Sonnet the answers are shorter on detail (6.5 complete against 7.5 for search). The list of key functions fixed before the run gives 78 of 90, against 83 for search; the difference is all in Excalidraw. Raw data: `bench/results/2026-12-28-broad-mcp.json`, runner: `bench/broad.ts`.

## Fixes of 24 December 2026

Six wrong-answer defects found in an internal review were fixed, then attacked three times by independent agents. Confirmed problems per pass: 34, 34 (19 new in the repairs), 22 (9 new, 3 of them wrong results). Every confirmed problem with a tried patch was applied after each pass; the code after the third set of patches has not been attacked. Tests: `test/defects.test.ts` (17).

Open after the third pass, besides the limits in the README: a very long file after an unclosed bracket (about 2,000 statements) or a chain of 8,000 calls overflows the extractor's stack and the file is left out, with an error; a config file that is a symlink to a device hangs or aborts the run; one Django call (`offset.split(":")`) is guessed in some fresh indexes and outside in others, because the checker's answer for its receiver varies between runs; in files no tsconfig covers, an incremental graph can differ from a fresh one in a few rows.

Measured after the last change, on fresh indexes: Flask 67.5% of observed calls verified, 97.1% precision; httpx 93.6%, 95.1% (both unchanged). Hono `impact Hono.request` 2 uses in code and 1,262 in tests (was 0 and 38). The five Django benchmark questions still show 99 of 99 key places. First index of Django 64 s (was 55 s): the checker is now also asked about receivers and module specifiers. The agent benchmark was rerun on 27 December, see the fifth run above.

## Changes of 28 December 2026

- Imports between packages of a workspace are followed to source without an install or a build. The checker is given link files that exist only in its memory; nothing is written to the repository. This follows the exports map, the declared version range and what is installed. A range that the package in the repository does not satisfy stays unresolved, and so does a plain version range in a pnpm workspace. Excalidraw without `node_modules`: verified references 90,270 → 127,456, unknown 58,825 → 21,354. Django, Flask and httpx are unchanged.
- `export default memo(X)` and `{ Row: RowStack }` are definitions of their own, so users of the default export or of `Stack.Row` lead to `X` and `RowStack`. A module loaded with `import()` counts as an inferred use of its default export. Before, `impact` could say "none unresolved" while such a use was missing.
- `explore` shows every named definition, whole when it fits. A bare name means the definition with exactly that name, or a member of a class named beside it, inherited ones included. Names that do not exist, or exist several times, are said. The answer stays within its budget.
- `explore` and `impact` took 5 to 12 s on Excalidraw because of one query without a usable index. Now about 0.15 s.
