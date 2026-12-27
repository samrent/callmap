import { DatabaseSync, type StatementSync } from "node:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";

// Status of a reference site. "Unknown" is a first-class answer: it is what lets an agent know
// when a caller list is complete and when it still has to look.
export const PENDING = 0, EXACT = 1, GUESS = 2, EXTERNAL = 3, UNKNOWN = 4, LOCAL = 5;

const SCHEMA_VERSION = 6;
const SCHEMA = `
CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
CREATE TABLE files(id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT UNIQUE NOT NULL, family TEXT NOT NULL,
  hash TEXT NOT NULL, stamp TEXT NOT NULL, surface TEXT NOT NULL, test INTEGER NOT NULL, star INTEGER NOT NULL, partial INTEGER NOT NULL DEFAULT 0);
CREATE TABLE defs(id INTEGER PRIMARY KEY AUTOINCREMENT, file INTEGER NOT NULL, key TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL, qual TEXT NOT NULL, kind TEXT NOT NULL, start INTEGER, line INTEGER, end INTEGER,
  sig TEXT, doc TEXT, parent INTEGER, fixture TEXT NOT NULL);
CREATE INDEX defs_name ON defs(name);
CREATE INDEX defs_lname ON defs(lower(name));
CREATE INDEX defs_file ON defs(file);
CREATE INDEX defs_parent ON defs(parent);
CREATE TABLE anchors(file INTEGER, line INTEGER, col INTEGER, def INTEGER, PRIMARY KEY(file, line, col)) WITHOUT ROWID;
CREATE TABLE sites(id INTEGER PRIMARY KEY AUTOINCREMENT, file INTEGER NOT NULL, line INTEGER, col INTEGER,
  name TEXT NOT NULL, role TEXT NOT NULL, src INTEGER NOT NULL, bound INTEGER NOT NULL, recv TEXT NOT NULL, status INTEGER NOT NULL DEFAULT 0);
CREATE INDEX sites_file ON sites(file);
CREATE INDEX sites_name ON sites(name);
CREATE INDEX sites_src ON sites(src);
CREATE INDEX sites_alias ON sites(recv) WHERE role = 'import' AND recv <> '';
CREATE INDEX sites_pending ON sites(file) WHERE status = 0;
CREATE TABLE edges(dst INTEGER NOT NULL, site INTEGER NOT NULL, PRIMARY KEY(dst, site)) WITHOUT ROWID;
CREATE INDEX edges_site ON edges(site);
CREATE VIRTUAL TABLE search USING fts5(name, qual, doc, path, body, tokenize='porter unicode61');
`;

export class Store {
  readonly db: DatabaseSync;
  private cache = new Map<string, StatementSync>();

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = Store.open(path);
    this.tx(() => {
      const v = (this.db.prepare("PRAGMA user_version").get() as any).user_version;
      if (v === SCHEMA_VERSION) return;
      // The graph is a derived cache. A schema change rebuilds it instead of migrating it.
      for (const t of this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'search_%'").all() as any[])
        this.db.exec(`DROP TABLE "${t.name}"`);
      this.db.exec(SCHEMA + `PRAGMA user_version=${SCHEMA_VERSION}`);
    });
  }

  private static open(path: string): DatabaseSync {
    const setup = () => {
      const db = new DatabaseSync(path);
      db.exec("PRAGMA busy_timeout=15000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
      db.prepare("SELECT count(*) FROM sqlite_master").get();
      return db;
    };
    // Switching a new file to WAL ignores busy_timeout, so sessions starting together must take turns by hand.
    for (let i = 0; ; i++) try { return setup(); }
    catch (e) {
      if (/locked|busy/.test((e as Error).message) && i < 100) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 + Math.random() * 60); continue; }
      if (!/not a database|malformed/.test((e as Error).message)) throw e;
      for (const x of ["", "-wal", "-shm"]) rmSync(path + x, { force: true }); // our own cache, and it is unreadable
      return setup();
    }
  }

  private q(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) this.cache.set(sql, (s = this.db.prepare(sql)));
    return s;
  }
  all<T = any>(sql: string, ...a: any[]): T[] { return this.q(sql).all(...a) as T[]; }
  get<T = any>(sql: string, ...a: any[]): T | undefined { return this.q(sql).get(...a) as T | undefined; }
  run(sql: string, ...a: any[]) { return this.q(sql).run(...a); }

  /** Must stay synchronous: an await inside would let other work join the transaction. */
  tx<T>(f: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const r = f(); this.db.exec("COMMIT"); return r; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  meta(k: string): string | undefined { return this.get("SELECT v FROM meta WHERE k=?", k)?.v; }
  setMeta(k: string, v: string) { this.run("INSERT INTO meta VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, v); }
  close() { this.db.close(); }
}
