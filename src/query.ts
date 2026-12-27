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
    const out = new Map<number, Use>();
    const add = (dst: number, via: string, roles?: string) => {
      for (const u of this.st.all<Use>(`SELECT s.id site,s.line,s.role,s.status,s.src FROM edges e JOIN sites s ON s.id=e.site WHERE e.dst=? AND s.role<>'import' ${roles ?? ""}`, dst))
        if (!out.has(u.site)) out.set(u.site, { ...u, via });
    };
    add(d.id, "");
    if (this.isMember(d)) {
      if (CTORS.has(d.name)) { // instantiating the class, or a subclass that inherits this constructor
        add(d.parent!, "", "AND s.role='call'");
        for (const c of this.related(d.parent!, false)) if (this.member(c, d.name) === undefined) add(c, this.def(c).qual, "AND s.role='call'");
      } else for (const b of this.overrides(d, true)) add(b, this.def(b).qual, "AND s.recv<>'super'"); // a call through the base type may land here
    }
    return [...out.values()];
  }

  /** Uses of the same name that nobody could tie to a definition. The honest remainder. */
  private unverified(d: DefRow): Unresolved[] {
    const name = CTORS.has(d.name) && d.parent !== null ? this.def(d.parent).name : d.name;
    // Also uses under another name: `import { Hono as H } from 'somewhere unknown'`, then `new H()`.
    return this.st.all(`SELECT f.path,f.test,s.line,s.col,s.src FROM sites s JOIN files f ON f.id=s.file WHERE s.name=?1 AND s.status IN (?2,?3) AND f.family=?4 AND s.role<>'import'
      UNION SELECT f.path,f.test,s.line,s.col,s.src FROM sites i JOIN sites s ON s.file=i.file AND s.name=i.name JOIN files f ON f.id=s.file
        WHERE i.role='import' AND i.recv=?1 AND i.name<>?1 AND s.recv='' AND s.status IN (?2,?3) AND f.family=?4 AND s.role<>'import'
      ORDER BY 2,1,3`, name, UNKNOWN, PENDING, d.family);
  }

  /** What stands before the dot: `storage` for `self.storage.delete`, `get_storage` for `get_storage().delete`. */
  private receiver(u: Unresolved): string {
    const t = this.lines(u.path);
    let s = (t[u.line] ?? "").slice(0, u.col).trimEnd();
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
    return this.st.all<DefRow>(`${DEF} WHERE d.id IN (SELECT e.dst FROM sites s JOIN edges e ON e.site=s.id WHERE s.src=? AND s.status=1 AND s.role IN ('call','decorate','extends')) AND d.id<>? ORDER BY f.path,d.line`, d.id, d.id);
  }

  /** Up to three equally short chains of uses from one definition to another, each step with the line it happens on. */
  private routes(from: DefRow, to: DefRow): Step[][] {
    const next = new Map<number, { id: number; how: string; line: number }[]>([[to.id, []]]);
    let layer = [to.id];
    for (let hop = 0; hop < 8 && layer.length && next.size < 4000 && !next.has(from.id); hop++) {
      const found = new Map<number, { id: number; how: string; line: number }[]>();
      for (const id of layer) for (const u of this.uses(this.def(id))) {
        if (next.has(u.src)) continue;
        const steps = found.get(u.src) ?? [];
        found.set(u.src, steps);
        if (!steps.some((x) => x.id === id)) steps.push({ id, line: u.line, how: u.via ? "⇢" : u.status === GUESS ? "~>" : "→" });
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
  private label(d: DefRow) { return d.kind === "module" ? "(module level)" : d.qual; }

  private texts = new Map<string, string[]>();
  private lines(path: string): string[] {
    let t = this.texts.get(path);
    if (!t) {
      try { t = readFileSync(join(this.root, path), "utf8").split("\n"); } catch { t = []; }
      this.texts.set(path, t);
    }
    return t;
  }
  private reset() { this.kin.clear(); this.texts.clear(); } // caches are valid for one answer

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
      const tag = `${u.line + 1} ${u.status === GUESS ? "~" : ""}${this.label(s)}${u.via ? ` (via ${u.via})` : ""}${u.role === "call" || u.role === "ref" ? "" : ` [${u.role}]`}`;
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
    let s = !uses.length ? "" : g ? `${uses.length - g} verified, ${g} inferred by name (~)` : "all verified";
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

  explore(query: string, budget = 6000): string {
    this.reset();
    const idents = [...new Set(query.match(/[\w./-]+\.\w+(?::[\w.]+)?|[A-Za-z_$][\w$]*/g) ?? [])];
    const few = idents.length <= 2, exact: DefRow[] = [], extra: DefRow[] = [];
    for (const w of idents) {
      if (!few && !/[_.:$\d]|[a-z][A-Z]|^[A-Z]{2,}|`/.test(w) && !query.includes("`" + w + "`") && !/^[A-Z][a-z]+$/.test(w)) continue;
      if (STOP.has(w.toLowerCase())) continue;
      const hits = this.find(w);
      if (hits[0]) { exact.push(hits[0]); extra.push(...hits.slice(1)); }
    }
    const seen = new Set<number>();
    const uniq = (a: DefRow[]) => a.filter((d) => !seen.has(d.id) && seen.add(d.id));
    const seeds = uniq(exact), found = uniq([...extra.slice(0, 6), ...this.search(query, 14)]);
    const all = [...seeds, ...found];
    if (!all.length) return `No definition matches "${query}". The graph covers Python and TypeScript/JavaScript definitions, not strings, comments or config; use text search for those.`;

    let out = "";
    const covered = new Set<number>();
    if (seeds.length > 1) for (const [a, b] of pairs(seeds.slice(0, 3))) {
      const routes = [this.routes(a, b), this.routes(b, a)].find((r) => r.length);
      if (!routes) continue;
      const how = routes.flat().map((s) => s.how);
      out += `${routes.length > 1 ? `${routes.length} equally short routes` : "shortest route"}, longer ones may exist${how.includes("⇢") ? "; ⇢ possible dispatch through a base type" : ""}${how.includes("~>") ? "; ~> inferred by name" : ""}:\n`;
      for (const r of routes) out += `  ${r.map((s) => `${this.label(s.d)} ${this.at(s.d)}${s.how ? ` ${s.how}` : ""}`).join(" ")}\n`;
      const at = new Map<number, { d: DefRow; lines: number[] }>();
      for (const s of routes.flat()) { const e = at.get(s.d.id) ?? { d: s.d, lines: [] }; at.set(s.d.id, e); if (s.line >= 0) e.lines.push(s.line); }
      out += "\n";
      for (const { d, lines } of at.values()) {
        if (covered.has(d.id)) continue;
        const part = `## ${this.at(d)} ${d.kind} ${this.label(d)}\n${lines.length ? this.windows(d, lines) : this.slice(d, budget * 0.25)}\n`;
        if (tokens(out + part) > budget) { out += `(budget reached; ${this.label(d)} ${this.at(d)} not shown)\n`; continue; }
        out += part; covered.add(d.id);
      }
    }
    const full = Math.min(all.length, seeds.length || 3), helpers = new Map<number, DefRow>();
    let i = 0;
    for (; i < all.length && i < full; i++) {
      const d = all[i]!;
      if (covered.has(d.id)) continue;
      const left = budget - tokens(out);
      if (left < budget * 0.15 && out) break;
      out += this.card(d, Math.max(150, (left * 0.6) / Math.max(1, Math.min(full - i, 2))));
      covered.add(d.id);
      for (const c of this.callees(d)) if (!c.test && c.end - c.start <= 16 && ["function", "method"].includes(c.kind)) helpers.set(c.id, c);
    }
    // Short helpers decide what the code above does. Showing them saves the next question.
    let shownHelpers = 0;
    for (const h of helpers.values()) {
      if (covered.has(h.id) || shownHelpers >= 6) continue;
      const part = `${shownHelpers ? "" : "short functions called above:\n"}## ${this.at(h)} ${h.kind} ${this.label(h)}\n${this.slice(h, 400)}`;
      if (tokens(out + part) > budget * 0.8) continue;
      out += part; covered.add(h.id); shownHelpers++;
    }
    if (shownHelpers) out += "\n";
    const rest = all.slice(i).filter((d) => !covered.has(d.id));
    if (rest.length) {
      let s = "also matching:\n", n = 0;
      for (const d of rest) {
        const l = `  ${this.at(d)} ${d.kind} ${this.label(d)}${d.doc ? ` - ${d.doc.slice(0, 80)}` : ""}\n`;
        if (n > 1 && tokens(out + s + l) > budget) break;
        s += l; n++;
        if (seeds.length && !(query.trim().includes(" ") && idents.length > seeds.length) && n >= 5) break;
      }
      out += s;
    }
    return out.trimEnd();
  }

  private card(d: DefRow, budget: number): string {
    const tight = budget < 500, most = tight ? 4 : 14;
    let out = `## ${this.at(d)} ${d.kind} ${this.label(d)}\n${this.slice(d, budget)}`;
    if (d.kind === "module") {
      const n = this.importers(d);
      return out + (n.length ? `imported by (${n.length}): ${n.slice(0, 12).join(", ")}${n.length > 12 ? ", …" : ""}\n\n` : "\n");
    }
    const uses = this.uses(d), { test, prod } = this.split(uses), conf = this.confidence(d, uses);
    out += uses.length ? `used by ${prod.length} in code, ${test.length} in tests (${conf})\n${this.grouped(prod, tight ? 3 : 8, tight ? 3 : 6)}` : `used by: nothing found (${conf || "none unresolved"})\n`;
    if (test.length) out += `  tests: ${this.testFiles(test, tight ? 1 : 4)}\n`;
    const calls = this.callees(d);
    if (calls.length) out += `calls: ${calls.slice(0, most).map((c) => `${this.label(c)} ${this.at(c)}`).join("; ")}${calls.length > most ? `; … ${calls.length - most} more` : ""}\n`;
    const sub = this.overrides(d, false);
    if (sub.length) out += `overridden by: ${sub.slice(0, 8).map((x) => { const o = this.def(x); return `${o.qual} ${this.at(o)}`; }).join("; ")}${sub.length > 8 ? "; …" : ""}\n`;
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

  impact(symbol: string, depth = 2): string {
    this.reset();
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

const like = (s: string) => s.replace(/[\\%_]/g, "\\$&");
const pairs = <T,>(a: T[]): [T, T][] => a.flatMap((x, i) => a.slice(i + 1).map((y): [T, T] => [x, y]));
