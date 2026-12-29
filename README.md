# callmap

A code graph for coding agents. It answers "where is this, who uses it, what breaks if I change it" in one call instead of a chain of greps and file reads. Python, TypeScript and JavaScript. Runs locally, stores nothing in the repository.

## Results

Two broad questions ("How does Django's ORM build and execute a query from a QuerySet?", "How does Excalidraw render and update canvas elements?"), 28 December 2026. Clean headless Claude Code sessions, callmap over MCP next to the built-in search tools, Sonnet 5.6 and Opus 5.6, 3 sessions per combination: 12 sessions per row. Means per session:

| | Tool calls | Tokens | Cost | Sessions that opened no file | Correct (0-10) | Complete (0-10) | Wrong claims, total |
|---|---|---|---|---|---|---|---|
| Search only | 11.3 | 118,156 | $0.306 | 0 of 12 | 9.4 | 8.3 | 9 |
| With callmap | 6.3 (-44%) | 95,715 (-19%) | $0.283 (-8%) | 6 of 12 | 9.7 | 7.8 | 4 |

What this does and does not show:

- 95% intervals, resampling sessions within each question and model: calls -52% to -33%, tokens -35% to -1%, cost -18% to +6%. A cost saving is not established. The intervals say nothing about other questions; resampling the four question and model pairs instead, the token interval includes zero.
- The token saving is all on Sonnet 5.6 (-29% on Django, -38% on Excalidraw). Opus 5.6 used 14% more on Django and 1% less on Excalidraw.
- Tool calls fell 67% on Sonnet and 24% on Opus. On Excalidraw, Opus made 25% more calls with callmap. The drop in wrong claims is all on Sonnet too (7 to 1; Opus 2 to 3).
- The indexes were built before the sessions, and that time is not counted. A first index takes about a minute on Django and 20 seconds on Excalidraw.
- Sonnet's answers were less complete with callmap (6.5 against 7.5). A list of key functions fixed before the run found 78 of 90 with callmap and 83 of 90 with search; the difference is all in Excalidraw.
- Two questions and three repeats are few. The questions were in use while the tool was being improved. The grades come from one model judge per repository, which did not know which setup wrote an answer.
- Narrower tasks ("list every use", call flows): a run of 66 sessions cost 10% less with callmap (95% interval 3% to 17%), in a different setup, with subagents that called callmap as a command. An earlier headless MCP run of 42 sessions cost 5% more with callmap.

The other runs, including those without a saving: [bench/RESULTS.md](bench/RESULTS.md). Raw data: [bench/results](bench/results).

## Use

Needs Node 24 or later. Not on npm: clone this repository and install its dependencies.

```bash
npm ci
```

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

It exposes two tools, `explore` and `impact`. There is no separate index step: the first query builds the index, and every answer first syncs with the files on disk. Over MCP, an answer that has waited 25 seconds is given from the graph as it stands and says that it is incomplete.

## Why it is built this way

1. An agent's context is re-sent on every turn. So: few round trips above all (each one re-sends about 20,000 tokens), two tool schemas, and answers complete enough that nobody has to check them.
2. The question behind every edge is "where is the name at this position defined?". Language servers already answer exactly that, so they are the resolver. No name matching first, no index artifact from CI.
3. Finding names is cheap and per file (tree-sitter). Resolving them is the costly part, so a reference is resolved again only when an input to its resolution changed. The four rules are at the top of `src/sync.ts`.
4. A wrong "nobody uses this" is worse than no answer. Every edge is verified or marked `~` (inferred by name), unresolved uses of the same name are listed (when there are many, counted by receiver), and `impact` accounts for every line of indexed code in the same language where the name appears as text (not for constructors and dunder methods).

`extract.ts` text to definitions and references · `sync.ts` keeps the graph equal to the disk · `lsp.ts` language server client · `query.ts` answers · `store.ts` SQLite

## Sharing an index

`callmap export file.db` in CI, `callmap import file.db` in a clone. Files whose content matches are not re-parsed.

## Accuracy of the graph

