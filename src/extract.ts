// Extraction is a pure function of file content: text in, definitions and reference sites out.
// It never guesses what a name refers to. That is the resolver's job (resolve.ts).
import { Parser, Language, type Node, type Tree, type TreeCursor } from "web-tree-sitter";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { basename, dirname, extname } from "node:path";

export const EXTRACTOR_VERSION = "6";

export type Family = "python" | "ts";
export type Kind = "module" | "function" | "method" | "class" | "interface" | "type" | "enum" | "namespace" | "variable" | "field";
export type Role = "call" | "import" | "extends" | "decorate" | "ref" | "fixture" | "wrap"; // wrap: what a default export is made of, `X` in `export default memo(X)`

export interface Def {
  name: string; qual: string; key: string; kind: Kind;
  start: number; line: number; col: number; end: number; // 0-based lines; start includes decorators
  sig: string; doc: string; parent: number;
  anchors: [number, number][]; // every position a resolver may report for this definition
  fixture: string; // the name pytest knows this fixture by, or empty
}
export interface Site {
  line: number; col: number; name: string; role: Role; src: number;
  bound: boolean; // name was introduced by an import in this file, possibly under an alias
  recv: string;   // for `a.b.name`, the leftmost identifier `a`; "." when the object is not a name (`"x".name`, `f().name`); empty for a bare name
}
export interface Facts { defs: Def[]; sites: Site[]; surface: string; star: boolean; partial: boolean } // partial: the parser gave up on part of the file

interface Lang { family: Family; wasm: string; id: string }
const LANGS: Record<string, Lang> = {
  ".py": { family: "python", wasm: "tree-sitter-python/tree-sitter-python.wasm", id: "python" },
  ".pyi": { family: "python", wasm: "tree-sitter-python/tree-sitter-python.wasm", id: "python" },
  ".ts": { family: "ts", wasm: "tree-sitter-typescript/tree-sitter-typescript.wasm", id: "typescript" },
  ".mts": { family: "ts", wasm: "tree-sitter-typescript/tree-sitter-typescript.wasm", id: "typescript" },
  ".cts": { family: "ts", wasm: "tree-sitter-typescript/tree-sitter-typescript.wasm", id: "typescript" },
  ".tsx": { family: "ts", wasm: "tree-sitter-typescript/tree-sitter-tsx.wasm", id: "typescriptreact" },
  ".js": { family: "ts", wasm: "tree-sitter-typescript/tree-sitter-tsx.wasm", id: "javascript" },
  ".mjs": { family: "ts", wasm: "tree-sitter-typescript/tree-sitter-tsx.wasm", id: "javascript" },
  ".cjs": { family: "ts", wasm: "tree-sitter-typescript/tree-sitter-tsx.wasm", id: "javascript" },
  ".jsx": { family: "ts", wasm: "tree-sitter-typescript/tree-sitter-tsx.wasm", id: "javascriptreact" },
};
export const langOf = (path: string): Lang | undefined => LANGS[extname(path)];

const require = createRequire(import.meta.url);
const parsers = new Map<string, Promise<Parser>>();
let ready: Promise<void> | undefined;
function parserFor(wasm: string): Promise<Parser> {
  let p = parsers.get(wasm);
  if (!p) {
    p = (async () => {
      await (ready ??= Parser.init());
      const parser = new Parser();
      parser.setLanguage(await Language.load(require.resolve(wasm)));
      return parser;
    })();
    parsers.set(wasm, p);
  }
  return p;
}

export const hashText = (s: string | Buffer) => createHash("sha1").update(s).digest("hex");

export function moduleName(path: string): string {
  const stem = basename(path).replace(/(\.d)?\.[^.]+$/, "");
  return stem === "__init__" || stem === "index" ? basename(dirname(path)) || stem : stem;
}

const squash = (s: string, n = 220) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

export async function extract(path: string, text: string): Promise<Facts> {
  const lang = langOf(path)!;
  const parser = await parserFor(lang.wasm);
  const tree = parser.parse(text);
  if (!tree) throw new Error(`parser returned nothing for ${path}`);
  try { return new Walker(path, text, lang.family, tree).run(); }
  finally { tree.delete(); }
}

