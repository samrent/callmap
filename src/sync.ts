import { isBuiltin } from "node:module";
import { realpathSync as realpathSync_ } from "node:fs";
// Keeps the graph equal to the working tree.
//
// Invariant: after sync() completes, the graph is what a from-scratch index of the current files
// would produce. test/incremental.test.ts checks exactly that.
//
// A reference must be resolved again when any input to its resolution may have changed:
//   a. its own file changed;
//   b. the definition it pointed to is gone;
//   c. a definition with its name appeared or disappeared somewhere;
//   d. its file transitively depends on a file whose surface changed. The surface is the text minus
//      function bodies that cannot affect inferred types (those with a declared return type).
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism, freemem } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { extract, hashText, langOf, moduleName, EXTRACTOR_VERSION, type Facts, type Family } from "./extract.ts";
import { LspClient, type Loc } from "./lsp.ts";
import { EXACT, EXTERNAL, GUESS, LOCAL, PENDING, Store, UNKNOWN } from "./store.ts";
import { configFingerprint, dbPathFor, findRoot, listFiles, packageLinks, testDir, serverFor, workspacePackages, type Stat } from "./workspace.ts";

export interface SyncReport { files: number; changed: number; removed: number; resolved: number; pending: number; ms: number; errors: string[] }

const MAX_GUESSES = 3;
const SELF = new Set(["", ".", "self", "cls", "this", "super"]);
const MAX_HELPERS = 3;
const words = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_\W]+/g, " ").trim();

const TEST_RULE = "5"; // bump when flagTests changes, so existing indexes are re-flagged

export class Graph {
  readonly root: string;
  readonly store: Store;
  private servers = new Map<Family, LspClient>();
  private running: Promise<SyncReport> | null = null;
  private idle: NodeJS.Timeout | undefined;
  private failed = new Set<string>();
  onProgress: ((msg: string) => void) | undefined;

  constructor(from: string, dbPath?: string) {
    this.root = findRoot(from);
    this.store = new Store(dbPath ?? dbPathFor(this.root));
  }

  /** Concurrent callers share one run. */
  sync(): Promise<SyncReport> {
    return (this.running ??= this.doSync().finally(() => { this.running = null; }));
  }

  /** A sync that started before the caller asked may have missed the caller's last edit, so join it and go once more. */
  async fresh(): Promise<SyncReport> {
    if (this.running) await this.running.catch(() => {});
    return this.sync();
  }

  /**
   * A file in a directory named like tests is a test, unless the code beside that directory depends on
   * it through verified references: directly, or through other files of the same directory. A suite is
   * never imported by the code it tests; a testing library shipped inside a package (`django/test`) is.
   * "Beside" means under the directory's parent, and a top-level `tests/` has none: a script that
   * imports the test runner does not make the suite code.
   * Dependence is a use of a symbol the file defines. Naming a module is not one, or a single import
   * through a package's __init__ would carry the whole suite along. Neither is a reference with several
   * targets (a merged interface). A package file (__init__, index) follows the files next to it.
   * A function of the files and edges, so a file nobody touched can change sides, and an incremental
   * run ends where a fresh index would.
   */
  private flagTests() {
    const st = this.store, files = st.all("SELECT id,path,test FROM files");
    const dirOf = new Map<number, string>(), path = new Map<number, string>(files.map((f) => [f.id, f.path]));
    st.tx(() => {
      st.db.exec("CREATE TEMP TABLE IF NOT EXISTS cand(file INTEGER PRIMARY KEY); DELETE FROM temp.cand;");
      for (const f of files) {
        const d = testDir(f.path);
        if (d && d !== "name" && d.includes("/")) { dirOf.set(f.id, d); st.run("INSERT INTO temp.cand VALUES(?)", f.id); }
      }
      const users = new Map<number, number[]>(), code = new Set<number>(), queue: number[] = [];
      if (dirOf.size) for (const r of st.all(`SELECT DISTINCT d.file dst, s.file src FROM temp.cand c JOIN defs d ON d.file=c.file JOIN edges e ON e.dst=d.id
          JOIN sites s ON s.id=e.site AND s.status=${EXACT} AND s.file<>d.file
          WHERE d.kind<>'module' AND (SELECT count(*) FROM edges x WHERE x.site=s.id)=1`)) {
        const dir = dirOf.get(r.dst)!, from = path.get(r.src)!;
        if (dirOf.has(r.src)) { if (dirOf.get(r.src) === dir) (users.get(r.src) ?? users.set(r.src, []).get(r.src)!).push(r.dst); }
        else if (!testDir(from) && from.startsWith(dir.slice(0, dir.lastIndexOf("/") + 1)) && !code.has(r.dst)) { code.add(r.dst); queue.push(r.dst); }
      }
      for (let f = queue.pop(); f !== undefined; f = queue.pop()) for (const n of users.get(f) ?? []) if (!code.has(n)) { code.add(n); queue.push(n); }
      const dirs = new Set([...code].map((id) => dirname(path.get(id)!)));
      for (const f of files) if (dirOf.has(f.id) && /^(__init__\.py|index\.[cm]?[jt]sx?)$/.test(basename(f.path)) && dirs.has(dirname(f.path))) code.add(f.id);
      for (const f of files) {
        const test = Number(testDir(f.path) !== "" && !code.has(f.id));
        if (test !== f.test) st.run("UPDATE files SET test=? WHERE id=?", test, f.id);
      }
      st.setMeta("tests", TEST_RULE);
    });
  }