On public repositories, 18-core Mac. Measured with `bench/trace_calls.py` and `bench/recall.ts`; the traces are not in the repository.

- Calls observed while the project's own tests ran, for calls that name their target: found 90.7% (Flask, of which 67.5% verified) and 94.5% (httpx, 93.6% verified).
- Verified edges, on lines where a call was observed: 97.1% and 95.1% matched what really ran.
- Size of one "who uses X" answer against `git grep`: `bench/answers.ts`. Answers have grown since they include code, so rerun it before quoting a number.

## Limits

- Files over 1.5 MB, `*.min.js`, and everything in directories named `dist`, `build`, `out`, `vendor`, `venv`, `site-packages` and the like are skipped without a word, even when git tracks them. A function used only in such a file is reported as "none found (none unresolved)", which is wrong.
- `impact` prints at most four line numbers per caller. The totals are right, further lines of the same caller are left out without a mark.
- A definition written on one very long line is cut from the answer, so its source is not shown.
- A trivial edit in a file that others reach through inferred edges can re-resolve a large part of the graph. On Django this took from one to five minutes, during which answers are marked incomplete.
- `impact` does not accept names prefixed with the package (`httpx.Client.send`) or private members (`Hono.#clone`). It answers "no definition"; use `Client.send`.
- Tests are counted, not listed line by line. A file is a test by its name (`test_x.py`, `x.test.ts`, `conftest.py`) or because it is in a directory named `test`, `tests`, `__tests__`, `spec`, `specs` or `e2e`. One exception: a file in such a directory is code when non-test code under the directory's parent uses a symbol it defines, directly or through other files of that directory (`django/test/` is a library that `django/` itself uses). Known errors of this rule: a test helper imported by a setup or config file beside it (`setupTests.ts`, `playwright.config.ts`) is listed as code; a top-level test directory is never code; directories with other names (`runtime-tests/`, `fixtures/`) and a `tests.py` outside a test directory follow the name only.
- Calls made by syntax (`with`, `==`, `for`) to dunder methods are not tracked. The answer says so.
- `getattr` and names in strings are not edges. `impact` shows lines where the whole name is a string.
- Not tracked and not flagged: calling a function that another call returned, classes that satisfy a Protocol or interface without naming it.
- In dynamic code many receivers have no known type. Django has about 70,000 unresolved references of 688,000.
- A call path is a shortest path through possible calls, not a recorded execution.
- Installed dependencies improve results. A `.venv` or `venv` in the repository root is read, never run: its site-packages are searched, and its Python version reaches the checker through a small script callmap writes beside the index. Git is called with `core.fsmonitor=false`. Nothing in the indexed tree is executed.
- A file the tree-sitter grammar cannot fully read is marked. `status` lists such files and `impact` says so on any definition in one. Declarations that start a line are recovered from the text. Members the parser lost inside a class or interface are not: a use of one is counted on the type or not listed, and asking for it by name answers "no definition" with the file to search.
- A use behind an import the checker cannot follow is listed as unresolved under the name it imports, aliases included. Not covered: a re-export under another name (`export { A as B } from`), `const { A: B } = require(...)`, and Python `import missing as e` then `e.A()`.
- A call is guessed by name only onto a member when written `x.name()`, only onto something a module holds when written `name()` or `mod.name()`, never when the object is declared nowhere in the repository, and never when the name has more than three definitions. Guesses are marked `~`. The last rule drops true guesses with wrong ones: they stay listed as unresolved.
- A member whose name is quoted or computed (`'name'() {}`) is not a definition.
- A config reached through `[tool.pyright] extends` in pyproject.toml is not watched.
- Edits inside `node_modules` or an installed package do not trigger a refresh by themselves.

## Licence

[PolyForm Noncommercial 1.0.0](LICENSE.md). You may use, change and share callmap for any noncommercial purpose: personal projects, study, research, and work in schools, charities, public research and government. Commercial use needs a separate licence: open an issue to ask. The source is available, but this is not an open source licence.

Dependencies keep their own licences (MIT or Apache-2.0), and so do the short excerpts of Django, Flask, httpx, Hono and Excalidraw code quoted in the benchmark results.