const RESERVED = new Set("if else for while do switch case return try catch finally throw new delete typeof instanceof in await yield function class const let var import export default with".split(" "));
const PY_RESERVED = new Set("if else for while return try finally in await yield class import with async def elif except lambda pass raise".split(" "));
const PY_PARAM = new Set(["parameters", "lambda_parameters", "typed_parameter", "list_splat_pattern", "dictionary_splat_pattern"]);
const TS_FN = new Set(["function_declaration", "generator_function_declaration", "function_expression", "generator_function", "arrow_function", "method_definition"]);
const TS_NAMED: Record<string, Kind> = {
  function_declaration: "function", generator_function_declaration: "function", function_signature: "function",
  class_declaration: "class", abstract_class_declaration: "class", interface_declaration: "interface",
  type_alias_declaration: "type", enum_declaration: "enum", internal_module: "namespace", module: "namespace",
  method_definition: "method", method_signature: "method", abstract_method_signature: "method",
  public_field_definition: "field", property_signature: "field",
};
const TS_IDENT = new Set(["identifier", "type_identifier", "property_identifier", "private_property_identifier", "shorthand_property_identifier", "shorthand_property_identifier_pattern"]);
const TS_SKIP_PARENT = new Set(["object_pattern", "array_pattern", "rest_pattern", "namespace_import", "type_parameter", "jsx_attribute", "enum_body", "labeled_statement", "index_signature", "type_predicate", "asserts"]);

/**
 * Can this Python body change a type seen from outside it? Only by binding an attribute (`self.x = `,
 * `cls.x = `, whatever the first parameter is called, also inside a tuple or a `for` target) or a global.
 */
function pyLeaks(body: Node): boolean {
  for (const n of body.descendantsOfType(["assignment", "augmented_assignment", "for_statement", "for_in_clause", "as_pattern", "global_statement", "nonlocal_statement"])) {
    if (!n) continue;
    if (n.type.endsWith("_statement") && n.type !== "for_statement") return true;
    const t = n.childForFieldName("left") ?? n.childForFieldName("alias");
    if (t && (t.type === "attribute" || t.descendantsOfType("attribute").length)) return true;
  }
  return false;
}

class Walker {
  private path: string; private text: string; private fam: Family; private tree: Tree; private cur: TreeCursor;
  private defs: Def[] = []; private sites: Site[] = [];
  private byQual = new Map<string, number>(); // qualified name -> latest def index
  private keys = new Set<string>();
  private bound = new Set<string>();
  private types: string[] = []; private fields: (string | null)[] = [];
  private scope: number[] = [0];
  private fnDepth = 0;
  private star = false; // has `from x import *`
  private partial = false;
  private elide: [number, number][] = []; // body ranges that cannot influence types elsewhere

  constructor(path: string, text: string, fam: Family, tree: Tree) {
    this.path = path; this.text = text; this.fam = fam; this.tree = tree; this.cur = tree.walk();
  }

  run(): Facts {
    const root = this.tree.rootNode;
    this.defs.push({
      name: moduleName(this.path), qual: this.path, key: this.path, kind: "module",
      start: 0, line: 0, col: 0, end: root.endPosition.row, sig: this.path,
      doc: this.fam === "python" ? this.docstring(root) : "", parent: -1, anchors: [[0, 0]], fixture: "",
    });
    this.partial = root.hasError;
    this.visit();
    if (this.partial) this.recover(root);
    for (const s of this.sites) s.bound ||= !s.recv && this.bound.has(s.name);
    let surface = "", at = 0;
    for (const [a, b] of this.elide) if (a >= at) { surface += this.text.slice(at, a); at = b; }
    return { defs: this.defs, sites: this.sites, star: this.star, partial: this.partial, surface: hashText(surface + this.text.slice(at)) };
  }

  private visit() {
    const c = this.cur, type = c.nodeType;
    this.types.push(type); this.fields.push(c.currentFieldName);
    let opened = -1, fn = false;
    if (c.nodeIsNamed) {
      if (this.fam === "python") {
        if (type === "identifier") this.pyIdent();
        else if (type === "wildcard_import") this.star = true;
        else if (type === "string" && this.up(1) === "argument_list") this.pyUseFixtures();
        else { opened = this.pyDef(type); fn = type === "function_definition"; }
      } else if (TS_IDENT.has(type)) this.tsIdent(type);
      else {
        if (type === "string") this.tsModuleString();
        opened = this.tsDef(type); fn = TS_FN.has(type);
      }
    }
    if (opened >= 0) this.scope.push(opened);
    if (fn) this.fnDepth++;
    const before = this.sites.length;
    if (type !== "comment" && c.gotoFirstChild()) {
      do this.visit(); while (c.gotoNextSibling());
      c.gotoParent();
    }
    if (type === "decorator" && this.fam === "python") this.decorating.push(...this.sites.slice(before));
    if (fn) this.fnDepth--;
    if (opened >= 0) this.scope.pop();
    this.types.pop(); this.fields.pop();
  }