  /**
   * Another process may have indexed an edit that this one never saw: the stamps already match, so
   * nothing here tells the running pyright, and it would answer from the old text. Compare what the
   * graph holds with what the servers were last told, and start pyright afresh on any difference.
   * (The TypeScript server reads the disk itself.)
   */
  private told = new Map<string, string>();
  private env = "";
  private own = new Set<string>();
  private gen: string | undefined;
  private raced = false;
  private async catchUp() {
    this.gen = this.store.meta("gen"); // read before the hashes: a commit in between only makes us more careful
    const now = new Map<string, string>(this.store.all("SELECT path,hash FROM files").map((f) => [f.path, f.hash]));
    const py = this.servers.get("python"), ts = this.servers.get("ts");
    if (py || ts) {
      const foreign: { path: string; type: 1 | 2 | 3 }[] = [];
      for (const [p, h] of now) if (this.told.get(p) !== h && !this.own.has(p)) foreign.push({ path: join(this.root, p), type: this.told.has(p) ? 2 : 1 });
      for (const p of this.told.keys()) if (!now.has(p) && !this.own.has(p)) foreign.push({ path: join(this.root, p), type: 3 });
      if (foreign.length && py) { this.servers.delete("python"); await py.stop(); }
      if (foreign.length && ts) ts.filesChanged(foreign);
    }
    this.told = now;
    this.own.clear();
  }

  private async doSync(): Promise<SyncReport> {
    const t0 = performance.now(), errors: string[] = [];
    clearTimeout(this.idle);
    let listed = listFiles(this.root);
    let { changed, removed } = await this.applyFacts(listed, errors);
    let resolved = 0;
    for (let round = 0; ; round++) {
      this.raced = false;
      await this.catchUp();
      // Flags are owed from the moment edges may change until flagTests has run, even if this run dies in between.
      if (this.store.get("SELECT 1 FROM sites WHERE status=0 LIMIT 1")) this.store.setMeta("tests", "");
      resolved += await this.resolvePending(listed, errors);
      if (!this.raced || round >= 5) break;
      listed = listFiles(this.root);
      const again = await this.applyFacts(listed, errors);
      changed += again.changed; removed += again.removed;
    }
    if (changed || removed || resolved || this.store.meta("tests") !== TEST_RULE) this.flagTests();
    const pending = this.store.get("SELECT count(*) n FROM sites WHERE status=0")!.n;
    // Language servers hold a lot of memory. Let them go when nobody is asking.
    this.idle = setTimeout(() => void this.stopServers(), 10 * 60_000);
    this.idle.unref();
    return { files: listed.length, changed, removed, resolved, pending, ms: Math.round(performance.now() - t0), errors };
  }

