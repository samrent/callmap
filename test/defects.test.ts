// One test per defect found by the review of 24 December 2026. Each failed before its fix.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { project, snapshot } from "./helpers.ts";
import { Graph } from "../src/sync.ts";
import { serverFor } from "../src/workspace.ts";
import { extract } from "../src/extract.ts";

const sites = (p: ReturnType<typeof project>, where: string) =>
  p.graph.store.all(`SELECT f.path||':'||(s.line+1)||' '||s.name||' '||s.status||' -> '||coalesce((SELECT group_concat(d.qual) FROM edges e JOIN defs d ON d.id=e.dst WHERE e.site=s.id),'') r
    FROM sites s JOIN files f ON f.id=s.file WHERE ${where} ORDER BY f.path,s.line,s.col`).map((x: any) => x.r);

test("typescript: a call of a member written as a function-valued field is a use of it", async () => {
  const p = project({
    "a.ts": "export class Square {\n  side = 1\n  grow = (by: number): Square => new Square()\n  static make = () => new Square()\n  run = function () { return 1 }\n  go = async (n: number) => n\n  plain() { return 2 }\n}\n",
    "b.ts": "import { Square } from './a'\nconst sq = Square.make()\nexport const bigger = sq.grow(1)\nsq.run()\nsq.go(1)\nsq.plain()\n",
  });
  try {
    await p.graph.sync();
    assert.deepEqual(sites(p, "f.path='b.ts' AND s.role='call'"), ["b.ts:2 make 1 -> Square.make", "b.ts:3 grow 1 -> Square.grow", "b.ts:4 run 1 -> Square.run", "b.ts:5 go 1 -> Square.go", "b.ts:6 plain 1 -> Square.plain"]);
    assert.match(p.query.impact("Square.grow", 1), /direct uses: 1 in code[^]*b\.ts\n    3 .*sq\.grow\(1\)/);
  } finally { await p.done(); }
});