  private up(n: number) { return this.types[this.types.length - 1 - n]; }
  private field(n = 0) { return this.fields[this.fields.length - 1 - n]; }
  private get here() { return this.scope[this.scope.length - 1]!; }

  /**
   * Where the parser gave up, declarations that start a line are still plain to see. Take those the walk
   * missed, give back to those it cut short the lines they own, and put what it found inside them under
   * them. Members it lost entirely stay unknown, and the file is marked.
   */
  private recover(root: Node) {
    const lines = this.text.split("\n"), py = this.fam === "python", reserved = py ? PY_RESERVED : RESERVED;
    const quoted = new Uint8Array(lines.length + 1); // lines inside a string or a comment are text, not code
    // `bare` is the text with strings, comments and regex literals blanked: brackets in them are not structure.
    const parts: string[] = [];
    let done = 0;
    for (const n of root.descendantsOfType(py ? ["string", "comment"] : ["template_string", "string", "comment", "regex", "jsx_text"])) {
      if (!n) continue;
      if (n.type !== "regex") for (let r = n.startPosition.row + 1; r <= n.endPosition.row; r++) quoted[r] = 1;
      if (py || n.type === "jsx_text" || n.startIndex < done) continue; // nested in one already blanked
      parts.push(this.text.slice(done, n.startIndex), n.startPosition.row === n.endPosition.row ? " ".repeat(n.endIndex - n.startIndex) : this.text.slice(n.startIndex, n.endIndex).replace(/[^\n]/g, " "));
      done = n.endIndex;
    }
    const bare = py ? lines : (parts.push(this.text.slice(done)), parts.join("").split("\n"));
    const re = py ? /^(?:async\s+)?(def|class)\s+([\p{L}_][\p{L}\p{N}_]*)/u
      : /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:const\s+(?=enum\b))?(class|interface|type|enum|function\*?|const|let|var|namespace)\s+([\p{L}_$][\p{L}\p{N}_$]*)/u;
    const found: { line: number; col: number; name: string; kind: Kind }[] = [];
    lines.forEach((l, i) => {
      const m = quoted[i] ? null : re.exec(l);
      if (!m || reserved.has(m[2]!)) return;
      const word = m[1]!.replace("*", ""), fn = /=\s*(async\s+)?(<|\(|function\b)/.test(l.slice(m[0].length));
      const kind: Kind = word === "def" || word === "function" ? "function" : ["const", "let", "var"].includes(word) ? (fn ? "function" : "variable") : word as Kind;
      found.push({ line: i, col: m[0].length - m[2]!.length, name: m[2]!, kind });
    });
    const grown: number[] = [];
    // An overload is a first-column function with the same name as the first-column declaration next to it.
    // A named function expression in the body of a lost `const name = ...` is that declaration's own name too.
    const overloadOf = (f: { line: number; name: string }, i: number, end: number): number => {
      const at = this.byQual.get(f.name), d = at ? this.defs[at]! : undefined;
      if (!d || d.kind !== "function" || d.parent !== 0) return -1;
      const lo = Math.min(f.line, d.line), hi = Math.max(f.line, d.line);
      if (!found.some((o) => o.name === f.name && o.line === d.line)) return !py && d.start > f.line && d.end <= end ? at! : -1;
      for (let k = i - 1; k >= 0 && found[k]!.line > lo; k--) if (found[k]!.name !== f.name) return -1;
      for (let k = i + 1; k < found.length && found[k]!.line < hi; k++) if (found[k]!.name !== f.name) return -1;
      return at!;
    };
    // What the walk recorded, by line: its name line with any column, its other signatures at their column.
    const seenAt = new Map<number, [number, number][]>();
    this.defs.forEach((d, j) => {
      if (!j) return;
      for (const [l, c] of [[d.line, -1], ...d.anchors.filter(([l]) => l !== d.line)] as [number, number][]) { const a = seenAt.get(l); if (a) a.push([j, c]); else seenAt.set(l, [[j, c]]); }
    });
    let errRows: Uint8Array | undefined;
    const lost = (from: number, to: number): boolean => {
      if (!errRows) {
        errRows = new Uint8Array(lines.length + 1);
        for (const n of root.descendantsOfType("ERROR")) if (n) for (let r = n.startPosition.row; r <= n.endPosition.row; r++) errRows[r] = 1;
      }
      for (let r = from; r <= to; r++) if (errRows[r]) return true;
      return false;
    };
    found.forEach((f, i) => {
      // The declaration ends before the next line that starts in the first column with its brackets closed.
      const cap = (found[i + 1]?.line ?? lines.length) - 1;
      let end = f.line, depth = 0;
      for (let r = f.line; r <= cap; r++) {
        const l = lines[r]!;
        if (r > f.line && depth <= 0 && l.trim() && !/^\s/.test(l) && !/^[)\]}>]/.test(l)) break;
        if (!py) for (const ch of bare[r]!) depth += "([{".includes(ch) ? 1 : ")]}".includes(ch) ? -1 : 0;
        if (l.trim()) end = r;
      }
      let at = -1;
      for (const [j, c] of seenAt.get(f.line) ?? []) if ((c < 0 || c === f.col) && this.defs[j]!.name === f.name && (at < 0 || j < at)) at = j;
      if (at >= 0) { // the walk saw it: possibly under a broken neighbour, possibly cut short
        const d = this.defs[at]!, moved = d.parent !== 0 && this.broken.has(d.parent) && !this.closed.has(d.parent);
        if (moved) this.rehome(at, 0);
        // Python ends are read from indentation, which cannot drift. Elsewhere brackets are counted, so grow
        // only what the parser broke, or what it ended right where it lost its way.
        if (end > d.end && (py || this.broken.has(at) || lost(d.end, end))) d.end = end; else if (!moved) return;
      } else if (f.kind === "function" && overloadOf(f, i, end) >= 0) { // one more signature of a function already known: an overload, not a second function
        at = overloadOf(f, i, end);
        const d = this.defs[at]!;
        d.anchors.push([f.line, f.col]);
        this.sites = this.sites.filter((s) => s.line !== f.line || s.col !== f.col);
        if (f.line < d.start) d.start = f.line;
        if (end > d.end) d.end = end; else return;
      } else {
        this.defs.push({ name: f.name, qual: "", key: "", kind: f.kind, start: f.line, line: f.line, col: f.col, end, sig: squash(lines[f.line]!), doc: "", parent: 0, anchors: [[f.line, f.col]], fixture: "" });
        at = this.defs.length - 1;
        this.rehome(at, 0);
        this.sites = this.sites.filter((s) => s.line !== f.line || s.col !== f.col); // a declaration is not a use of itself
      }
      grown.push(at);
    });
    for (const g of grown) {
      const d = this.defs[g]!;
      this.defs.forEach((o, j) => { if (j !== g && o.parent === 0 && o.start > d.start && o.start <= d.end) this.rehome(j, g); });
      for (const s of this.sites) if (s.src === 0 && d.start <= s.line && s.line <= d.end) s.src = g;
    }
    // Parents come before what they hold: that is the order definitions are stored in.
    const order: number[] = [], kids = new Map<number, number[]>();
    this.defs.forEach((d, j) => { if (j) kids.set(d.parent, [...(kids.get(d.parent) ?? []), j]); });
    const put = (j: number) => { order.push(j); for (const c of kids.get(j) ?? []) put(c); };
    put(0);
    const at = new Map(order.map((j, n) => [j, n]));
    this.defs = order.map((j) => this.defs[j]!);
    for (const d of this.defs) if (d.parent >= 0) d.parent = at.get(d.parent)!;
    for (const s of this.sites) s.src = at.get(s.src)!;
    for (const [q, j] of this.byQual) this.byQual.set(q, at.get(j)!);
  }

  /** Put a definition, and what it holds, under another parent. */
  private broken = new Set<number>(); // definitions whose own text the parser could not read whole
  private closed = new Set<number>(); // those of them that still end in their own closing brace: what they hold is theirs
  private mark(i: number, span: Node) {
    this.broken.add(i);
    let n: Node | null = span;
    while (n && n.childCount) n = n.lastChild;
    if (this.fam !== "python" && n && n.type === "}" && !n.isMissing) this.closed.add(i); else this.closed.delete(i);
  }
  private rehome(i: number, parent: number) {
    const d = this.defs[i]!, p = this.defs[parent]!;
    d.parent = parent;
    const name = (j: number, qual: string) => {
      const o = this.defs[j]!;
      if (this.byQual.get(o.qual) === j) this.byQual.delete(o.qual);
      this.keys.delete(o["key"]);
      let k = `${this.path}#${qual}`;
      for (let n = 2; this.keys.has(k); n++) k = `${this.path}#${qual}~${n}`;
      this.keys.add(k);
      Object.assign(o, { qual, key: k });
      this.byQual.set(qual, j);
      this.defs.forEach((c, m) => { if (c.parent === j) name(m, `${qual}.${c.name}`); });
    };
    name(i, p.kind === "module" ? d.name : `${p.qual}.${d.name}`);
  }

  private addDef(kind: Kind, nameNode: Node, span: Node, sig: string, doc: string, mergeWithPrevious = false, fixture = ""): number {
    const parent = this.here, p = this.defs[parent]!;
    const name = nameNode.text;
    if (this.partial && p.kind === "module" && (this.fam === "python" ? PY_RESERVED : RESERVED).has(name)) return -1; // debris of a failed parse, not a definition
    const qual = p.kind === "module" ? name : `${p.qual}.${name}`;
    const pos = nameNode.startPosition;
    const prev = this.byQual.get(qual);
    if (prev !== undefined && mergeWithPrevious) {
      const d = this.defs[prev]!;
      d.anchors.push([pos.row, pos.column]);
      Object.assign(d, { line: pos.row, col: pos.column, end: span.endPosition.row, sig });
      if (doc) d.doc = doc;
      if (span.hasError) this.mark(prev, span);
      return prev;
    }
    let key = `${this.path}#${qual}`;
    for (let n = 2; this.keys.has(key); n++) key = `${this.path}#${qual}~${n}`;
    this.keys.add(key);
    this.defs.push({
      name, qual, key, kind, start: span.startPosition.row, line: pos.row, col: pos.column, end: span.endPosition.row,
      sig: squash(sig), doc: squash(doc, 160), parent, anchors: [[pos.row, pos.column]], fixture,
    });
    this.byQual.set(qual, this.defs.length - 1);
    if (span.hasError) this.mark(this.defs.length - 1, span);
    return this.defs.length - 1;
  }

  private addSite(name: string, role: Role, line: number, col: number, bound = false, recv = "") {
    this.sites.push({ line, col, name, role, src: this.here, bound, recv });
  }

  /** Leftmost identifier of the member chain the cursor is in. */
  private receiver(): string {
    let n: Node | null = this.cur.currentNode.parent;
    while (n && n.type !== "identifier" && n.type !== "super")
      n = n.childForFieldName("object") ?? n.childForFieldName("function") ?? n.childForFieldName("module") ?? n.childForFieldName("value");
    return n?.text ?? "";
  }

  // ---- Python ----------------------------------------------------------------------------------
  private docstring(body: Node | null): string {
    const s = body?.firstNamedChild;
    const str = s?.type === "expression_statement" ? s.firstNamedChild : null;
    return str?.type === "string" ? str.text.replace(/^\w*("""|'''|"|')|("""|'''|"|')$/g, "").trim().split(/\n\s*\n/)[0]! : "";
  }

  private overloads = new Set<string>();
  private decorating: Site[] = [];
  private pyDef(type: string): number {
    if (type === "function_definition" || type === "class_definition") {
      const n = this.cur.currentNode, name = n.childForFieldName("name");
      if (!name) return -1;
      const body = n.childForFieldName("body");
      const span = this.up(1) === "decorated_definition" ? n.parent! : n;
      const decorators = span.id === n.id ? "" : this.text.slice(span.startIndex, n.startIndex);
      const sig = this.text.slice(n.startIndex, body?.startIndex ?? n.endIndex).replace(/:\s*(#.*)?\s*$/, "");
      const isClass = type === "class_definition";
      const kind: Kind = isClass ? "class" : this.defs[this.here]!.kind === "class" ? "method" : "function";
      if (!isClass && body && n.childForFieldName("return_type") && !pyLeaks(body))
        this.elide.push([body.startIndex, body.endIndex]);
      const p = this.defs[this.here]!, q = p.kind === "module" ? name.text : `${p.qual}.${name.text}`;
      const id = this.addDef(kind, name, span, sig, this.docstring(body), this.overloads.has(q),
        /@(\w+\.)?fixture\b/.test(decorators) ? /@(?:\w+\.)?fixture\([^)]*\bname\s*=\s*["'](\w+)["']/.exec(decorators)?.[1] ?? name.text : "");
      // A decorator acts on the definition below it, not on the scope around it.
      for (const s of this.decorating) s.src = id;
      this.decorating = [];
      if (/@(\w+\.)*overload\b/.test(decorators)) this.overloads.add(q); else this.overloads.delete(q);
      return id;
    }
    if (type === "assignment" && this.fnDepth === 0) {
      const n = this.cur.currentNode, left = n.childForFieldName("left");
      if (left?.type !== "identifier") return -1;
      const p = this.defs[this.here]!;
      if (p.kind !== "module" && p.kind !== "class") return -1;
      const q = p.kind === "module" ? left.text : `${p.qual}.${left.text}`;
      const prev = this.byQual.get(q);
      if (prev !== undefined) { // a later rebinding of the same name
        this.defs[prev]!.anchors.push([left.startPosition.row, left.startPosition.column]);
        return prev;
      }
      return this.addDef(p.kind === "class" ? "field" : "variable", left, n, n.text.split("\n")[0]!, "");
    }
    if (type === "type_alias_statement") {
      const left = this.cur.currentNode.namedChild(0)?.descendantsOfType("identifier")[0];
      return left ? this.addDef("type", left, this.cur.currentNode, this.cur.currentNode.text, "") : -1;
    }
    return -1;
  }

  private pyIdent() {
    const p = this.up(1), f = this.field(), gp = this.up(2);
    const at = this.cur.startPosition, name = this.cur.nodeText;
    if (f === "name" && (p === "function_definition" || p === "class_definition" || p === "keyword_argument" || p === "default_parameter" || p === "typed_default_parameter")) {
      if (p.endsWith("default_parameter")) this.pyFixtureParam(name, at.row, at.column);
      return;
    }
    if (PY_PARAM.has(p!)) return this.pyFixtureParam(name, at.row, at.column);
    if (p === "global_statement" || p === "nonlocal_statement") return;
    if (p === "assignment" && f === "left") return;
    if (p === "aliased_import" && f === "alias") { this.bound.add(name); return this.addSite(name, "import", at.row, at.column, true, this.cur.currentNode.parent?.childForFieldName("name")?.text.split(".").pop() ?? ""); } // `np` in `import numpy as np` is what the file uses
    if (p === "dotted_name" && /^(import_statement|import_from_statement|aliased_import|relative_import|future_import_statement)$/.test(gp!)) {
      if (gp !== "aliased_import" && this.field(1) === "name") this.bound.add(name);
      return this.addSite(name, "import", at.row, at.column, true);
    }
    // Climb out of `a.b.NAME` and, for base classes, `NAME[T]`.
    let i = 0;
    if (p === "attribute" && f === "attribute") i = 1;
    let role: Role = "ref";
    const outer = this.up(i + 1), of = this.field(i);
    if (outer === "call" && of === "function") role = "call";
    else if (outer === "decorator") role = "decorate";
    else {
      const j = outer === "subscript" && of === "value" ? i + 1 : i;
      if (this.up(j + 1) === "argument_list" && this.field(j + 1) === "superclasses") role = "extends";
    }
    this.addSite(name, role, at.row, at.column, false, p === "attribute" && f === "attribute" ? this.receiver() || "." : "");
  }

  private pyUseFixtures() {
    const call = this.cur.currentNode.parent?.parent;
    if (!call?.childForFieldName("function")?.text.endsWith("usefixtures")) return;
    const at = this.cur.startPosition, name = this.cur.nodeText.replace(/^\w*["']+|["']+$/g, "");
    this.addSite(name, "fixture", at.row, at.column + 1);
  }

  /** pytest passes fixtures by parameter name. No type checker sees that edge, but the rule is deterministic. */
  private pyFixtureParam(name: string, line: number, col: number) {
    const d = this.defs[this.here]!;
    if (this.types.includes("lambda") || name === "self" || name === "cls") return;
    if (d.fixture || /^test/.test(d.name)) this.addSite(name, "fixture", line, col);
  }

  // ---- TypeScript and JavaScript -----------------------------------------------------------------
  private comment(n: Node): string {
    let at: Node = n;
    while (at.parent && (at.parent.type === "export_statement" || at.parent.type === "lexical_declaration")) at = at.parent;
    const c = at.previousSibling;
    if (c?.type !== "comment" || at.startPosition.row - c.endPosition.row > 1) return "";
    return c.text.replace(/^\/\*+|\*+\/$|^\/\/+/g, "").split("\n").map((l) => l.replace(/^\s*\*\s?/, "").trim())
      .filter((l) => l && !l.startsWith("@")).join(" ");
  }

  /** `export default memo(Canvas)`: a definition without a name, which the checker reports where the statement starts. */
  private tsDefault(n: Node, value: Node | null, name: Node | null): number {
    if (!value || !name || value.type === "identifier" || (value.type.endsWith("_declaration") && value.childForFieldName("name"))) return -1;
    const kind: Kind = TS_FN.has(value.type) ? "function" : value.type.includes("class") ? "class" : "variable", body = kind === "variable" ? null : value.childForFieldName("body");
    const id = this.addDef(kind, name, n, this.text.slice(n.startIndex, body?.startIndex ?? n.endIndex), this.comment(n));
    if (id >= 0) this.defs[id]!.anchors.push([n.startPosition.row, n.startPosition.column], [value.startPosition.row, value.startPosition.column]);
    return id;
  }

  /** Is the identifier under the cursor what the default export wraps, or an argument of its outermost calls? */
  private wrapped(): boolean {
    let i = 1;
    for (;;) {
      while (/^(parenthesized|as|satisfies|non_null|await)_expression$|^type_assertion$/.test(this.up(i) ?? "")) i++;
      if (this.up(i) !== "arguments" || this.up(i + 1) !== "call_expression") break;
      i += 2;
    }
    if (this.field(i - 1) === "function") return false;
    if (this.up(i) === "export_statement") return this.field(i - 1) === "value";
    return i > 1 && this.up(i) === "assignment_expression" && this.field(i - 1) === "right" && this.defs[this.here]!.name === "exports";
  }

  private tsDef(type: string): number {
    if (type === "import_statement") return this.tsImport(), -1;
    if (type === "export_statement") {
      const n = this.cur.currentNode, word = n.children.find((c) => c?.type === "default") ?? null;
      return word ? this.tsDefault(n, n.childForFieldName("value") ?? n.childForFieldName("declaration"), word) : -1;
    }
    const kind = TS_NAMED[type];
    if (kind) {
      const n = this.cur.currentNode, name = n.childForFieldName("name");
      if (!name || name.type === "computed_property_name" || name.type === "string" || name.type === "number") return -1;
      const body = n.childForFieldName("body");
      if (body && TS_FN.has(type) && n.childForFieldName("return_type") && name.text !== "constructor")
        this.elide.push([body.startIndex, body.endIndex]);
      const p = this.defs[this.here]!, q = p.kind === "module" ? name.text : `${p.qual}.${name.text}`;
      const merge = this.overloads.has(q);
      if (type === "function_signature" || (type === "method_signature" && p.kind === "class")) this.overloads.add(q);
      else this.overloads.delete(q);
      const value = kind === "field" ? n.childForFieldName("value") : null;
      const k = value && TS_FN.has(value.type) ? "method" : kind;
      const cut = body ?? value?.childForFieldName("body");
      const id = this.addDef(k, name, n, this.text.slice(n.startIndex, cut?.startIndex ?? n.endIndex), this.comment(n), merge);
      // For a call of `name = () => {}` the checker reports the function, not the name.
      if (id >= 0 && value && TS_FN.has(value.type) && value.childForFieldName("parameter")?.startIndex !== value.startIndex)
        this.defs[id]!.anchors.push([value.startPosition.row, value.startPosition.column]);
      return id;
    }
    if (type === "assignment_expression") { // exports.name = function, Class.prototype.name = function
      const n = this.cur.currentNode, left = n.childForFieldName("left"), right = n.childForFieldName("right");
      const name = left?.type === "member_expression" ? left.childForFieldName("property") : null;
      if (left?.text === "module.exports" && right?.type === "call_expression" && right.childForFieldName("function")?.text !== "require" && this.here === 0) return this.tsDefault(n, right, name);
      if (!name || !right || !(TS_FN.has(right.type) || right.type === "class") || !/^(module\.)?exports\.|\.prototype\./.test(left!.text)) return -1;
      return this.addDef(right.type === "class" ? "class" : /\.prototype\./.test(left!.text) ? "method" : "function", name, n, this.text.slice(n.startIndex, right.childForFieldName("body")?.startIndex ?? n.endIndex), this.comment(n.parent ?? n));
    }
    if (type === "variable_declarator" || type === "pair") {
      const n = this.cur.currentNode, isPair = type === "pair";
      const name = n.childForFieldName(isPair ? "key" : "name"), value = n.childForFieldName("value");
      if (!name || (name.type !== "identifier" && name.type !== "property_identifier")) return -1;
      const fn = value && TS_FN.has(value.type);
      // `{ Row: RowStack }` in a top-level object: whoever says Stack.Row reaches this line, and from here RowStack.
      const entry = isPair && !fn && this.fnDepth === 0 && value?.type === "identifier" && this.up(1) === "object" && /^(export_statement|variable_declarator|assignment_expression|(as|satisfies)_expression)$/.test(this.up(2) ?? "");
      if (isPair ? !entry && (!fn || this.here === 0) : !fn && this.fnDepth > 0) return -1;
      const body = fn ? value.childForFieldName("body") : null;
      if (fn && body && value.childForFieldName("return_type")) this.elide.push([body.startIndex, body.endIndex]);
      const sig = this.text.slice(n.startIndex, body?.startIndex ?? n.endIndex);
      return this.addDef(entry ? "field" : isPair ? "method" : fn ? "function" : value?.type === "class" ? "class" : "variable", name, n, sig, this.comment(n));
    }
    return -1;
  }

  private tsImport() {
    for (const id of this.cur.currentNode.descendantsOfType("identifier")) {
      const p = id.parent!;
      if (p.type !== "import_specifier" || !p.childForFieldName("alias") || p.childForFieldName("alias")!.id === id.id) this.bound.add(id.text);
    }
  }

  private tsModuleString() {
    const p = this.up(1);
    let ok = (p === "import_statement" || p === "export_statement") && this.field() === "source";
    if (!ok && p === "arguments") {
      const fn = this.cur.currentNode.parent?.parent?.childForFieldName("function");
      ok = fn?.type === "import" || fn?.text === "require";
    }
    if (!ok) return;
    const at = this.cur.startPosition, spec = this.cur.nodeText.slice(1, -1);
    this.addSite(moduleName(spec.replace(/^\.\/?$/, "index")), "import", at.row, at.column + 1, true);
  }

  private tsIdent(type: string) {
    const p = this.up(1)!, f = this.field();
    if (p === "namespace_import" || (f === "alias" && p === "import_specifier")) { // the name the file uses for what it imported
      const at = this.cur.startPosition;
      // An alias remembers what it stands for; `*` stands for the whole module.
      return this.addSite(this.cur.nodeText, "import", at.row, at.column, true, p === "namespace_import" ? "*" : this.cur.currentNode.parent?.childForFieldName("name")?.text ?? "");
    }
    if (TS_SKIP_PARENT.has(p) && type !== "shorthand_property_identifier_pattern") return;
    if (f === "name" && (TS_NAMED[p] || p === "variable_declarator" || p === "class" || p === "function_expression" || p === "enum_assignment")) return;
    if (f === "key" && p === "pair") return;
    if (f === "pattern" || f === "parameter") return;
    if (f === "alias" && (p === "import_specifier" || p === "export_specifier")) return;
    if (p === "object_assignment_pattern" && f === "left") return;
    if ((p === "assignment_pattern" && f === "left") || (p === "for_in_statement" && f === "left")) return;
    const at = this.cur.startPosition, name = this.cur.nodeText;
    if (p === "import_specifier" || p === "export_specifier" || p === "import_clause") return this.addSite(name, "import", at.row, at.column, true);
    let i = 0;
    if ((p === "member_expression" && f === "property") || (p === "nested_type_identifier" && f === "name") || (p === "nested_identifier" && f === "property")) i = 1;
    const outer = this.up(i + 1)!, of = this.field(i);
    let role: Role = "ref";
    if (type.startsWith("shorthand")) role = "ref";
    else if (type === "identifier" && this.wrapped()) role = "wrap";
    else if ((outer === "call_expression" && of === "function") || (outer === "new_expression" && of === "constructor")) role = "call";
    else if ((outer === "jsx_opening_element" || outer === "jsx_self_closing_element") && of === "name") role = "call";
    else if (outer === "decorator") role = "decorate";
    else {
      const j = outer === "generic_type" && of === "name" ? i + 1 : i;
      if (/^(extends_clause|implements_clause|extends_type_clause|class_heritage)$/.test(this.up(j + 1)!)) role = "extends";
    }
    this.addSite(name, role, at.row, at.column, false, i ? this.receiver() || "." : "");
  }
}