  // ---- Phase 1: facts. After this, definitions and text positions match the disk. ----------------
  private async applyFacts(listed: Stat[], errors: string[]) {
    const st = this.store;
    const known = new Map(st.all("SELECT id,path,hash,stamp,surface FROM files").map((f) => [f.path, f]));
    const seen = new Set(listed.map((f) => f.path));
    const removed = [...known.values()].filter((f) => !seen.has(f.path));
    const touched: { stat: Stat; hash: string; facts: Facts }[] = [];
    const restamp: Stat[] = [];

    const reparse = st.meta("extractor") !== EXTRACTOR_VERSION; // facts written by other extraction rules are not facts
    for (const stat of listed) {
      const old = known.get(stat.path);
      if (!reparse && old?.stamp === stat.stamp) continue;
      try {
        const text = readFileSync(join(this.root, stat.path), "utf8"), hash = hashText(text);
        if (!reparse && old?.hash === hash) { restamp.push(stat); continue; }
        touched.push({ stat, hash, facts: await extract(stat.path, text.includes("\0") ? "" : text) });
        if (touched.length % 200 === 0) this.onProgress?.(`parsed ${touched.length} files`);
      } catch (e) { errors.push(`${stat.path}: ${(e as Error).message}`); }
    }

    const config = configFingerprint(this.root, listed), configChanged = st.meta("config") !== config;
    const env = hashText(config + JSON.stringify(serverFor("python", this.root, listed).settings));
    if (configChanged || env !== this.env) await this.stopServers();
    this.env = env;
    if (!touched.length && !removed.length && !restamp.length && !configChanged && !reparse) return { changed: 0, removed: 0 };

    st.tx(() => {
      st.setMeta("tests", "");
      st.setMeta("gen", String(Number(st.meta("gen") ?? 0) + 1));
      st.setMeta("extractor", EXTRACTOR_VERSION);
      for (const s of restamp) st.run("UPDATE files SET stamp=? WHERE path=?", s.stamp, s.path);
      st.db.exec("CREATE TEMP TABLE IF NOT EXISTS seed(file INTEGER PRIMARY KEY); CREATE TEMP TABLE IF NOT EXISTS reach(file INTEGER PRIMARY KEY); DELETE FROM temp.reach; CREATE TEMP TABLE IF NOT EXISTS quiet(file INTEGER PRIMARY KEY); CREATE TEMP TABLE IF NOT EXISTS names(name TEXT PRIMARY KEY); DELETE FROM temp.seed; DELETE FROM temp.quiet; DELETE FROM temp.names;");
      for (const f of removed) st.run("INSERT OR IGNORE INTO temp.seed VALUES(?)", f.id);
      for (const t of touched) {
        const old = known.get(t.stat.path);
        if (old) st.run(old.surface !== t.facts.surface ? "INSERT OR IGNORE INTO temp.seed VALUES(?)" : "INSERT OR IGNORE INTO temp.quiet VALUES(?)", old.id);
      }
      this.invalidateDependents(); // on the old edges, before they are dropped

      for (const f of removed) {
        for (const d of st.all("SELECT id,name FROM defs WHERE file=?", f.id)) this.dropDef(d.id, d.name);
        this.dropSites(f.id);
        st.run("DELETE FROM anchors WHERE file=?", f.id);
        st.run("DELETE FROM files WHERE id=?", f.id);
      }
      for (const t of touched) this.writeFacts(t.stat, t.hash, t.facts);

      st.run("UPDATE sites SET status=0 WHERE status<>0 AND name IN (SELECT name FROM temp.names)");
      // What `a.b()` may be guessed to mean depends on whether `a` is declared anywhere.
      if (st.get("SELECT 1 FROM temp.names LIMIT 1")) st.run("UPDATE sites SET status=0 WHERE status<>0 AND recv NOT IN ('self','cls','this','super') AND recv IN (SELECT name FROM temp.names)");
      // An import that may now resolve differently changes the types of everything downstream of it.
      st.run("DELETE FROM temp.seed");
      // Files re-read with an unchanged surface are exempt unless a name they import came or went.
      st.run(`INSERT OR IGNORE INTO temp.seed SELECT DISTINCT file FROM sites WHERE status=0 AND role='import'
              AND (file NOT IN (SELECT file FROM temp.quiet) OR name IN (SELECT name FROM temp.names))`);
      this.invalidateDependents();
      if (configChanged) { st.run("UPDATE sites SET status=0"); st.setMeta("config", config); }
      st.run("DELETE FROM edges WHERE site IN (SELECT id FROM sites WHERE status=0)");
    });

    this.failed.clear();
    // A running pyright keeps outdated names for chains of `from x import *`, even when told the files changed.
    // A new process does not. (Found by test/incremental.test.ts, seed 11.)
    if (this.servers.has("python") && st.get("SELECT 1 FROM temp.reach r JOIN files f ON f.id=r.file WHERE f.star=1 LIMIT 1")) {
      const s = this.servers.get("python")!;
      this.servers.delete("python");
      await s.stop();
    }
    const changes = [
      ...touched.map((t) => ({ path: join(this.root, t.stat.path), type: (known.has(t.stat.path) ? 2 : 1) as 1 | 2 })),
      ...removed.map((f) => ({ path: join(this.root, f.path), type: 3 as const })),
    ];
    if (changes.length) for (const s of this.servers.values()) s.filesChanged(changes);
    for (const t of touched) this.own.add(t.stat.path);
    for (const f of removed) this.own.add(f.path);
    return { changed: touched.length, removed: removed.length };
  }

  /** Marks sites pending in every file that reaches a seed file through resolved references. */
  private invalidateDependents() {
    this.store.run(`
      INSERT OR IGNORE INTO temp.reach
      WITH RECURSIVE dep(file) AS (
        SELECT file FROM temp.seed
        UNION
        SELECT s.file FROM dep JOIN defs d ON d.file=dep.file JOIN edges e ON e.dst=d.id JOIN sites s ON s.id=e.site
      )
      SELECT file FROM dep`);
    this.store.run("UPDATE sites SET status=0 WHERE file IN (SELECT file FROM temp.reach) AND status<>0");
  }

  private dropSites(file: number) {
    this.store.run("DELETE FROM edges WHERE site IN (SELECT id FROM sites WHERE file=?)", file);
    this.store.run("DELETE FROM sites WHERE file=?", file);
  }

  private dropDef(id: number, name: string) {
    const st = this.store;
    st.run("UPDATE sites SET status=0 WHERE id IN (SELECT site FROM edges WHERE dst=?)", id);
    st.run("DELETE FROM edges WHERE dst=?", id);
    st.run("DELETE FROM search WHERE rowid=?", id);
    st.run("INSERT OR IGNORE INTO temp.names SELECT fixture FROM defs WHERE id=? AND fixture<>''", id);
    st.run("DELETE FROM defs WHERE id=?", id);
    st.run("INSERT OR IGNORE INTO temp.names VALUES(?)", name);
  }