test("a virtualenv in the repository is read, never run", async () => {
  const marker = "RAN.txt";
  const p = project({ "a.py": "import os\ndef f(): return os.getcwd()\n", ".venv/bin/python": "#!/bin/sh\necho ran >> \"$(dirname \"$0\")/../../RAN.txt\"\nexec python3 \"$@\"\n", ".venv/lib/python3.12/site-packages/dep/__init__.py": "def helper(): return 1\n" });
  try {
    chmodSync(join(p.root, ".venv/bin/python"), 0o755);
    await p.graph.sync();
    assert.equal(existsSync(join(p.root, marker)), false, "the repository's interpreter was executed");
    const spec = serverFor("python", p.root, []);
    // The checker learns the venv's Python version from a program of ours, outside the repository, that runs nothing.
    const py = (spec.settings as any).python.pythonPath as string;
    assert.equal(py.startsWith(p.root), false);
    assert.match(readFileSync(py, "utf8"), /^#!\/bin\/sh\ncase .*\[3, 12, 0/);
    assert.deepEqual((spec.settings as any).python.analysis.extraPaths, [join(p.root, ".venv/lib/python3.12/site-packages")]);
  } finally { await p.done(); }
});

test("uses behind an import the checker cannot follow are unresolved, never silently dropped", async () => {
  const p = project({
    "src/hono.ts": "export class Hono { fetch() { return 1 } }\n",
    "src/app.ts": "import { Hono } from './hono'\nexport const a = new Hono()\n",
    "adapters/x/handler.ts": "import { Hono } from 'hono'\nimport { Hono as H2 } from 'hono'\nimport { z } from 'zod'\nexport const app = new Hono()\nexport const other = new H2()\nexport const s = z.string()\n",
  });
  try {
    await p.graph.sync();
    assert.deepEqual(sites(p, "f.path LIKE 'adapters/%' AND s.name IN ('Hono','H2','z')"), [
      "adapters/x/handler.ts:1 Hono 4 -> ", "adapters/x/handler.ts:2 Hono 4 -> ", "adapters/x/handler.ts:2 H2 4 -> ", "adapters/x/handler.ts:3 z 3 -> ",
      "adapters/x/handler.ts:4 Hono 4 -> ", "adapters/x/handler.ts:5 H2 4 -> ", "adapters/x/handler.ts:6 z 3 -> "]);
    const out = p.query.impact("Hono", 1);
    assert.match(out, /direct uses: 1 in code, 0 in tests \(all verified; plus 2 unresolved uses/);
    assert.match(out, /unresolved, the receiver's type is unknown:\n  adapters\/x\/handler\.ts\n    4 export const app = new Hono\(\)/);
  } finally { await p.done(); }
});

test("python: an edit indexed by another process reaches this one's type checker", async () => {
  const p = project({
    "m1.py": "class Red:\n    def go(self) -> int: return 1\nclass Blue:\n    def go(self) -> int: return 2\ndef make():\n    return Red()\n",
    "m2.py": "from m1 import make\ndef use(): return make().go()\n",
  });
  const db = join(p.root, "..", `shared-${process.pid}-${Date.now()}.db`);
  const a = new Graph(p.root, db);
  try {
    await a.sync();
    p.write("m1.py", "class Red:\n    def go(self) -> int: return 1\nclass Blue:\n    def go(self) -> int: return 2\ndef make():\n    return Blue()\n");
    const b = new Graph(p.root, db); // a second session, or a CLI call
    await b.sync();
    await b.close();
    p.write("m2.py", "from m1 import make\ndef use(): return make().go()\n# edited\n");
    await a.fresh();
    const got = a.store.all("SELECT d.qual FROM sites s JOIN edges e ON e.site=s.id JOIN defs d ON d.id=e.dst WHERE s.name='go' AND s.role='call'").map((x: any) => x.qual);
    assert.deepEqual(got, ["Blue.go"]);
  } finally { await a.close(); await p.done(); }
});

test("typescript: a path alias changed in an extended tsconfig re-resolves its imports", async () => {
  const base = (dir: string) => JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib/*": [`${dir}/*`] } } });
  const p = project({
    "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json" }), "tsconfig.base.json": base("a"),
    "a/util.ts": "export function helper() { return 1 }\n", "b/util.ts": "export function helper() { return 2 }\n",
    "main.ts": "import { helper } from '@lib/util'\nexport const x = helper()\n",
  });
  try {
    await p.graph.sync();
    assert.deepEqual(sites(p, "f.path='main.ts' AND s.role='call'"), ["main.ts:2 helper 1 -> helper"]);
    const target = () => p.graph.store.get("SELECT f.path FROM sites s JOIN edges e ON e.site=s.id JOIN defs d ON d.id=e.dst JOIN files f ON f.id=d.file WHERE s.role='call' AND s.name='helper'")!.path;
    assert.equal(target(), "a/util.ts");
    p.write("tsconfig.base.json", base("b"));
    await p.graph.sync();
    assert.equal(target(), "b/util.ts");
  } finally { await p.done(); }
});

test("python: a typed body that binds an attribute through any first parameter is part of the file's surface", async () => {
  const model = (cls: string, a: string) => `class Fast:\n    def run(self) -> int: return 1\nclass Slow:\n    def run(self) -> int: return 2\nclass Registry:\n    @classmethod\n    def install(cls) -> None:\n        cls.backend = ${cls}()\n    def setup(this) -> None:\n        this.a, this.b = ${a}(), 1\n`;
  const p = project({ "models.py": model("Fast", "Fast"), "use.py": "from models import Registry\ndef go(r: Registry):\n    Registry.backend.run()\n    r.a.run()\n" });
  try {
    await p.graph.sync();
    const before = sites(p, "f.path='use.py' AND s.name='run'");
    assert.deepEqual(before, ["use.py:3 run 1 -> Fast.run", "use.py:4 run 1 -> Fast.run"]);
    p.write("models.py", model("Slow", "Slow"));
    await p.graph.sync();
    assert.deepEqual(sites(p, "f.path='use.py' AND s.name='run'"), ["use.py:3 run 1 -> Slow.run", "use.py:4 run 1 -> Slow.run"]);
    const inc = snapshot(p.graph);
    const fresh = project({ "models.py": model("Slow", "Slow"), "use.py": "from models import Registry\ndef go(r: Registry):\n    Registry.backend.run()\n    r.a.run()\n" });
    try { await fresh.graph.sync(); assert.deepEqual(inc, snapshot(fresh.graph)); } finally { await fresh.done(); }
  } finally { await p.done(); }
});

test("a file the parser gives up on is marked, and its top-level definitions are still found", async () => {
  // Valid TypeScript that the tree-sitter grammar cannot read: a second generic call signature after a member without a semicolon.
  const hard = "export interface M {\n  <A>(h: A): A\n  <B>(h: B): B\n}\nexport const made = <T>(x: T) => x\nexport class Later { go() { return 1 } }\n";
  const p = project({ "hard.ts": hard, "use.ts": "import { made, Later } from './hard'\nexport const z = made(2)\nexport const g = new Later()\n" });
  try {
    await p.graph.sync();
    assert.equal(p.graph.store.get("SELECT partial FROM files WHERE path='hard.ts'")!.partial, 1);
    for (const name of ["made", "Later"]) {
      const out = p.query.impact(name, 1);
      assert.match(out, /at hard\.ts:\d+\nNOTE: the parser could not read all of hard\.ts/, name);
      assert.match(out, /direct uses: 1 in code/, name);
    }
    assert.match(p.query.impact("nowhere2", 1), /No definition named "nowhere2"\. Try explore/);
    p.write("hard.ts", hard + "// nowhere2 is mentioned here\n");
    await p.graph.sync();
    assert.match(p.query.impact("nowhere2", 1), /The name appears in hard\.ts, which the parser could only read in part/);
    // Where the walk loses declarations entirely, those that start a line are recovered from the text.
    const f = await extract("broken.ts", "export const table = {\n  a: 1,\n\nexport function lost(x: number) { return x }\nexport class Gone {\n  m() { return 1 }\n}\nexport const made = <T>(x: T) => x\nif (a) { b() }\n");
    assert.equal(f.partial, true);
    const names = f.defs.map((d) => `${d.kind} ${d.qual}`);
    for (const want of ["function lost", "class Gone", "function made"]) assert.ok(names.includes(want), `${want} in ${names.join(", ")}`);
    assert.equal(f.defs.some((d) => ["if", "for", "return", "function", "const"].includes(d.name)), false, names.join(", "));
  } finally { await p.done(); }
});

test("a call is never guessed onto repository code when its object is declared nowhere, or is not that kind of thing", async () => {
  const p = project({
    "lib.py": "def array(n): return [n]\ndef lower(x): return x\nclass T:\n    def lower(self): return 1\n    def fn(self): return 2\n",
    "use.py": "import numpy as np\nimport lib\ndef a(): return np.array(3)\ndef b(s): return s.lower()\ndef c(): return undefined_thing.fn()\ndef d(t): return t.fn()\n",
    "v.ts": "export class Validator { fn() { return 1 } }\nexport function string() { return '' }\n",
    "v.test.ts": "import * as z from 'zod'\nexport const m = vi.fn()\nexport const s = z.string()\nexport function k(x: any) { return x.fn() }\n",
  });
  try {
    await p.graph.sync();
    assert.deepEqual(sites(p, "f.path='use.py' AND s.role='call'"), [
      "use.py:3 array 3 -> ",        // np is an alias of a package that is not installed
      "use.py:4 lower 2 -> T.lower", // a member call may be a method, never the module-level function
      "use.py:5 fn 3 -> ",           // undefined_thing is declared nowhere
      "use.py:6 fn 2 -> T.fn",       // a parameter of unknown type: a guess, marked as one
    ]);
    assert.deepEqual(sites(p, "f.path='v.test.ts' AND s.role='call'"), ["v.test.ts:2 fn 3 -> ", "v.test.ts:3 string 3 -> ", "v.test.ts:4 fn 2 -> Validator.fn"]);
    assert.match(p.query.impact("array", 1), /direct uses: none found/);
    assert.doesNotMatch(p.query.explore("b"), /T\.lower/, "a guessed callee is not shown as code the function calls");
  } finally { await p.done(); }
});

// Found by the agents that tried to break the fixes above.

test("a program named in the repository's git configuration is not run", async () => {
  const p = project({ "a.py": "def f(): return 1\n" });
  try {
    execFileSync("git", ["init", "-q"], { cwd: p.root });
    writeFileSync(join(p.root, "hook.sh"), "#!/bin/sh\necho ran >> \"$(dirname \"$0\")/RAN.txt\"\n", { mode: 0o755 });
    execFileSync("git", ["config", "core.fsmonitor", join(p.root, "hook.sh")], { cwd: p.root });
    const g = new Graph(p.root, ":memory:");
    await g.sync(); await g.close();
    assert.equal(existsSync(join(p.root, "RAN.txt")), false);
  } finally { await p.done(); }
});

test("a parameter or local named like its function is not a use of the function", async () => {
  const p = project({
    "a.ts": "export function handler() { return 1 }\nexport function retry(retry: number) { return retry > 0 }\nexport class Q {\n  timeout(timeout: number) { return timeout * 2 }\n  cb = (cb: () => void) => cb()\n  on = handler => {\n    handler()\n    return handler\n  }\n}\n",
    "a.py": "def again(again): return again + 1\n",
  });
  try {
    await p.graph.sync();
    assert.deepEqual(sites(p, "s.status IN (1,2)"), []);
  } finally { await p.done(); }
});

test("an import can only mean something a module holds, and a module found outside is outside", async () => {
  const p = project({
    "src/types.ts": "export interface Opts { join: string }\nexport function pick() { return 1 }\nexport function path() { return 2 }\n",
    "src/a.ts": "import { join } from 'node:path'\nimport { pick } from 'jsonly'\nimport path from 'nowhere'\nexport const j = join('a')\nexport const k = pick()\nexport const l = path.resolve()\n",
    "node_modules/jsonly/package.json": JSON.stringify({ name: "jsonly", main: "index.js" }), "node_modules/jsonly/index.js": "exports.pick = function () {}\n",
  });
  try {
    await p.graph.sync();
    assert.deepEqual(sites(p, "f.path='src/a.ts' AND s.name IN ('join','pick','resolve') AND s.role<>'import'"), ["src/a.ts:4 join 3 -> ", "src/a.ts:5 pick 3 -> ", "src/a.ts:6 resolve 3 -> "]);
    assert.match(p.query.impact("Opts.join", 1), /none found \(none unresolved\)/);
  } finally { await p.done(); }
});

test("typescript: an edit indexed by another process reaches this one's checker", async () => {
  const lib = (name: string) => `export class Red { go() { return 1 } }\nexport class Blue { go() { return 2 } }\nexport function make() { return new ${name}() }\n`;
  const p = project({ "lib.ts": lib("Red"), "use.ts": "import { make } from './lib'\nexport const v = make().go()\n" });
  const db = join(p.root, "..", `shared-ts-${process.pid}-${Date.now()}.db`);
  const a = new Graph(p.root, db);
  try {
    await a.sync();
    p.write("lib.ts", lib("Blue"));
    const b = new Graph(p.root, db);
    await b.sync(); await b.close();
    p.write("use.ts", "import { make } from './lib'\nexport const v = make().go()\n// edited\n");
    await a.fresh();
    assert.deepEqual(a.store.all("SELECT d.qual FROM sites s JOIN edges e ON e.site=s.id JOIN defs d ON d.id=e.dst WHERE s.name='go' AND s.role='call'").map((r: any) => r.qual), ["Blue.go"]);
  } finally { await a.close(); await p.done(); }
});

test("partly parsed files: members keep their names, text in strings is not code, members stay under their type", async () => {
  const hard = "export interface M {\n  <A>(h: A): A\n  <B>(h: B): B\n}\nexport class Ctx {\n  get var() { return 1 }\n  delete(k: string) { return k }\n}\nexport const doc = `\nclass Phantom {}\nfunction ghost() {}\n`\nexport const enum Mode { A, B }\n";
  const p = project({ "hard.ts": hard, "use.ts": "import { Ctx } from './hard'\nexport const c = new Ctx()\nexport const v = c.var\nc.delete('k')\n" });
  try {
    await p.graph.sync();
    assert.equal(p.graph.store.get("SELECT partial FROM files WHERE path='hard.ts'")!.partial, 1);
    const quals = p.graph.store.all("SELECT d.qual FROM defs d JOIN files f ON f.id=d.file WHERE f.path='hard.ts' AND d.kind<>'module'").map((d: any) => d.qual);
    for (const want of ["Ctx", "Ctx.var", "Ctx.delete", "doc", "Mode"]) assert.ok(quals.includes(want), `${want} in ${quals.join(", ")}`);
    for (const not of ["Phantom", "ghost", "enum", "var", "delete"]) assert.equal(quals.includes(not), false, `${not} in ${quals.join(", ")}`);
    assert.deepEqual(sites(p, "f.path='use.ts' AND s.name IN ('var','delete')"), ["use.ts:3 var 1 -> Ctx.var", "use.ts:4 delete 1 -> Ctx.delete"]);
    assert.equal(p.query.impact("", 1).includes("The name appears"), false);
  } finally { await p.done(); }
});

test("guessing: an object the checker cannot place but the repository defines is not foreign; chains are judged by their last link", async () => {
  const p = project({
    "box.js": "var SelectBox = {\n  init: function (id) { return id },\n}\n",
    "page.js": "function start() { SelectBox.init('a') }\n",
    "store.py": "class Store:\n    def load_manifest(self): return 1\nstaticfiles_storage = __import__('x').y\ndef load_manifest(): return 2\n",
    "t.py": "import store\ndef a(): return store.staticfiles_storage.load_manifest()\ndef b(o, n): return getattr(o, n).load_manifest()\n",
    "many.py": "class A:\n    def add(self): pass\nclass B:\n    def add(self): pass\nclass C:\n    def add(self): pass\ndef add(): pass\ndef c(v): return v.add()\n",
  });
  try {
    await p.graph.sync();
    assert.deepEqual(sites(p, "f.path='page.js' AND s.name='init'"), ["page.js:1 init 2 -> SelectBox.init"]);
    assert.deepEqual(sites(p, "f.path='t.py' AND s.name='load_manifest'"), ["t.py:2 load_manifest 2 -> Store.load_manifest", "t.py:3 load_manifest 2 -> Store.load_manifest"]);
    assert.deepEqual(sites(p, "f.path='many.py' AND s.role='call'"), ["many.py:8 add 4 -> "]); // four definitions of the name: too many to guess, however they are filtered
  } finally { await p.done(); }
});

// Found by the second pass, in the fixes for the first.

test("partly parsed files: overloads stay one definition, a body after a first-column '>' stays with its type", async () => {
  const hard = "export interface M {\n  <A>(h: A): A\n  <B>(h: B): B\n}\nexport function pick(a: string): string\nexport function pick(a: number): number\nexport function pick(a: any) { return a }\nexport interface Wide<\n  T,\n> {\n  go(): T\n}\nexport function except() { return 1 }\n";
  const p = project({ "hard.ts": hard, "use.ts": "import { pick, except, type Wide } from './hard'\nexport const v = pick(1)\nexport const e = except()\nexport function f(w: Wide<number>) { return w.go() }\n" });
  try {
    await p.graph.sync();
    assert.equal(p.graph.store.get("SELECT partial FROM files WHERE path='hard.ts'")!.partial, 1);
    const quals = p.graph.store.all("SELECT d.qual FROM defs d JOIN files f ON f.id=d.file WHERE f.path='hard.ts' AND d.kind<>'module' ORDER BY d.qual").map((d: any) => d.qual);
    assert.deepEqual(quals.filter((q: string) => /pick|Wide|except/.test(q)), ["Wide", "Wide.go", "except", "pick"]);
    assert.deepEqual(sites(p, "f.path='use.ts' AND s.role='call'"), ["use.ts:2 pick 1 -> pick", "use.ts:3 except 1 -> except", "use.ts:4 go 1 -> Wide.go"]);
  } finally { await p.done(); }
});

test("guessing and imports, second pass: globals, missing relative files, default aliases", async () => {
  const p = project({
    "src/app.ts": "export class App { on(e: string) { return e } }\nexport interface Env { process?: string }\nexport class Hono {}\n",
    "src/t.ts": "process.on('exit')\nprocess\n  .on('exit')\nexport function k(x: any) { return x.on('a') }\n",
    "src/gen.ts": "import { Hono } from './generated/hono'\nimport { default as Hono2 } from './generated/other'\nexport const a = new Hono()\n",
  });
  try {
    await p.graph.sync();
    assert.deepEqual(sites(p, "f.path='src/t.ts' AND s.name='on'"), ["src/t.ts:1 on 3 -> ", "src/t.ts:3 on 3 -> ", "src/t.ts:4 on 2 -> App.on"]);
    assert.deepEqual(sites(p, "f.path='src/gen.ts' AND s.name='Hono' AND s.role<>'import'"), ["src/gen.ts:3 Hono 4 -> "]);
    assert.match(p.query.impact("Hono", 1), /plus 1 unresolved use/);
  } finally { await p.done(); }
});

// Found by the third pass.

test("third pass: a value made from an outside package stays outside; a binding destructured over several lines is followed", async () => {
  const p = project({
    "tsconfig.json": JSON.stringify({ compilerOptions: { allowJs: true } }),
    "util.js": "function readFile(p){return p}\nfunction render(x){return x}\nmodule.exports={readFile,render};\n",
    "main.js": "const fsp = require('fs').promises;\nconst hb = require('handlebars').create();\nasync function a(){ return fsp.readFile('x') }\nfunction d(){ return hb.render('x') }\n",
    "packages/core/package.json": JSON.stringify({ name: "@acme/core", main: "dist/index.js" }),
    "packages/core/src/index.ts": "export class Hono { fetch() { return 1 } }\n",
    "packages/app/package.json": JSON.stringify({ name: "app" }),
    "packages/app/src/many.js": "const {\n  Hono,\n} = require(\"@acme/core\")\nexports.a = new Hono()\n",
  });
  try {
    await p.graph.sync();
    assert.deepEqual(sites(p, "f.path='main.js' AND s.name IN ('readFile','render')"), ["main.js:3 readFile 3 -> ", "main.js:4 render 3 -> "]);
    assert.deepEqual(sites(p, "f.path='packages/app/src/many.js' AND s.name='Hono'"), ["packages/app/src/many.js:2 Hono 4 -> ", "packages/app/src/many.js:4 Hono 4 -> "]);
  } finally { await p.done(); }
});
