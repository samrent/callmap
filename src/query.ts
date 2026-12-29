// Turns graph rows into text an agent can act on. Every token here is paid for again on each later
// turn of the conversation, so output is budgeted, paths are not repeated, and anything left out is counted.
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { GUESS, PENDING, UNKNOWN, type Store } from "./store.ts";

interface DefRow { id: number; file: number; name: string; qual: string; kind: string; start: number; line: number; end: number; sig: string; doc: string; parent: number | null; path: string; test: number; family: string }
interface Use { site: number; line: number; role: string; status: number; src: number; via: string }

interface Unresolved { path: string; test: number; line: number; col: number; src: number }
interface Ranked extends Unresolved { recv: string; near: boolean }
/** Words that say nothing about what a class is. */
const GENERIC = new Set(["base", "abstract", "mixin", "default", "generic", "interface", "impl", "object"]);
const SELF = new Set(["self", "cls", "super", "this"]);
const words = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) => w.length > 3 && /[^s]s$/.test(w) ? w.slice(0, -1) : w);
const unopened = (s: string) => (s.match(/[)\]]/g)?.length ?? 0) > (s.match(/[(\[]/g)?.length ?? 0);
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
interface Step { d: DefRow; how: string; line: number }

const DEF = "SELECT d.id,d.file,d.name,d.qual,d.kind,d.start,d.line,d.end,d.sig,d.doc,d.parent,f.path,f.test,f.family FROM defs d JOIN files f ON f.id=d.file";
const CTORS = new Set(["__init__", "__new__", "__post_init__", "constructor"]);
const TYPES = new Set(["class", "interface", "type", "enum"]);
const STOP = new Set("a an and are as at be by can code do does find for from get given how i if in into is it its me of on or show that the their then there this to used uses using was what when where which who why will with work works".split(" "));
export const tokens = (s: string) => Math.ceil(s.length / 3.6);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export class Query {
  private st: Store; private root: string;
  constructor(store: Store, root: string) { this.st = store; this.root = root; }

  // ---- Lookup --------------------------------------------------------------------------------
  private def(id: number): DefRow { return this.st.get<DefRow>(`${DEF} WHERE d.id=?`, id)!; }

  /** Accepts `name`, `Class.method`, `path/to/file.py:Class.method`, `path/to/file.py:120` or a file path. */
  find(symbol: string): DefRow[] {
    const m = /^(.*?\.[a-z]+)(?:[:#](.+))?$/.exec(symbol.trim().replace(/\(\)$/, ""));
    if (m) {
      const files = this.st.all("SELECT id FROM files WHERE path=? OR path LIKE ? ESCAPE '\\' LIMIT 5", m[1], "%/" + like(m[1]!));
      if (files.length) return files.flatMap((f) => {
        if (!m[2]) return this.st.all<DefRow>(`${DEF} WHERE d.file=? AND d.kind='module'`, f.id);
        if (/^\d+$/.test(m[2])) return this.st.all<DefRow>(`${DEF} WHERE d.file=? AND d.start<=? AND d.end>=? ORDER BY d.end-d.start, d.id DESC LIMIT 1`, f.id, +m[2] - 1, +m[2] - 1);
        return this.byName(m[2]).filter((d) => d.file === f.id);
      });
    }
    return this.byName(symbol.trim().replace(/\(\)$/, ""));
  }

  private byName(s: string): DefRow[] {
    const parts = s.split(/\.|::|#/), last = parts[parts.length - 1]!;
    let rows = this.st.all<DefRow>(`${DEF} WHERE d.name=? AND d.kind<>'module'`, last);
    if (!rows.length) rows = this.st.all<DefRow>(`${DEF} WHERE lower(d.name)=lower(?) AND d.kind<>'module'`, last);
    if (parts.length > 1) {
      const suffix = parts.join(".");
      rows = rows.filter((d) => d.qual === suffix || d.qual.endsWith("." + suffix));
      // `UpdateView.post` exists although UpdateView does not define it.
      if (!rows.length) for (const c of this.byName(parts.slice(0, -1).join(".")).filter((d) => d.kind === "class" || d.kind === "interface").slice(0, 3)) { const m = this.inherited(c.id, last); if (m) return [m]; }
    }
    return this.rank(rows);
  }

  private rank(rows: DefRow[]): DefRow[] {
    const w = new Map(rows.map((d) => [d.id, this.weight(d)]));
    return rows.sort((a, b) => w.get(b.id)! - w.get(a.id)! || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
  }
  private weight(d: DefRow): number {
    const n = this.st.get("SELECT count(*) n FROM (SELECT 1 FROM edges WHERE dst=? LIMIT 2000)", d.id)!.n;
    return (1 + Math.log2(1 + n) * 0.2) * (d.test ? 0.25 : 1) * (d.kind === "module" ? 0.5 : d.kind === "field" || d.kind === "variable" ? 0.7 : TYPES.has(d.kind) ? 0.85 : 1);
  }

  private search(text: string, limit: number): DefRow[] {
    const terms = [...new Set(text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && !STOP.has(w)))];
    if (!terms.length) return [];
    const wantTests = /\b(tests?|spec|fixture)\b/i.test(text);
    const hits = this.st.all<DefRow & { s: number }>(`SELECT d.id,d.file,d.name,d.qual,d.kind,d.start,d.line,d.end,d.sig,d.doc,d.parent,f.path,f.test,f.family,-bm25(search,10,4,4,2,3) s
      FROM search JOIN defs d ON d.id=search.rowid JOIN files f ON f.id=d.file WHERE search MATCH ? ORDER BY bm25(search,10,4,4,2,3) LIMIT 200`, terms.map((t) => (t.length > 6 ? `"${t}" OR "${t.slice(0, Math.max(5, t.length - 3))}"*` : `"${t}"`)).join(" OR "));
    return hits.map((h) => ({ h, s: h.s * this.weight(h) * (wantTests && h.test ? 4 : 1) })).sort((a, b) => b.s - a.s || a.h.id - b.h.id).slice(0, limit).map((x) => x.h);
  }

  // ---- Graph ---------------------------------------------------------------------------------
  private kin = new Map<string, Set<number>>();
  private related(cls: number, up: boolean): Set<number> {
    const hit = this.kin.get(`${cls}${up}`);
    if (hit) return hit;
    const out = new Set<number>(), todo = [cls];
    this.kin.set(`${cls}${up}`, out);
    while (todo.length) {
      const id = todo.pop()!;
      const next = up
        ? this.st.all("SELECT e.dst id FROM sites s JOIN edges e ON e.site=s.id JOIN defs d ON d.id=e.dst WHERE s.src=? AND s.role='extends' AND d.kind IN ('class','interface')", id)
        : this.st.all("SELECT s.src id FROM edges e JOIN sites s ON s.id=e.site WHERE e.dst=? AND s.role='extends'", id);
      for (const n of next) if (n.id !== cls && !out.has(n.id)) { out.add(n.id); todo.push(n.id); }
    }
    return out;
  }
  private member(cls: number, name: string) { return this.st.get("SELECT id FROM defs WHERE parent=? AND name=? ORDER BY id DESC LIMIT 1", cls, name)?.id as number | undefined; }
  /** The member an instance of the class has under this name: its own, else that of the nearest base. */
  private inherited(cls: number, name: string): DefRow | undefined {
    const queue = [cls], seen = new Set(queue);
    for (let c = queue.shift(); c !== undefined; c = queue.shift()) {
      const m = this.member(c, name);
      if (m !== undefined) return this.def(m);
      for (const b of this.st.all("SELECT e.dst id FROM sites s JOIN edges e ON e.site=s.id JOIN defs d ON d.id=e.dst WHERE s.src=? AND s.role='extends' AND d.kind IN ('class','interface') ORDER BY s.id", c)) if (!seen.has(b.id)) { seen.add(b.id); queue.push(b.id); }
    }
    return undefined;
  }
  private isMember(d: DefRow) { return d.parent !== null && ["class", "interface"].includes(this.def(d.parent).kind); }

  overrides(d: DefRow, up: boolean): number[] {
    if (!this.isMember(d)) return [];
    // Start from the few classes that define this name, not from the class tree, which can be thousands deep.
    const down = this.related(d.parent!, false), kin = up ? this.related(d.parent!, true) : down, other = up ? down : this.related(d.parent!, true);
    const out: number[] = [];
    for (const c of this.st.all("SELECT max(d.id) id,d.parent FROM defs d JOIN defs p ON p.id=d.parent WHERE d.name=? AND p.kind IN ('class','interface') GROUP BY d.parent", d.name)) {
      if (c.parent === d.parent) continue;
      if (kin.has(c.parent)) out.push(c.id);
      // Mixins: in `class C(Mixin, Base)`, Mixin.m and Base.m are unrelated by inheritance, yet each may
      // stand in for the other wherever a C is used.
      else if (!other.has(c.parent) && down.size && !this.related(c.parent, false).isDisjointFrom(down)) out.push(c.id);
    }
    return out;
  }

  /** Same-name uses, those nearest to the definition first. */
  private listed(d: DefRow, un: Unresolved[], max: number): string {
    const by = new Map<string, number[]>();
    for (const u of this.ranked(d, un).slice(0, max)) (by.get(u.path) ?? by.set(u.path, []).get(u.path)!).push(u.line + 1);
    return [...by].map(([p, l]) => `${p}:${l.join(",")}`).join(" ") + (un.length > max ? ` … ${un.length - max} more` : "");
  }

  /** Every place that uses a definition, including the indirect ways control reaches it. */
  uses(d: DefRow): Use[] {
    if (!this.live) { this.kin.clear(); this.texts.clear(); return this.findUses(d); }
    let u = this.used.get(d.id);
    if (!u) this.used.set(d.id, (u = this.findUses(d)));
    return u;
  }
  private used = new Map<number, Use[]>();
  private findUses(d: DefRow): Use[] {
    const out = new Map<number, Use>();
    const add = (dst: number, via: string, roles?: string) => {
      const found = this.st.all<Use>(`SELECT s.id site,s.line,s.role,s.status,s.src FROM edges e JOIN sites s ON s.id=e.site WHERE e.dst=? AND s.role<>'import' ${roles ?? ""}`, dst).filter((u) => !out.has(u.site));
      for (const u of found) out.set(u.site, { ...u, via });
      return found;
    };
    // `export default memo(X)`: who imports that uses X. Both steps are the checker's.
    const wrapped = (found: Use[]) => {
      for (const u of found) if (u.role === "wrap") {
        const by = this.def(u.src);
        if (by.kind !== "module") add(by.id, "default export");
        this.loaders(by).forEach((l) => out.has(l.site) || out.set(l.site, l));
      }
    };
    wrapped(add(d.id, ""));
    if (d.name === "default" || (d.family === "ts" && /^\s*export\s+default\b/.test(this.lines(d.path)[d.line] ?? ""))) this.loaders(d).forEach((l) => out.has(l.site) || out.set(l.site, l));
    if (this.isMember(d)) {
      if (CTORS.has(d.name)) { // instantiating the class, or a subclass that inherits this constructor
        add(d.parent!, "", "AND s.role='call'");
        for (const c of this.related(d.parent!, false)) if (this.member(c, d.name) === undefined) add(c, this.def(c).qual, "AND s.role='call'");
      } else for (const b of this.overrides(d, true)) add(b, this.def(b).qual, "AND s.recv<>'super'"); // a call through the base type may land here
    }
    return [...out.values()];
  }

  /** `lazy(() => import("./Panel"))`: what is done with the module afterwards is not tracked, that it is loaded is. */
  private loaders(d: DefRow): Use[] {
    return this.st.all<Use & { col: number; path: string }>(`SELECT s.id site,s.line,s.col,s.role,s.src,f.path FROM defs m JOIN edges e ON e.dst=m.id JOIN sites s ON s.id=e.site JOIN files f ON f.id=s.file WHERE m.file=? AND m.kind='module' AND s.role='import'`, d.file)
      .filter((s) => { const t = this.lines(s.path); return /\bimport\s*\(\s*["'`]$/.test(`${t[s.line - 1] ?? ""}\n${(t[s.line] ?? "").slice(0, s.col)}`); })
      .map((s) => ({ site: s.site, line: s.line, role: "ref", status: GUESS, src: s.src, via: "import()" }));
  }

  /** Uses of the same name that nobody could tie to a definition. The honest remainder. */
  private open = new Map<number, Unresolved[]>();
  private unverified(d: DefRow): Unresolved[] {
    if (!this.live) return this.findUnverified(d);
    let u = this.open.get(d.id);
    if (!u) this.open.set(d.id, (u = this.findUnverified(d)));
    return u;
  }
  private findUnverified(d: DefRow): Unresolved[] {
    const name = CTORS.has(d.name) && d.parent !== null ? this.def(d.parent).name : d.name;
    // Also uses under another name: `import { Hono as H } from 'somewhere unknown'`, then `new H()`.
    return this.st.all(`SELECT f.path,f.test,s.line,s.col,s.src FROM sites s JOIN files f ON f.id=s.file WHERE s.name=?1 AND s.status IN (?2,?3) AND f.family=?4 AND s.role<>'import'
      UNION SELECT f.path,f.test,s.line,s.col,s.src FROM sites i CROSS JOIN sites s ON s.file=i.file AND s.name=i.name JOIN files f ON f.id=s.file
        WHERE i.role='import' AND i.recv<>'' AND i.recv=?1 AND i.name<>?1 AND s.recv='' AND s.status IN (?2,?3) AND f.family=?4 AND s.role<>'import'
      ORDER BY 2,1,3`, name, UNKNOWN, PENDING, d.family);
  }

  /** What stands before the dot: `storage` for `self.storage.delete`, `get_storage` for `get_storage().delete`. */
  private receiver(u: Unresolved): string {
    const t = this.lines(u.path);
    let s = (t[u.line] ?? "").slice(Math.max(0, u.col - 400), u.col).trimEnd(); // a minified line can be a megabyte long
    for (let i = u.line - 1; i >= 0 && u.line - i < 12 && (/^[.?!]*$/.test(s.trim()) || unopened(s)); i--) s = (t[i] ?? "") + s.trim();
    if (!/[.]$/.test(s)) return "";
    s = s.replace(/[?!]?[.]$/, "");
    while (/[)\]]$/.test(s)) {
      let depth = 0, i = s.length - 1;
      for (; i >= 0; i--) if (")]".includes(s[i]!)) depth++; else if ("([".includes(s[i]!) && --depth === 0) break;
      if (i < 0) return "";
      s = s.slice(0, i).trimEnd();
    }
    return /[\w$]+$/.exec(s)?.[0] ?? "";
  }

  /**
   * Unresolved uses, likeliest first: receivers named like the owning class, then the rest; tests last.
   * A name is a hint, never evidence, so this decides order and layout only. No edge is made from it.
   */
  private ranked(d: DefRow, un: Unresolved[]): Ranked[] {
    const owners = new Set<string>();
    if (d.parent !== null) for (const id of [d.id, ...this.overrides(d, false), ...this.overrides(d, true)]) {
      const p = this.def(id).parent;
      if (p !== null) owners.add(this.def(p).name);
    } else owners.add(basename(d.path).replace(/[.].*$/, ""));
    const heads = new Set<string>(), whole = new Set<string>();
    for (const o of owners) {
      const w = words(o).filter((x) => !GENERIC.has(x));
      if (!w.length) continue;
      heads.add(w[w.length - 1]!); whole.add(w.join(""));
      if (w.length > 1) whole.add(w.map((x) => x[0]).join(""));
    }
    const like = (name: string) => { const w = words(name); return w.some((x) => heads.has(x)) || whole.has(w.join("")); };
    const top = d.path.split("/")[0] + "/";
    return un.map((u) => {
      const recv = this.receiver(u);
      let near = like(recv);
      if (SELF.has(recv)) { // the receiver is the enclosing class
        const cls = this.def(u.src).qual.split(".").slice(0, -1).join("_");
        near = like(cls) || like(basename(u.path).replace(/[.].*$/, ""));
      }
      return { ...u, recv, near };
    }).sort((a, b) => a.test - b.test || Number(b.near) - Number(a.near) || Number(b.path.startsWith(top)) - Number(a.path.startsWith(top)));
  }

  private callees(d: DefRow): DefRow[] {
    return this.st.all<DefRow>(`${DEF} WHERE d.id IN (SELECT e.dst FROM sites s JOIN edges e ON e.site=s.id WHERE s.src=? AND s.status=1 AND s.role IN ('call','decorate','extends','wrap')) AND d.id<>? ORDER BY f.path,d.line`, d.id, d.id);
  }

  /** Up to three equally short chains of uses from one definition to another, each step with the line it happens on. */
  private routes(from: DefRow, to: DefRow, hops = 8): Step[][] {
    const next = new Map<number, { id: number; how: string; line: number }[]>([[to.id, []]]);
    let layer = [to.id];
    for (let hop = 0; hop < hops && layer.length && next.size < 4000 && !next.has(from.id); hop++) {
      const found = new Map<number, { id: number; how: string; line: number }[]>();
      for (const id of layer) for (const u of this.uses(this.def(id))) {
        if (next.has(u.src)) continue;
        const steps = found.get(u.src) ?? [];
        found.set(u.src, steps);
        if (!steps.some((x) => x.id === id)) steps.push({ id, line: u.line, how: u.via && !/^default export$/.test(u.via) ? "⇢" : u.status === GUESS ? "~>" : "→" });
      }
      for (const [k, v] of found) next.set(k, v);
      layer = [...found.keys()];
    }
    const out: Step[][] = [], walk = (id: number, done: Step[]) => {
      if (out.length === 3) return;
      if (id === to.id) { out.push([...done, { d: to, how: "", line: -1 }]); return; }
      for (const n of next.get(id)!) walk(n.id, [...done, { d: this.def(id), how: n.how, line: n.line }]);
    };
    if (next.has(from.id)) walk(from.id, []);
    return out;
  }

  // ---- Rendering -----------------------------------------------------------------------------
  private at(d: DefRow) { return `${d.path}:${d.line + 1}`; }
  private label(d: DefRow) { return d.kind === "module" ? "(module level)" : d.qual === "default" ? "default export" : d.qual; }

  private texts = new Map<string, string[]>();
  private lines(path: string): string[] {
    let t = this.texts.get(path);
    if (!t) {
      try { t = readFileSync(join(this.root, path), "utf8").split("\n"); } catch { t = []; }
      this.texts.set(path, t);
    }
    return t;
  }
  private live = false;
  /** Caches are valid for one answer. */
  private answer(f: () => string): string {
    const clear = () => { this.kin.clear(); this.texts.clear(); this.open.clear(); this.used.clear(); };
    clear(); this.live = true;
    try { return f(); } finally { this.live = false; clear(); }
  }

  /** The statement that starts on a line, so an agent sees how the call is made without opening the file. */
  private code(path: string, line: number): string {
    const t = this.lines(path);
    let s = t[line] ?? "";
    const open = () => (s.match(/[([{]/g)?.length ?? 0) > (s.match(/[)\]}]/g)?.length ?? 0);
    for (let i = 1; i < 6 && open() && s.length < 160; i++) s += " " + (t[line + i] ?? "").trim();
    s = s.replace(/\s+/g, " ").trim();
    return s.length > 120 ? s.slice(0, 119) + "…" : s;
  }

  /** The signature and the lines around each point of interest. */
  private windows(d: DefRow, at: number[]): string {
    if (d.end - d.start <= 30) return this.slice(d, 1e6);
    const t = this.lines(d.path), show = new Set<number>([d.start, d.line, d.line + 1]);
    for (const l of at) for (let i = Math.max(d.start, l - 4); i <= Math.min(d.end, l + 4); i++) show.add(i);
    let out = "", last = d.start - 1;
    for (const i of [...show].sort((a, b) => a - b)) {
      if (i > last + 1) out += "…\n";
      out += `${i + 1}\t${t[i] ?? ""}\n`; last = i;
    }
    return out;
  }

  private slice(d: DefRow, budget: number): string {
    const lines = this.lines(d.path);
    if (!lines.length) return `(${d.path} is not readable here)`;
    if (d.kind === "module" || (TYPES.has(d.kind) && d.end - d.start > 40)) return this.outline(d, budget);
    let out = "", last = d.start - 1;
    for (let i = d.start; i <= d.end; i++) {
      const l = `${i + 1}\t${lines[i] ?? ""}\n`;
      if (i > d.start + 4 && tokens(out + l) > budget) break;
      out += l; last = i;
    }
    if (last < d.end) out += `… lines ${last + 2}-${d.end + 1} not shown\n`;
    return out;
  }

  private outline(d: DefRow, budget: number): string {
    const kids = this.st.all<DefRow>(`${DEF} WHERE d.parent=? ORDER BY d.line`, d.id);
    let out = d.kind === "module" ? "" : `${d.line + 1}\t${d.sig}\n${d.doc ? `\t"${d.doc}"\n` : ""}`, shown = 0;
    for (const k of kids) {
      const l = `${k.line + 1}\t  ${k.sig.length > 100 ? k.sig.slice(0, 99) + "…" : k.sig}\n`;
      if (tokens(out + l) > budget) break;
      out += l; shown++;
    }
    if (shown < kids.length) out += `… ${plural(kids.length - shown, "more member")}\n`;
    return out;
  }

  /** `path  12 Foo.bar, 40 Foo.baz` with one line per file. `~` marks an inferred edge. */
  private grouped(uses: Use[], maxFiles: number, maxPer: number): string {
    const by = new Map<string, Map<string, string>>();
    for (const u of uses) {
      const s = this.def(u.src), m = by.get(s.path) ?? new Map<string, string>();
      by.set(s.path, m);
      const tag = `${u.line + 1} ${u.status === GUESS ? "~" : ""}${this.label(s)}${u.via ? ` (via ${u.via})` : ""}${["call", "ref", "wrap"].includes(u.role) ? "" : ` [${u.role}]`}`;
      const k = `${s.id}|${u.via}|${u.role}|${u.status}`, had = m.get(k);
      m.set(k, had ? had.replace(/^([\d,]+)/, (x) => (x.split(",").length < 4 ? `${x},${u.line + 1}` : x)) : tag);
    }
    const files = [...by].sort((a, b) => (a[0] < b[0] ? -1 : 1));
    let out = files.slice(0, maxFiles).map(([p, m]) => {
      const v = [...m.values()].sort((a, b) => parseInt(a) - parseInt(b));
      return `  ${p}  ${v.slice(0, maxPer).join(", ")}${v.length > maxPer ? `, … ${v.length - maxPer} more` : ""}\n`;
    }).join("");
    if (files.length > maxFiles) out += `  … ${plural(files.length - maxFiles, "more file")}\n`;
    return out;
  }

  /** One line per use, with its code. Falls back to the compact form when there are too many to read. */
  private detailed(uses: Use[], max: number): string {
    if (uses.length > max) return this.grouped(uses, 60, 40);
    const by = new Map<string, Map<string, { line: number; text: string }>>();
    for (const u of uses) {
      const s = this.def(u.src), m = by.get(s.path) ?? new Map();
      by.set(s.path, m);
      m.set(`${u.line}|${s.id}`, { line: u.line, text: `${u.line + 1} ${u.status === GUESS ? "~" : ""}${this.label(s)}${u.via ? ` (via ${u.via})` : ""}: ${this.code(s.path, u.line)}` });
    }
    return this.byFile([...by].map(([p, m]) => [p, [...m.values()].sort((a, b) => a.line - b.line).map((x) => x.text)]));
  }
  private byFile(files: [string, string[]][]): string {
    return files.sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([p, l]) => `  ${p}\n${l.map((x) => `    ${x}\n`).join("")}`).join("");
  }

  /**
   * Accounts for every line on which the name appears as text, so nobody has to grep to find out
   * whether the list above is complete. Reads the files, not the graph, so it can catch the graph out.
   */
  private textCheck(d: DefRow, shown: Set<string>): string {
    const unresolved = new Set(this.unverified(d).map((u) => `${u.path}:${u.line}`));
    const family = new Set([d.id, ...this.overrides(d, false), ...this.overrides(d, true)]);
    const mine = new Set<string>(), others = new Set<string>(), imports = new Set<string>(), elsewhere = new Set<string>();
    for (const a of this.st.all("SELECT f.path,a.line,a.def FROM anchors a JOIN defs x ON x.id=a.def JOIN files f ON f.id=a.file WHERE x.name=?", d.name)) (family.has(a.def) ? mine : others).add(`${a.path}:${a.line}`);
    for (const s of this.st.all("SELECT f.path,s.line,s.role FROM sites s JOIN files f ON f.id=s.file WHERE s.name=?", d.name)) (s.role === "import" ? imports : elsewhere).add(`${s.path}:${s.line}`);
    const n = { mine: 0, shown: 0, unresolved: 0, others: 0, imports: 0, elsewhere: 0 }, rest: { path: string; line: number; quoted: boolean }[] = [];
    const word = new RegExp(`(?<![\\w$])${d.name.replace(/[$]/g, "\\$")}(?![\\w$])`), quoted = new RegExp(`["'\`]${d.name.replace(/[$]/g, "\\$")}["'\`]`);
    let total = 0;
    for (const f of this.st.all("SELECT path FROM files WHERE family=? ORDER BY test,path", d.family)) {
      let text: string;
      try { text = readFileSync(join(this.root, f.path), "utf8"); } catch { continue; }
      if (!text.includes(d.name)) continue;
      text.split("\n").forEach((l, i) => {
        if (!word.test(l)) return;
        const k = `${f.path}:${i}`;
        total++;
        if (shown.has(k)) n.shown++; else if (mine.has(k)) n.mine++; else if (unresolved.has(k)) n.unresolved++; else if (others.has(k)) n.others++;
        else if (imports.has(k)) n.imports++; else if (elsewhere.has(k)) n.elsewhere++; else rest.push({ path: f.path, line: i, quoted: quoted.test(l) });
      });
    }
    const parts = [[n.mine, "definition or override"], [n.shown, "use counted above"], [n.unresolved, "unresolved"], [n.imports, "import"], [n.others, "unrelated definition"], [n.elsewhere, "tied to something else by the type checker"], [rest.length, "not a reference (comment, string, parameter or key)"]] as const;
    let out = `text check: "${d.name}" is on ${plural(total, "line")} of indexed code. ${parts.filter(([c]) => c).map(([c, w]) => `${c} ${w}`).join(", ")}.\n`;
    const list = rest.length <= 8 ? rest : rest.filter((x) => x.quoted).slice(0, 8);
    if (list.length) {
      const by = new Map<string, string[]>();
      for (const x of list) (by.get(x.path) ?? by.set(x.path, []).get(x.path)!).push(`${x.line + 1} ${this.code(x.path, x.line)}`);
      out += `${rest.length <= 8 ? "lines that are not references" : "of those, the name as a whole string (possible dynamic use)"}:\n${this.byFile([...by])}`;
    }
    return out;
  }

  private confidence(d: DefRow, uses: Use[], max = 6): string {
    const g = uses.filter((u) => u.status === GUESS).length, un = this.unverified(d);
    if (/^__\w+__$/.test(d.name) && !CTORS.has(d.name) && this.isMember(d))
      return `INCOMPLETE: Python calls ${d.name} implicitly through syntax or builtins, which is not tracked; check uses of ${this.def(d.parent!).qual}`;
    let s = !uses.length ? "" : g ? `${uses.length - g} verified, ${g} inferred (~)` : "all verified";
    if (un.length) s += `${s ? "; " : ""}plus ${plural(un.length, "unresolved use")} of the name "${d.name}" that may or may not be this one${max ? `: ${this.listed(d, un, max)}` : ", listed below"}`;
    else if (!g) s += `${s ? ", " : ""}none unresolved`;
    return s;
  }

  private unresolvedList(d: DefRow): string {
    const un = this.ranked(d, this.unverified(d));
    if (!un.length) return "";
    const code = (l: Ranked[]) => {
      const by = new Map<string, string[]>();
      for (const u of [...l].sort((a, b) => a.line - b.line)) (by.get(u.path) ?? by.set(u.path, []).get(u.path)!).push(`${u.line + 1} ${this.code(u.path, u.line)}`);
      return this.byFile([...by]);
    };
    const head = "unresolved, the receiver's type is unknown";
    if (un.length <= 25) return `${head}:\n${code(un)}`;
    const prod = un.filter((u) => !u.test), near = prod.filter((u) => u.near);
    const first = (near.length ? near : prod.length ? prod : un).slice(0, near.length ? 40 : 25), done = new Set(first);
    const rest = prod.filter((u) => !done.has(u) && !(near.length && u.near)), tests = un.filter((u) => u.test && !done.has(u));
    let out = `${head}. ${near.length ? `Receiver named like the class (a hint, not proof), ${near.length} in code` : `No receiver in code is named like the class; ${first.length} of ${un.length}`}:\n${code(first)}`;
    if (first.length < near.length) out += `  … ${near.length - first.length} more like these\n`;
    if (rest.length) {
      const by = new Map<string, Ranked[]>();
      for (const u of rest) (by.get(u.recv) ?? by.set(u.recv, []).get(u.recv)!).push(u);
      const groups = [...by].sort((a, b) => b[1].length - a[1].length);
      out += `other receivers in code, ${rest.length}, by name:\n`;
      let left = 60;
      for (const [r, l] of groups.slice(0, 25)) {
        const at = new Map<string, number[]>(), shown = l.slice(0, Math.min(12, left));
        left -= shown.length;
        for (const u of shown) (at.get(u.path) ?? at.set(u.path, []).get(u.path)!).push(u.line + 1);
        out += `  ${r || "(expression)"} ×${l.length}${shown.length ? `: ${[...at].map(([p, n]) => `${p}:${n.join(",")}`).join(" ")}` : ""}${shown.length && shown.length < l.length ? " …" : ""}\n`;
      }
      if (groups.length > 25) out += `  … ${groups.length - 25} more names, ${sum(groups.slice(25).map(([, l]) => l.length))} uses\n`;
    }
    if (tests.length) {
      const by = new Map<string, number>();
      for (const u of tests) by.set(u.recv, (by.get(u.recv) ?? 0) + 1);
      const top = [...by].sort((a, b) => b[1] - a[1]);
      out += `in tests, ${tests.length}: ${top.slice(0, 10).map(([r, n]) => `${r || "(expression)"} ×${n}`).join(", ")}${top.length > 10 ? ", …" : ""}\n`;
    }
    return out;
  }

  private split(uses: Use[]) {
    const test: Use[] = [], prod: Use[] = [];
    for (const u of uses) (this.def(u.src).test ? test : prod).push(u);
    return { test, prod };
  }

  /** Which definitions a query names, in its order. A name that means nothing, or several things, is reported as such. */
  private named(query: string) {
    const all = [...new Set(query.match(/[\p{L}\p{N}_./-]+\.\w+(?::[\p{L}\p{N}_.$]+)?|[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? [])], idents = all.filter((w) => !STOP.has(w.toLowerCase()));
    const few = all.length <= 2, seeds: DefRow[] = [], missing: string[] = [], loose: string[] = [], notes: string[] = [], shared: { name: string; hits: DefRow[] }[] = [];
    const symbol = (w: string) => /[_.:$\d]|\p{Ll}\p{Lu}|^\p{Lu}{2,}/u.test(w) || query.includes("`" + w + "`");
    // A list of symbols, not a sentence: then a plain word is a name as well.
    const list = all.length === idents.length && idents.filter((w) => symbol(w) || /^\p{Lu}/u.test(w)).length * 2 >= idents.length;
    const hits = new Map(idents.map((w) => [w, few || list || symbol(w) || /^\p{Lu}\p{Ll}+$/u.test(w) ? this.find(w).filter((d) => few || symbol(w) || d.name === w) : []]));
    const classes = [...new Set([...hits.values()].flatMap((h) => (h[0] && ["class", "interface"].includes(h[0].kind) ? [h[0].id] : [])))];
    for (const w of idents) {
      const h = hits.get(w)!, bare = !/[.:#/]/.test(w);
      // A bare name beside a class is that class's member, its own or inherited: "QuerySet filter".
      const kin = bare && (list || symbol(w)) ? classes.map((c) => this.inherited(c, w)).filter((d): d is DefRow => !!d) : [];
      if (!h.length && !kin.length) { (symbol(w) && !/^\p{Lu}+$/u.test(w) ? missing : loose).push(w); continue; }
      const code = h.filter((d) => !d.test), top = code.find((d) => d.qual === w && d.kind !== "variable" && d.kind !== "field");
      const first = kin.length ? kin : [(bare && top) || h[0]!];
      seeds.push(...first);
      const rest = h.filter((d) => !first.includes(d));
      if (bare && rest.length) shared.push({ name: w, hits: rest });
      if (!bare && /^\w+\.\w+$/.test(w) && first[0]!.kind !== "module" && !`.${first[0]!.qual}`.endsWith("." + w)) notes.push(`${w} is inherited from ${first[0]!.qual}`);
    }
    return { seeds, shared, missing, loose, few, notes };
  }

  explore(query: string, budget = 6600): string { return this.answer(() => this.doExplore(query, budget)); }
  private doExplore(query: string, budget: number): string {
    const { seeds: exact, shared, missing, loose, few, notes } = this.named(query);
    const seen = new Set<number>();
    const uniq = (a: DefRow[]) => a.filter((d) => !seen.has(d.id) && seen.add(d.id));
    const seeds = uniq(exact), own = (d: DefRow) => !d.test && d.kind !== "field" && d.kind !== "variable";
    // Another thing of the same name is shown too when there are only one or two. Otherwise it is counted, never dropped.
    const twins = uniq(shared.flatMap(({ hits }) => (few ? hits.slice(0, 5) : hits.filter(own).length <= 2 ? hits.filter(own) : [])));
    // Names were given and found: words that merely resemble them are noise.
    const similar = seeds.length && !loose.length && !few ? [] : uniq(this.search(query, 14));
    const all = [...seeds, ...twins, ...similar];
    if (!all.length) return `No definition matches "${query}". The graph covers Python and TypeScript/JavaScript definitions, not strings, comments or config; use text search for those.`;

    let out = "";
    const small = budget < 2000;
    for (const n of notes.slice(0, small ? 2 : 8)) out += n + "\n";
    for (const w of missing.slice(0, small ? 2 : 6)) {
      const near = small ? [] : this.search(w, 3);
      out += `no definition is named ${w}${near.length ? `; closest: ${near.map((d) => `${this.label(d)} ${this.at(d)}`).join(", ")}` : ""}\n`;
    }
    if (missing.length > (small ? 2 : 6)) out += `nor ${clip(missing.slice(small ? 2 : 6).join(", "), small ? 100 : 400)}\n`;
    const elsewhere = few ? [] : shared.map(({ name, hits }) => ({ name, hits: hits.filter((d) => !seen.has(d.id) && own(d)) })).filter(({ hits }) => hits.length);
    if (elsewhere.length) out += clip(`also defined elsewhere: ${elsewhere.map(({ name, hits }) => { return `${name} ×${hits.length}${small ? "" : ` (${hits.slice(0, 3).map((d) => `${this.label(d)} ${this.at(d)}`).join(", ")}${hits.length > 3 ? ", …" : ""})`}`; }).join("; ")}`, budget * 0.36) + "\n";
    if (out) out += "\n";

    const many = seeds.length > 2, path = new Map<number, { d: DefRow; lines: number[] }>();
    if (seeds.length > 1) out += many ? clip(this.links(seeds), budget * 0.6) : this.between(seeds[0]!, seeds[1]!, path);

    // Every named definition is shown whole when it fits. Short ones first take what they need, long ones share the rest.
    const body = many ? [...seeds, ...twins.filter((d) => !d.test)] : seeds.length ? (few ? seeds : [...seeds, ...similar.filter((d) => !d.test).slice(0, 3)]) : all.slice(0, 4);
    const meta = small ? 40 : many ? 90 : 320, covered = new Set<number>(), room = new Map<number, number>();
    let left = budget * 0.92 - tokens(out) - meta * body.length;
    const need = new Map(body.map((d) => [d.id, this.want(d, many, body)]));
    [...body].sort((a, b) => need.get(a.id)! - need.get(b.id)!).forEach((d, i) => {
      const r = Math.min(need.get(d.id)!, Math.max(60, left / (body.length - i)));
      room.set(d.id, r); left -= r;
    });
    const inside = (d: DefRow) => body.some((o) => o !== d && covered.has(o.id) && o.file === d.file && o.start <= d.start && o.end >= d.end && need.get(o.id)! <= room.get(o.id)! && need.get(o.id)! === tokens(this.slice(o, 1e6)) && !(TYPES.has(o.kind) && o.end - o.start > 40));
    const ids = new Set(body.map((d) => d.id)), dropped: DefRow[] = [];
    for (const d of body) {
      const focus = this.focus(d, ids, path);
      const seenAbove = inside(d);
      let part = this.card(d, seenAbove ? 0 : room.get(d.id)! + 5, many || small, focus, small);
      const over = tokens(out + part) - budget;
      if (over > 0 && !seenAbove) part = this.card(d, Math.max(40, room.get(d.id)! - over - 20), true, focus, true);
      if (covered.size && tokens(out + part) > budget) { dropped.push(d); continue; }
      out += part; covered.add(d.id);
    }
    if (dropped.length) out += clip(`named but not shown, out of space (${dropped.length}): ${dropped.map((d) => `${this.label(d)}${small ? "" : ` ${this.at(d)}`}`).join(", ")}`, small ? 200 : 1500) + "\n\n";
    // Steps of a route that were not named, at the lines where the route passes.
    for (const { d, lines } of path.values()) {
      if (covered.has(d.id) || ids.has(d.id)) continue;
      const part = `## ${this.at(d)} ${d.kind} ${this.label(d)}\n${this.windows(d, lines)}\n`;
      if (tokens(out + part) > budget * 0.95) { out += `(no space for ${this.label(d)} ${this.at(d)}, a step of the route)\n`; continue; }
      out += part; covered.add(d.id);
    }
    out += this.helpers(body.filter((d) => covered.has(d.id)), covered, budget * 0.95 - tokens(out));

    const rest = [...twins, ...similar].filter((d) => !covered.has(d.id) && !ids.has(d.id));
    if (rest.length) {
      let s = "also matching:\n", n = 0;
      for (const d of rest) {
        const l = `  ${this.at(d)} ${d.kind} ${this.label(d)}${d.doc ? ` - ${d.doc.slice(0, 80)}` : ""}\n`;
        if (n > 1 && tokens(out + s + l) > budget) break;
        s += l; n++;
        if (seeds.length && (many || !loose.length) && n >= 5) break;
      }
      out += s;
    }
    out = out.trimEnd();
    const max = Math.floor(budget * 3.6);
    return out.length <= max ? out : out.slice(0, out.lastIndexOf("\n", max - 60)) + "\n… cut here, the answer was longer than the budget";
  }

  /** Tokens a definition should get. Among several, one that must be cut anyway leaves room for what the others call. */
  private want(d: DefRow, many: boolean, all: DefRow[]): number {
    const n = tokens(this.slice(d, 1e6));
    return !many ? n : TYPES.has(d.kind) ? Math.min(n, all.some((x) => x.parent === d.id) ? 150 : 350) : n > 1800 ? 1200 : n;
  }

  /** Lines of a definition worth keeping when it has to be cut: where it uses the other named ones. */
  private focus(d: DefRow, ids: Set<number>, path: Map<number, { lines: number[] }>): number[] {
    const at = [...ids].filter((o) => o !== d.id).flatMap((o) => this.uses(this.def(o)).filter((u) => u.src === d.id).map((u) => u.line));
    return [...new Set([...at, ...(path.get(d.id)?.lines ?? [])])];
  }

  /** Two names: every equally short route between them, one step per definition. */
  private between(a: DefRow, b: DefRow, path: Map<number, { d: DefRow; lines: number[] }>): string {
    const routes = [this.routes(a, b), this.routes(b, a)].find((r) => r.length);
    if (!routes) return "";
    const how = routes.flat().map((s) => s.how);
    for (const s of routes.flat()) { const e = path.get(s.d.id) ?? { d: s.d, lines: [] }; path.set(s.d.id, e); if (s.line >= 0) e.lines.push(s.line); }
    return `${routes.length > 1 ? `${routes.length} equally short routes` : "shortest route"}, longer ones may exist${how.includes("⇢") ? "; ⇢ possible dispatch through a base type" : ""}${how.includes("~>") ? "; ~> inferred" : ""}:\n${routes.map((r) => this.chain(r)).join("")}\n`;
  }
  private chain(r: Step[]) { return `  ${r.map((s) => `${this.label(s.d)} ${this.at(s.d)}${s.how ? ` ${s.how}` : ""}`).join(" ")}\n`; }

  /** Several names: which of them use which, and a short detour where two neighbours in the query are not linked directly. */
  private links(seeds: DefRow[]): string {
    const ids = new Set(seeds.map((d) => d.id)), joined = new Set<string>(), direct: string[] = [];
    for (const b of seeds) {
      const from = new Map<number, Use>();
      for (const u of this.uses(b)) if (u.src !== b.id && ids.has(u.src) && !from.has(u.src)) from.set(u.src, u);
      for (const a of seeds) {
        const u = from.get(a.id);
        if (!u) continue;
        joined.add(`${a.id}|${b.id}`); joined.add(`${b.id}|${a.id}`);
        direct.push(`${this.label(a)}:${u.line + 1} ${u.via && u.via !== "default export" ? "⇢" : u.status === GUESS ? "~>" : "→"} ${this.label(b)}`);
      }
    }
    let out = direct.length ? `among these: ${direct.join("; ")}\n` : "", chains = "";
    for (let i = 0; i + 1 < seeds.length && i < 8; i++) {
      const a = seeds[i]!, b = seeds[i + 1]!;
      if (joined.has(`${a.id}|${b.id}`) || TYPES.has(a.kind) || TYPES.has(b.kind)) continue;
      const r = [this.routes(a, b, 2)[0], this.routes(b, a, 2)[0]].find(Boolean);
      if (!r) continue;
      chains += this.chain(r);
    }
    if (chains) out += `one step apart:\n${chains}`;
    if (/⇢/.test(out)) out += "⇢ is possible dispatch through a base type\n";
    if (/~>/.test(out)) out += "~> is inferred\n";
    return out && out + "\n";
  }

  /** What the code above hands its work to. Showing it saves the next question. */
  private helpers(shown: DefRow[], covered: Set<number>, room: number): string {
    const cand = new Map<number, { d: DefRow; s: number }>();
    // A very long function calls a little of everything; its helpers say nothing about the question.
    for (const d of shown) if (!TYPES.has(d.kind) && d.kind !== "module" && d.end - d.start <= 150) for (const c of this.callees(d)) {
      if (c.test || covered.has(c.id) || !["function", "method"].includes(c.kind)) continue;
      const e = cand.get(c.id) ?? { d: c, s: -Math.log2(1 + c.end - c.start) / 4 - Math.log2(1 + this.st.get("SELECT count(*) n FROM edges WHERE dst=?", c.id)!.n) / 4 };
      cand.set(c.id, e);
      const w = new Set(words(d.name)), k = words(c.name);
      e.s += 1 + Number(c.file === d.file) + (k.length > 1 && k.filter((x) => w.has(x)).length / k.length > 0.6 ? 2 : 0) + (d.end - d.start < 12 ? 1 : 0);
    }
    let out = "", n = 0;
    for (const { d } of [...cand.values()].sort((a, b) => b.s - a.s || a.d.id - b.d.id)) {
      if (n >= 8 || room < 60) break;
      if (cand.get(d.id)!.s < -0.5) continue; // a utility everyone uses explains nothing here
      const part = `## ${this.at(d)} ${d.kind} ${this.label(d)}\n${this.slice(d, 1e6)}`;
      if (tokens(part) > room * (d.end - d.start <= 16 ? 1 : 0.6)) continue;
      out += part; room -= tokens(part); covered.add(d.id); n++;
    }
    return out && `called above:\n${out}\n`;
  }

  /** A definition cut to size: its head, the lines in focus, then as much from the top as fits. */
  private excerpt(d: DefRow, budget: number, focus: number[]): string {
    if (d.kind === "module" || TYPES.has(d.kind) || !focus.length || tokens(this.slice(d, 1e6)) <= budget) return this.slice(d, budget);
    const t = this.lines(d.path), show = new Set<number>();
    let cost = 0;
    const add = (i: number) => { if (i < d.start || i > d.end || show.has(i)) return true; const c = tokens(`${i + 1}\t${t[i] ?? ""}\n`); if (cost + c > budget) return false; show.add(i); cost += c; return true; };
    for (let i = d.start; i <= d.line + 2; i++) add(i);
    for (const r of [0, 1, 2, 3]) for (const l of focus) { add(l - r); add(l + r); }
    for (let i = d.start; i <= d.end && add(i); i++);
    let out = "", last = d.start - 1;
    const gap = (to: number) => { if (to > last + 1) out += `… lines ${last + 2}-${to} not shown\n`; };
    for (const i of [...show].sort((a, b) => a - b)) { gap(i); out += `${i + 1}\t${t[i] ?? ""}\n`; last = i; }
    gap(d.end + 1);
    return out;
  }

  private card(d: DefRow, budget: number, tight = false, focus: number[] = [], tiny = false): string {
    const most = tight ? 6 : 14;
    let out = `## ${this.at(d)} ${d.kind} ${this.label(d)}\n${budget ? this.excerpt(d, budget, focus) : "(source shown above)\n"}`;
    if (d.kind === "module") {
      const n = this.importers(d);
      return out + (n.length ? `imported by (${n.length}): ${n.slice(0, 12).join(", ")}${n.length > 12 ? ", …" : ""}\n\n` : "\n");
    }
    const uses = this.uses(d), { test, prod } = this.split(uses), conf = this.confidence(d, uses, tiny ? 0 : tight ? 2 : 6).replace(/, listed below$/, "");
    if (tiny) return out + `used by ${prod.length} in code, ${test.length} in tests (${conf || "none unresolved"})\n`;
    out += uses.length ? `used by ${prod.length} in code, ${test.length} in tests (${conf})\n${this.grouped(prod, tight ? 2 : 8, tight ? 3 : 6)}` : `used by: nothing found (${conf || "none unresolved"})\n`;
    if (test.length && !tight) out += `  tests: ${this.testFiles(test, 4)}\n`;
    const calls = this.callees(d);
    if (calls.length) out += `calls: ${calls.slice(0, most).map((c) => `${this.label(c)} ${this.at(c)}`).join("; ")}${calls.length > most ? `; … ${calls.length - most} more` : ""}\n`;
    const sub = this.overrides(d, false);
    if (sub.length) out += `overridden by: ${sub.slice(0, tight ? 3 : 8).map((x) => { const o = this.def(x); return `${o.qual} ${this.at(o)}`; }).join("; ")}${sub.length > (tight ? 3 : 8) ? "; …" : ""}\n`;
    return out + "\n";
  }

  private importers(d: DefRow): string[] {
    return this.st.all("SELECT DISTINCT f.path FROM edges e JOIN sites s ON s.id=e.site JOIN files f ON f.id=s.file WHERE e.dst=? AND s.role='import' AND s.file<>? ORDER BY 1", d.id, d.file).map((r) => r.path);
  }

  private testFiles(uses: Use[], max: number): string {
    const by = new Map<string, Set<string>>();
    for (const u of uses) { const s = this.def(u.src); (by.get(s.path) ?? by.set(s.path, new Set()).get(s.path)!).add(this.label(s)); }
    const v = [...by].sort((a, b) => b[1].size - a[1].size || (a[0] < b[0] ? -1 : 1));
    return v.slice(0, max).map(([p, n]) => `${p} (${[...n].slice(0, 3).join(", ")}${n.size > 3 ? `, +${n.size - 3}` : ""})`).join("; ") + (v.length > max ? `; … ${plural(v.length - max, "more file")}` : "");
  }

  /** A name nobody defines may sit in a file the parser gave up on. Say so; never let that pass for absence. */
  private lost(symbol: string): string {
    const name = symbol.split(/[.#:]+/).filter(Boolean).pop();
    if (!name) return "";
    const word = new RegExp(`(?<![\\w$])${name.replace(/[^\w]/g, "\\$&")}(?![\\w$])`);
    const hits = this.st.all("SELECT path FROM files WHERE partial=1 ORDER BY path").filter((f) => word.test(this.lines(f.path).join("\n"))).map((f) => f.path);
    return hits.length ? ` The name appears in ${hits.slice(0, 5).join(", ")}${hits.length > 5 ? ` and ${hits.length - 5} more` : ""}, which the parser could only read in part: search the text there.` : "";
  }

  impact(symbol: string, depth = 2): string { return this.answer(() => this.doImpact(symbol, depth)); }
  private doImpact(symbol: string, depth: number): string {
    const hits = this.find(symbol);
    if (!hits.length) return `No definition named "${symbol}".${this.lost(symbol)} Try explore with a description of what it does.`;
    const d = hits[0]!;
    let out = `${d.kind} ${this.label(d)} at ${this.at(d)}\n`;
    if (this.st.get("SELECT partial FROM files WHERE id=?", d.file)?.partial) out += `NOTE: the parser could not read all of ${d.path}. Members of definitions in it may be missing; a use of a missing member is counted on its class or not listed.\n`;
    if (hits.length > 1) out += `${plural(hits.length - 1, "other definition")} with this name, not included: ${hits.slice(1, 7).map((h) => `${h.path}:${h.kind === "module" ? 1 : h.qual}`).join(", ")}${hits.length > 7 ? ", …" : ""}\n`;
    if (d.kind === "module") {
      const n = this.importers(d);
      return out + (n.length ? `imported by ${plural(n.length, "file")}:\n${n.slice(0, 60).map((x) => `  ${x}\n`).join("")}${n.length > 60 ? `  … ${n.length - 60} more\n` : ""}` : "not imported anywhere in the repository\n").trimEnd();
    }
    const seen = new Set([d.id]), sites = new Set<number>(), tests: Use[] = [];
    let layer = [d];
    for (let hop = 1; hop <= Math.min(Math.max(1, depth), 5) && layer.length; hop++) {
      const uses = layer.flatMap((x) => this.uses(x)).filter((u) => !sites.has(u.site) && sites.add(u.site)), { test, prod } = this.split(uses);
      tests.push(...test);
      if (hop === 1) out += uses.length ? `direct uses: ${prod.length} in code, ${test.length} in tests (${this.confidence(d, uses, 0)})\n` : `direct uses: none found (${this.confidence(d, uses, 0)})\n`;
      else if (prod.length) out += `hop ${hop}: ${plural(prod.length, "use")}\n`;
      out += hop === 1 ? this.detailed(prod, 40) : this.grouped(prod, 20, 8);
      if (hop === 1) out += this.unresolvedList(d);
      const next: DefRow[] = [];
      for (const u of uses) if (!seen.has(u.src)) { seen.add(u.src); const s = this.def(u.src); if (s.kind !== "module") next.push(s); }
      layer = next;
    }
    const sub = this.overrides(d, false);
    if (sub.length) {
      const by = new Map<string, string[]>();
      for (const o of sub.slice(0, 40).map((x) => this.def(x)).sort((a, b) => a.line - b.line)) (by.get(o.path) ?? by.set(o.path, []).get(o.path)!).push(`${o.line + 1} ${o.qual}: ${o.sig.slice(0, 110)}`);
      out += `overridden by ${sub.length}:\n${this.byFile([...by])}${sub.length > 40 ? `  … ${sub.length - 40} more\n` : ""}`;
    }
    // Changing a base method's contract reaches callers of the methods that implement it.
    const { prod: viaSub, test: viaSubTests } = this.split(sub.flatMap((x) => this.uses(this.def(x))).filter((u) => !sites.has(u.site) && sites.add(u.site)));
    tests.push(...viaSubTests);
    if (viaSub.length) out += `uses of those overrides:\n${this.detailed(viaSub.map((u) => ({ ...u, via: "" })), 30)}`;
    if (tests.length) out += `tests that reach it: ${this.testFiles(tests, 15)}\n`;
    if (!/^__\w+__$|^constructor$/.test(d.name)) {
      const marks = sites.size ? this.st.all(`SELECT f.path,s.line FROM sites s JOIN files f ON f.id=s.file WHERE s.id IN (SELECT value FROM json_each(?))`, JSON.stringify([...sites])) : [];
      out += this.textCheck(d, new Set(marks.map((m) => `${m.path}:${m.line}`)));
    }
    return out.trimEnd();
  }
}

const clip = (s: string, n: number) => (s.length <= n ? s : s.slice(0, Math.max(0, Math.floor(n) - 1)) + "…" + (s.endsWith("\n\n") ? "\n\n" : s.endsWith("\n") ? "\n" : ""));
const like = (s: string) => s.replace(/[\\%_]/g, "\\$&");