  private writeFacts(stat: Stat, hash: string, facts: Facts) {
    const st = this.store, family = langOf(stat.path)!.family;
    st.run(`INSERT INTO files(path,family,hash,stamp,surface,test,star,partial) VALUES(?,?,?,?,?,?,?,?)
            ON CONFLICT(path) DO UPDATE SET hash=excluded.hash, stamp=excluded.stamp, surface=excluded.surface, star=excluded.star, partial=excluded.partial`,
      stat.path, family, hash, stat.stamp, facts.surface, Number(testDir(stat.path) !== ""), Number(facts.star), Number(facts.partial));
    const file = st.get("SELECT id FROM files WHERE path=?", stat.path)!.id;
    this.dropSites(file);
    st.run("DELETE FROM anchors WHERE file=?", file);

    // Definitions keep their id while their key survives, so edges from untouched files stay valid
    // when code merely moves.
    const before = new Map(st.all("SELECT id,key,name,fixture FROM defs WHERE file=?", file).map((d) => [d.key, d]));
    const ids: number[] = [], body = facts.defs.map(() => new Set<string>());
    for (const s of facts.sites) body[s.src]!.add(s.name);
    for (const d of facts.defs) {
      const old = before.get(d.key), parent = d.parent < 0 ? null : ids[d.parent]!;
      let id: number;
      if (old) {
        id = old.id;
        before.delete(d.key);
        st.run("UPDATE defs SET kind=?,start=?,line=?,end=?,sig=?,doc=?,parent=?,fixture=? WHERE id=?", d.kind, d.start, d.line, d.end, d.sig, d.doc, parent, d.fixture, id);
        st.run("DELETE FROM search WHERE rowid=?", id);
      } else {
        id = Number(st.run("INSERT INTO defs(file,key,name,qual,kind,start,line,end,sig,doc,parent,fixture) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
          file, d.key, d.name, d.qual, d.kind, d.start, d.line, d.end, d.sig, d.doc, parent, d.fixture).lastInsertRowid);
        st.run("INSERT OR IGNORE INTO temp.names VALUES(?)", d.name);
      }
      if (d.fixture !== (old?.fixture ?? "")) for (const n of [d.fixture, old?.fixture]) if (n) st.run("INSERT OR IGNORE INTO temp.names VALUES(?)", n);
      ids.push(id);
      for (const [l, c] of d.anchors) st.run("INSERT OR REPLACE INTO anchors VALUES(?,?,?,?)", file, l, c, id);
    }
    // What a body mentions says what it is about, even when its name and docstring do not.
    facts.defs.forEach((d, i) => st.run("INSERT INTO search(rowid,name,qual,doc,path,body) VALUES(?,?,?,?,?,?)", ids[i]!, words(d.name), words(d.qual), d.doc, words(stat.path), d.kind === "module" ? "" : words([...body[i]!].join(" "))));
    for (const d of before.values()) this.dropDef(d.id, d.name);
    for (const s of facts.sites)
      st.run("INSERT INTO sites(file,line,col,name,role,src,bound,recv) VALUES(?,?,?,?,?,?,?,?)", file, s.line, s.col, s.name, s.role, ids[s.src]!, Number(s.bound), s.recv);
  }

  // ---- Phase 2: resolution. Turns pending sites into exact edges, or an honest reason why not. ----
  private async resolvePending(listed: Stat[], errors: string[]): Promise<number> {
    const st = this.store;
    // A name that nothing in the repository defines, and that no import could have renamed, cannot
    // point into the repository. Settling those here removes most of the work.
    st.tx(() => {
      st.run("UPDATE sites SET status=? WHERE status=0 AND bound=0 AND role<>'fixture' AND name NOT IN (SELECT name FROM defs)", EXTERNAL);
      this.resolveFixtures();
    });
    const files = st.all("SELECT f.id,f.path,f.hash,f.family,count(*) n FROM sites s JOIN files f ON f.id=s.file WHERE s.status=0 GROUP BY f.id ORDER BY f.path");
    const total = files.reduce((a, f) => a + f.n, 0);
    let done = 0;
    for (const family of ["ts", "python"] as const) {
      const queue = files.filter((f) => f.family === family && !this.failed.has(f.path));
      if (!queue.length) continue;
      let server: LspClient;
      try { server = await this.server(family, listed); }
      catch (e) { errors.push(`${family} resolver unavailable: ${(e as Error).message}`); continue; }
      const worker = async (server: LspClient) => {
        for (let f = queue.shift(); f; f = queue.shift()) {
          try { const n = await this.resolveFile(server, f); done += n; }
          catch (e) {
            this.failed.add(f.path);
            errors.push(`${f.path}: ${(e as Error).message}`);
            if (server.dead) { if (this.servers.get(family) === server) this.servers.delete(family); return; }
          }
          this.onProgress?.(`resolved ${done}/${total} references`);
        }
      };
      const drain = (s: LspClient) => Promise.all([worker(s), worker(s), worker(s), worker(s)]);
      // pyright is single threaded. A large first index borrows extra processes and gives them back.
      const helpers = family === "python" ? Math.min(MAX_HELPERS, Math.floor(queue.length / 250), Math.floor(availableParallelism() / 3), Math.floor(freemem() / 2 ** 31)) : 0;
      await Promise.all([drain(server), ...Array.from({ length: Math.max(0, helpers) }, async () => {
        const s = new LspClient(serverFor(family, this.root, listed), this.root);
        try { await s.start(); await drain(s); } catch { /* the main server still drains the queue */ } finally { await s.stop(); }
      })]);
    }
    return done;
  }

