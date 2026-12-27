# callmap

A code graph for coding agents. It answers "where is this, who uses it, what breaks if I change it" in one call instead of a chain of greps and file reads. Python, TypeScript and JavaScript. Runs locally, stores nothing in the repository.

## Use

```bash
node bin/callmap.js explore "how are redirects followed" --root /path/to/repo
```

```bash
node bin/callmap.js impact Client.send --depth 2 --root /path/to/repo
```

For Claude Code, run this inside the repository you want to query:

```bash
claude mcp add callmap -- node /absolute/path/to/callmap/bin/callmap.js mcp
```

It exposes two tools, `explore` and `impact`. There is no index step: every answer first syncs with the files on disk.

## Why it is built this way

1. An agent's context is re-sent on every turn. So: few round trips above all (each one re-sends about 20,000 tokens), two tool schemas, and answers complete enough that nobody has to check them.
2. The question behind every edge is "where is the name at this position defined?". Language servers already answer exactly that, so they are the resolver. No name matching first, no index artifact from CI.
3. Finding names is cheap and per file (tree-sitter). Resolving them is the costly part, so a reference is resolved again only when an input to its resolution changed. The four rules are at the top of `src/sync.ts`.
4. A wrong "nobody uses this" is worse than no answer. Every edge is verified or marked `~` (inferred by name), unresolved uses of the same name are listed, and `impact` accounts for every line where the name appears as text.

`extract.ts` text to definitions and references · `sync.ts` keeps the graph equal to the disk · `lsp.ts` language server client · `query.ts` answers · `store.ts` SQLite

## Sharing an index

`callmap export file.db` in CI, `callmap import file.db` in a clone. Files whose content matches are not re-parsed.

## Measured

On public repositories, 18-core Mac. Reproduce with `bench/`.

- Calls observed while the project's own tests ran, for calls that name their target: found 90.7% (Flask, of which 67.5% verified) and 94.5% (httpx, 93.6% verified).
- Verified edges, on lines where a call was observed: 97.1% and 95.1% matched what really ran.
- Size of one "who uses X" answer against `git grep`: `bench/answers.ts`. Answers have grown since they include code, so rerun it before quoting a number.
- Whole agent sessions (`bench/agents.ts`, Claude Sonnet 5.6, 3 repeats, built-in search against search plus callmap). Every session in both arms scored 100%, so these questions cannot show a difference in accuracy.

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

  Fourth run, same day, after `django/test/` stopped counting as tests (see the rule under Limits). The two questions that had lost, 3 sessions per arm, search against callmap:

| Question | Cost | Context tokens | Tool calls | True answers shown by `impact` |
|---|---|---|---|---|
| `SessionBase.save` | $0.121 → $0.103 | 138,336 → 138,274 | 8 → 5 | 15/15 |
| `Signal.send` | $0.101 → $0.088 | 133,458 → 117,821 | 4 → 3 | 36/36 |

  Agents searched again after `impact` in 1 of these 6 sessions, against 6 of 6 in the third run. These two questions are the ones the fix was made for, so this shows the fault is gone, not how often it occurs elsewhere.

  On the unseen questions of the third run the ranking added no true answer. The 8 that are missing are all in `django/test/`, library code that callmap takes for tests and therefore only counts. The "wrong" column that `bench/agents.ts` prints also counts lines an agent names in order to exclude them; all 23 in this run were of that kind. Cost is noisy: the first session of a question often pays for writing the prompt cache.

## Limits

- Tests are counted, not listed line by line. A file is a test by its name (`test_x.py`, `x.test.ts`, `conftest.py`) or because it is in a directory named `test`, `tests`, `__tests__`, `spec`, `specs` or `e2e`. One exception: a file in such a directory is code when non-test code under the directory's parent uses a symbol it defines, directly or through other files of that directory (`django/test/` is a library that `django/` itself uses). Known errors of this rule: a test helper imported by a setup or config file beside it (`setupTests.ts`, `playwright.config.ts`) is listed as code; a top-level test directory is never code; directories with other names (`runtime-tests/`, `fixtures/`) and a `tests.py` outside a test directory follow the name only.
- Calls made by syntax (`with`, `==`, `for`) to dunder methods are not tracked. The answer says so.
- `getattr` and names in strings are not edges. `impact` shows lines where the whole name is a string.
- Not tracked and not flagged: calling a function that another call returned, classes that satisfy a Protocol or interface without naming it.
- In dynamic code many receivers have no known type. Django has about 69,000 unresolved references of 668,000.
- A call path is a shortest path through possible calls, not a recorded execution.
- Installed dependencies improve results. A `.venv` or `venv` in the repository root is read, never run: its site-packages are searched, and its Python version reaches the checker through a small script callmap writes beside the index. Git is called with `core.fsmonitor=false`. Nothing in the indexed tree is executed.
- A file the tree-sitter grammar cannot fully read is marked. `status` lists such files and `impact` says so on any definition in one. Declarations that start a line are recovered from the text. Members the parser lost inside a class or interface are not: a use of one is counted on the type or not listed, and asking for it by name answers "no definition" with the file to search.
- A use behind an import the checker cannot follow is listed as unresolved under the name it imports, aliases included. Not covered: a re-export under another name (`export { A as B } from`), `const { A: B } = require(...)`, and Python `import missing as e` then `e.A()`.
- A call is guessed by name only onto a member when written `x.name()`, only onto something a module holds when written `name()` or `mod.name()`, never when the object is declared nowhere in the repository, and never when the name has more than three definitions. Guesses are marked `~`. The last rule drops true guesses with wrong ones: they stay listed as unresolved.
- A member whose name is quoted or computed (`'name'() {}`) is not a definition.
- A config reached through `[tool.pyright] extends` in pyproject.toml is not watched.
- Edits inside `node_modules` or an installed package do not trigger a refresh by themselves.

## Fixes of 24 December 2026

Six wrong-answer defects from an internal review (1, 2, 3, 4, 6, 7) were fixed, then attacked three times by independent agents. Confirmed problems per pass: 34, 34 (19 new in the repairs), 22 (9 new, 3 of them wrong results). Every confirmed problem with a tried patch was applied after each pass; the code after the third set of patches has not been attacked. Tests: `test/defects.test.ts` (17).

Open after the third pass, besides Limits: a very long file after an unclosed bracket (about 2,000 statements) or a chain of 8,000 calls overflows the extractor's stack and the file is left out, with an error; a config file that is a symlink to a device hangs or aborts the run; one Django call (`offset.split(":")`) is guessed in some fresh indexes and outside in others, because the checker's answer for its receiver varies between runs; in files no tsconfig covers, an incremental graph can differ from a fresh one in a few rows.

Measured after the last change, on fresh indexes: Flask 67.5% of observed calls verified, 97.1% precision; httpx 93.6%, 95.1% (both unchanged). Hono `impact Hono.request` 2 uses in code and 1,262 in tests (was 0 and 38). The five Django benchmark questions still show 99 of 99 key places. First index of Django 64 s (was 55 s): the checker is now also asked about receivers and module specifiers. The paid agent benchmark was not rerun.