  private links = "[]";
  private async server(family: Family, listed: Stat[]): Promise<LspClient> {
    // Which subpaths are imported can change with any edit. A checker that was told otherwise starts over.
    const links = family === "ts" ? packageLinks(this.root, listed, workspacePackages(this.root, listed)) : [], plan = JSON.stringify(links);
    let s = this.servers.get(family);
    if (s && !s.dead && (family !== "ts" || plan === this.links)) return s;
    if (s) { this.servers.delete(family); await s.stop(); }
    s = new LspClient(serverFor(family, this.root, listed), this.root);
    await s.start();
    for (const l of links) s.standIn(l.path, l.language, l.text, l.to);
    if (family === "ts") this.links = plan;
    this.servers.set(family, s);
    return s;
  }

  private async resolveFile(server: LspClient, f: { id: number; path: string; hash: string; family: string }): Promise<number> {
    const st = this.store, abs = join(this.root, f.path);
    const text = readFileSync(abs, "utf8");
    if (hashText(text) !== f.hash) return 0; // edited since phase 1; the next sync picks it up
    const sites = st.all("SELECT id,file,line,col,name,role,bound,recv FROM sites WHERE file=? AND status=0 ORDER BY role<>'import', id", f.id);
    server.open(abs, langOf(f.path)!.id, text);
    const lineText = text.split("\n");
    // Line of a binding -> line of the require()/import() it is taken from. A pattern may span lines.
    const dynLine = new Map<number, number>();
    lineText.forEach((t, i) => {
      if (!/\b(?:require|import)\s*\(/.test(t)) return;
      dynLine.set(i, i);
      const head = /^.*\}\s*=\s*(?:await\s+)?(?:require|import)\s*\(/.exec(t)?.[0];
      if (!head) return;
      for (let r = i, depth = 0; r >= 0 && r > i - 100; r--) {
        const seg = r === i ? head : lineText[r]!;
        for (const ch of seg) depth += ch === "}" ? 1 : ch === "{" ? -1 : 0;
        if (!dynLine.has(r)) dynLine.set(r, i);
        if (depth <= 0) break;
      }
    });
    let answers: PromiseSettledResult<Loc[]>[];
    try {
      answers = await Promise.allSettled(sites.map((s) => server.definition(abs, { line: s.line, character: s.col })));
      // A call the checker cannot place may be guessed by name, but not when the object it is called on
      // is itself declared nowhere in the repository (`vi.fn()`, `np.array()`): then it is not ours.
      const asked = new Map<string, Promise<{ kind: string; placed: boolean; made?: string }>>();
      await Promise.all(sites.map(async (s, i) => {
        const a = answers[i]!;
        if (a.status !== "fulfilled" || a.value.length || s.role !== "call" || SELF.has(s.recv) || !st.get("SELECT 1 FROM defs WHERE name=?", s.name)) return;
        const at = st.get("SELECT line,col FROM sites WHERE file=? AND name=? AND recv='' AND (line<? OR (line=? AND col<?)) ORDER BY line DESC, col DESC LIMIT 1", f.id, s.recv, s.line, s.line, s.col);
        if (!at) return;
        const k = `${at.line}:${at.col}`;
        let p = asked.get(k);
        if (!p) asked.set(k, p = server.definition(abs, { line: at.line, character: at.col }).then((locs) => ({ kind: this.receiverKind(f.id, locs, s.recv), made: locs.length === 1 ? /^\s*(?::[^=]+)?=\s*new\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*\(/u.exec((lineText[locs[0]!.line] ?? "").slice(locs[0]!.col + s.recv.length))?.[1] : undefined, placed: locs.length > 0 && locs.every((l) => this.fileId(l.path) === f.id && !st.get("SELECT 1 FROM sites WHERE file=?1 AND line=?2 AND col=?3 AND role='import' UNION ALL SELECT 1 FROM anchors WHERE file=?1 AND line=?2 AND col=?3", f.id, l.line, l.col)) }), () => ({ kind: "value", placed: false, made: undefined })));
        const span = lineText.slice(at.line, s.line + 1);
        span[span.length - 1] = span[span.length - 1]!.slice(0, s.col);
        span[0] = span[0]!.slice(at.col + s.recv.length);
        const between = span.join("\n");
        const { kind, placed } = await p;
        s.placed = placed;
        // `const router = new KoaRouter()` with KoaRouter imported from outside: an instance of an outside class.
        if (placed && !between.includes("(")) s.made = (await p).made;
        s.on = kind === "module" && !/^\s*\??\.\s*$/.test(between) ? "value" : kind === "foreign" && between.includes("(") ? "value" : kind;
      }));
      // An import the checker points back at itself was not followed. Whether the module it names was found says why.
      const quoted = st.all("SELECT line,col,name FROM sites WHERE file=? AND role='import' ORDER BY line,col", f.id).filter((q) => /["'`]/.test(lineText[q.line]?.[q.col - 1] ?? ""));
      const specs = new Map<string, Promise<string | undefined>>();
      await Promise.all(sites.map(async (s, i) => {
        const a = answers[i]!;
        if (s.role !== "import" || a.status !== "fulfilled" || !a.value.some((l) => l.line === s.line && l.col === s.col && this.fileId(l.path) === f.id)) return;
        const q = quoted.find((q) => q.line > s.line || (q.line === s.line && q.col > s.col));
        if (!q) return;
        const k = `${q.line}:${q.col}`;
        let p = specs.get(k);
        if (!p) specs.set(k, p = server.definition(abs, { line: q.line, character: q.col }).then((all) => { const locs = all.filter((l) => existsSync(l.path)), text = /^[^"'`]*/.exec(lineText[q.line]!.slice(q.col))![0]; return locs.length ? (locs.some((l) => this.fileId(l.path) !== undefined) ? "inside" : "outside")
          : isBuiltin(text) ? "outside"
          : this.installed(abs, text) ? "outside" // a package without type declarations
          : this.workspacePackage(text) ? "workspace"
          : f.family === "ts" && /^\.\.?(\/|$)/.test(text) && !/\.(?![cm]?[jt]sx?$)\w+$/.test(text) ? "ours"
          : st.get("SELECT 1 FROM defs WHERE kind='module' AND name=?", q.name) ? "ours" : "none"; }, () => undefined));
        s.spec = await p;
      }));
      for (const [i, s] of sites.entries()) {
        const a = answers[i]!, m = /\b(?:require|import)\s*\(\s*['"`]([^'"`]+)['"`]/.exec(lineText[dynLine.get(s.line) ?? s.line] ?? "");
        if ((s.role === "ref" || s.role === "wrap") && !s.recv && a.status === "fulfilled" && !a.value.length && m && (isBuiltin(m[1]!) || this.installed(abs, m[1]!))) s.spec = "outside";
      }
    } finally { server.close(abs); }
    if (server.dead) throw server.dead;
    const dyn = new Set(dynLine.keys());
    const quotedAt = new Set(st.all("SELECT line,col FROM sites WHERE file=? AND role='import'", f.id).filter((q) => /["'`]/.test(lineText[q.line]?.[q.col - 1] ?? "")).map((q) => `${q.line}:${q.col}`));
    // CommonJS: the checker stops at `module.exports = { name }`. Ask again from there.
    if (f.family === "ts") await Promise.all(answers.map(async (a, i) => {
      for (let hop = 0; hop < 3 && a.status === "fulfilled" && a.value.length === 1; hop++) {
        const l = a.value[0]!, rel = relative(this.root, l.path).split(sep).join("/");
        if (l.path === abs && l.line === sites[i]!.line && l.col === sites[i]!.col) return;
        const file = st.get("SELECT id FROM files WHERE path=?", rel)?.id;
        if (file === undefined || st.get("SELECT 1 FROM anchors WHERE file=? AND line=? AND col=?", file, l.line, l.col)
          || !st.get("SELECT 1 FROM sites WHERE file=? AND line=? AND col=? AND role='ref'", file, l.line, l.col)) return;
        const next = await server.definition(l.path, { line: l.line, character: l.col }).catch(() => []);
        if (!next.length || next.some((n) => n.path === l.path && n.line === l.line && n.col === l.col)) return;
        a.value = next;
      }
    }));

    st.tx(() => {
      // Another process committed an edit since our servers were brought up to date: these answers may be old.
      if (st.meta("gen") !== this.gen) { this.raced = true; return; }
      sites.forEach((s, i) => {
        const a = answers[i]!;
        if (a.status === "rejected") return; // stays pending, and is reported as such
        this.dyn = dyn;
        this.quotedAt = quotedAt;
        const { status, targets } = this.classify(s, a.value, f.family);
        if (!st.run("UPDATE sites SET status=? WHERE id=?", status, s.id).changes) return;
        st.run("DELETE FROM edges WHERE site=?", s.id);
        for (const t of targets) st.run("INSERT OR IGNORE INTO edges VALUES(?,?)", t, s.id);
      });
    });
    const bad = answers.find((a) => a.status === "rejected");
    if (bad) throw (bad as PromiseRejectedResult).reason;
    return this.raced ? 0 : sites.length;
  }

  private pkgNames?: { gen: string | undefined; names: Set<string> };
  /** Is this import a package whose package.json sits among the indexed directories? */
  private workspacePackage(spec: string): boolean {
    const pkg = /^(@[^/]+\/[^/]+|[^@./][^/]*)/.exec(spec)?.[1];
    if (!pkg) return false;
    if (this.pkgNames?.gen !== this.gen) {
      const dirs = new Set<string>(), names = new Set<string>();
      for (const f of this.store.all("SELECT path FROM files")) for (let d = dirname(f.path); !dirs.has(d); d = dirname(d)) { dirs.add(d); if (d === ".") break; }
      for (const d of dirs) { try { const n = JSON.parse(readFileSync(join(this.root, d, "package.json"), "utf8")).name; if (typeof n === "string") names.add(n); } catch { /* none here */ } }
      this.pkgNames = { gen: this.gen, names };
    }
    return this.pkgNames!.names.has(pkg);
  }

  /** Is this import a package that sits in a node_modules directory above the importing file? */
  private installed(from: string, spec: string): boolean {
    const pkg = /^(@[^/]+\/[^/]+|[^@./][^/]*)/.exec(spec)?.[1];
    if (!pkg) return false;
    for (let d = dirname(from); ; d = dirname(d)) {
      const at = join(d, "node_modules", pkg);
      if (existsSync(join(at, "package.json"))) {
        const real = realpathSync_(at);
        return !(real.startsWith(this.root + sep) && !real.split(sep).includes("node_modules")); // a workspace package linked in is ours
      }
      if (dirname(d) === d) return false;
    }
  }

  private fileId(abs: string): number | undefined {
    const rel = relative(this.root, abs);
    return rel.startsWith("..") || abs === rel ? undefined : this.store.get("SELECT id FROM files WHERE path=?", rel.split(sep).join("/"))?.id;
  }

  /** What a call's object is: declared nowhere in the repository, a module, or some value of unknown type. */
  private receiverKind(from: number, locs: Loc[], recv = ""): "foreign" | "module" | "value" {
    const st = this.store;
    if (!locs.length) {
      if (st.get("SELECT 1 FROM sites WHERE file=? AND name=? AND role='import'", from, recv)) {
        const kinds = st.all("SELECT DISTINCT kind FROM defs WHERE name=?", recv).map((d) => d.kind);
        if (kinds.length) return kinds.includes("module") ? "module" : "value";
      } else if (st.get("SELECT 1 FROM defs d LEFT JOIN defs p ON p.id=d.parent WHERE d.name=? AND d.kind NOT IN ('module','method','field') AND coalesce(p.kind,'module')='module'", recv)) return "value";
    }
    let inside = false;
    for (const l of locs) {
      const file = this.fileId(l.path);
      if (file === undefined) continue;
      inside = true;
      const d = st.get("SELECT d.kind,d.sig FROM anchors a JOIN defs d ON d.id=a.def WHERE a.file=? AND a.line=? AND a.col=?", file, l.line, l.col);
      if (d) {
        const spec = d.kind === "variable" ? /\b(?:require|import)\s*\(/.exec(d.sig) : null;
        const whole = spec && /^[^=]*=\s*(?:\(\s*)*(?:await\s+)?(?:\(\s*)*(?:require|import)\s*\(\s*['"`]([^'"`]*)['"`]\s*\)/.exec(d.sig)?.[1];
        if (whole && !whole.startsWith(".") && !this.workspacePackage(whole) && !st.get("SELECT 1 FROM defs WHERE kind='module' AND name=?", moduleName(whole))) return "foreign";
        if (d.kind === "module" || spec) return "module";
        continue;
      }
      if (file === from ? st.get("SELECT 1 FROM sites WHERE file=? AND line=? AND col=? AND role='import'", file, l.line, l.col)
        // Top-level code of another file that is no definition: what that file exports (`module.exports = {…}`).
        : st.get("SELECT kind FROM defs WHERE file=? AND start<=? AND end>=? ORDER BY end-start, id DESC LIMIT 1", file, l.line, l.line)?.kind === "module") return "module";
    }
    return inside ? "value" : "foreign";
  }

  private dyn = new Set<number>();
  private quotedAt = new Set<string>(); // where a module specifier's own site is, as opposed to a name it binds
  private classify(site: any, locs: Loc[], family: string): { status: number; targets: number[] } {
    const st = this.store;
    if (!locs.length) {
      // The checker has no answer, usually because a dependency is not installed. If the name, or the
      // object it hangs off, was imported from outside the repository, then so is this.
      const imported = site.recv || (site.bound ? site.name : "");
      if (imported) {
        const named = st.all("SELECT line,col,status FROM sites WHERE file=? AND name=? AND role='import'", site.file, imported);
        const binds = named.filter((x) => !this.quotedAt.has(`${x.line}:${x.col}`));
        if ((binds.length ? binds : site.placed ? [] : named).some((x) => x.status === EXTERNAL)) return { status: EXTERNAL, targets: [] };
      }
      if (site.made && st.get("SELECT 1 FROM sites WHERE file=? AND name=? AND role='import' AND status=?", site.file, site.made, EXTERNAL)) return { status: EXTERNAL, targets: [] };
      if (site.spec === "outside") return { status: EXTERNAL, targets: [] };
      if (site.role !== "import" && !site.recv && site.bound && st.get("SELECT 1 FROM sites WHERE file=? AND name=? AND role='import' AND recv NOT IN ('','*') AND status=?", site.file, site.name, UNKNOWN)) return { status: UNKNOWN, targets: [] };
      if (!st.get("SELECT 1 FROM defs WHERE name=?", site.role === "import" && site.recv && site.recv !== "*" ? site.recv : site.name)) return { status: site.bound ? EXTERNAL : UNKNOWN, targets: [] };
      if (site.role !== "call") return { status: UNKNOWN, targets: [] };
      if (site.recv && !site.placed && st.get("SELECT 1 FROM sites WHERE file=? AND name=? AND role='import' AND status=?", site.file, site.recv, UNKNOWN)) return { status: UNKNOWN, targets: [] };
      if (site.on === "foreign") return { status: EXTERNAL, targets: [] };
      // `x.name()` can only be a member, unless x is a module. `name()` can only be something a module holds.
      const c = st.all(`SELECT d.id FROM defs d JOIN files f ON f.id=d.file LEFT JOIN defs p ON p.id=d.parent
                        WHERE d.name=?1 AND f.family=?2 AND d.kind IN ('method','function','class','field')
                          AND CASE WHEN ?4 THEN coalesce(p.kind,'module') IN ('class','interface','type','enum') OR (d.kind IN ('method','field') AND (coalesce(p.kind,'module') NOT IN ('variable','function','method') OR p.name=?3))
                                   ELSE coalesce(p.kind,'module')='module' AND d.kind IN ('function','class') END
                        LIMIT ?5`, site.name, family, site.recv, Number(site.recv !== "" && site.on !== "module"), MAX_GUESSES + 1);
      const all = st.get("SELECT count(*) n FROM (SELECT 1 FROM defs d JOIN files f ON f.id=d.file WHERE d.name=? AND f.family=? AND d.kind IN ('method','function','class','field') LIMIT ?)", site.name, family, MAX_GUESSES + 1)!.n;
      const ok = c.length > 0 && all <= MAX_GUESSES;
      return ok ? { status: GUESS, targets: c.map((x) => x.id) } : { status: UNKNOWN, targets: [] };
    }
    const targets = new Set<number>();
    let inside = false, self = false, via: { id: number; status: number } | undefined;
    for (const l of locs) {
      const file = this.fileId(l.path);
      if (file === undefined) continue;
      inside = true;
      const hit = st.get("SELECT def FROM anchors WHERE file=? AND line=? AND col=?", file, l.line, l.col)?.def;
      if (hit !== undefined) { targets.add(hit); continue; }
      if (file === site.file) {
        if (l.line === site.line && l.col === site.col) self = true;
        else if (site.role !== "import") via ??= st.get("SELECT id,status FROM sites WHERE file=? AND line=? AND col=? AND (role='import' OR (role='ref' AND status=4 AND ?))", file, l.line, l.col, Number(this.dyn.has(l.line)));
      }
      // Not a definition we track. A member of a type still counts as a use of that type; a local
      // variable or parameter does not count as a use of anything.
      const box = st.get("SELECT id,kind,name,line,start,end FROM defs WHERE file=? AND start<=? AND end>=? ORDER BY end-start, id DESC LIMIT 1", file, l.line, l.line);
      // A bare name inside the type itself is one of its own locals or type parameters, not a use of it.
      if (box && ["class", "interface", "type", "enum"].includes(box.kind)) { if (site.recv || site.file !== file || site.line < box.start || site.line > box.end) targets.add(box.id); }
      // `name = () => {}`: the checker may report a spot in the function. It still means the member.
      else if (box && box.name === site.name && box.line === l.line && ["method", "function"].includes(box.kind) && (site.recv || site.file !== file || site.line < box.start || site.line > box.end)) targets.add(box.id);
    }
    if (targets.size) return { status: EXACT, targets: [...targets] };
    // The checker points a use at the import that brought the name in when it cannot follow the import
    // (a workspace package that is not linked). The use then knows exactly as much as the import does.
    if (via) return { status: via.status === PENDING ? UNKNOWN : via.status, targets: via.status === EXACT || via.status === GUESS ? st.all("SELECT dst FROM edges WHERE site=?", via.id).map((e) => e.dst) : [] };
    if (site.role !== "import") return { status: inside ? LOCAL : EXTERNAL, targets: [] };
    // An import that points at itself was not followed. Outside the repository, unless the repository
    // defines that name: then nobody can say, and it must show up as unresolved.
    // Not so when the module it names was found and lies outside. An alias is judged by the name it stands for,
    // `* as ns` by whether the module's name is one of ours.
    const ours = self && site.spec !== "outside" && (site.spec === "workspace" || (site.recv === "*" ? site.spec === "ours"
      : st.get("SELECT 1 FROM defs d JOIN files f ON f.id=d.file LEFT JOIN defs p ON p.id=d.parent WHERE d.name=? AND d.kind<>'module' AND coalesce(p.kind,'module')='module' AND f.family=?", site.recv && site.recv !== "default" ? site.recv : site.name, family)));
    return { status: ours ? UNKNOWN : EXTERNAL, targets: [] };
  }

  /** pytest rule: same file first, then conftest.py in each directory upwards. */
  private resolveFixtures() {
    const st = this.store;
    for (const s of st.all("SELECT s.id,s.name,s.src,f.path FROM sites s JOIN files f ON f.id=s.file WHERE s.status=0 AND s.role='fixture'")) {
      let hit = st.get("SELECT d.id FROM defs d JOIN files f ON f.id=d.file WHERE d.fixture=? AND f.path=? AND d.id<>?", s.name, s.path, s.src);
      for (let d = dirname(s.path); !hit; d = dirname(d)) {
        hit = st.get("SELECT d.id FROM defs d JOIN files f ON f.id=d.file WHERE d.fixture=? AND f.path=? AND d.id<>?", s.name, d === "." ? "conftest.py" : `${d}/conftest.py`, s.src);
        if (d === ".") break;
      }
      st.run("UPDATE sites SET status=? WHERE id=?", hit ? EXACT : LOCAL, s.id);
      if (hit) st.run("INSERT OR IGNORE INTO edges VALUES(?,?)", hit.id, s.id);
    }
  }

  private async stopServers() {
    const all = [...this.servers.values()];
    this.servers.clear();
    await Promise.all(all.map((s) => s.stop()));
  }
  async close() {
    clearTimeout(this.idle);
    await this.running?.catch(() => {});
    await this.stopServers();
    this.store.close();
  }
}
