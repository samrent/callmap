import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { Graph } from "../src/sync.ts";
import { project, snapshot } from "./helpers.ts";

const PY = {
  "pkg/__init__.py": "from .core import Service as Service, make\n",
  "pkg/core.py": `from __future__ import annotations

class Base:
    def run(self) -> int:
        return self.step()

    def step(self) -> int:
        raise NotImplementedError

class Service(Base):
    """Runs the nightly billing job."""
    def __init__(self, name: str) -> None:
        self.name = name

    def step(self) -> int:
        return helper(self.name)

class Child(Service):
    pass

def helper(s: str) -> int:
    return len(s)

def make() -> Service:
    return Service("x")
`,
  "app.py": `from pkg import make as build, Service
import pkg.core as c

def main():
    svc = build()
    svc.run()
    c.helper("y")
    helper = 3
    return helper

def boot():
    return c.Child("z")

def dynamic(x):
    return x.step()
`,
  "tests/conftest.py": "import pytest\nfrom pkg import make\n\n@pytest.fixture\ndef service():\n    return make()\n",
  "tests/test_app.py": "from app import main\n\ndef test_main():\n    assert main()\n\ndef test_service(service):\n    assert service\n",
};

test("python: aliases, re-exports, inference, dispatch, constructors, fixtures, shadowing", async () => {
  const p = project(PY);
  try {
    const r = await p.graph.sync();
    assert.deepEqual(r.errors, []);
    assert.equal(r.pending, 0);
    const uses = (s: string) => {
      const d = p.query.find(s)[0]!;
      return p.query.uses(d).map((u) => `${p.graph.store.get("SELECT key FROM defs WHERE id=?", u.src)!.key}:${u.line + 1}${u.status === 2 ? "~" : ""}${u.via ? ` via ${u.via}` : ""}`).sort();
    };
    assert.deepEqual(uses("make"), ["app.py#main:5", "tests/conftest.py#service:6"], "seen through an alias and a re-export");
    assert.deepEqual(uses("Base.run"), ["app.py#main:6"], "receiver type inferred through a factory");
    assert.deepEqual(uses("helper"), ["app.py#main:7", "pkg/core.py#Service.step:16"], "the local variable of the same name is not a use");
    assert.ok(uses("Service.step").includes("pkg/core.py#Base.run:5 via Base.step"), "call through the base class");
    assert.deepEqual(uses("Service.__init__"), ["app.py#boot:12 via Child", "pkg/core.py#make:25"], "instantiation, including a subclass that inherits it");
    assert.deepEqual(uses("service"), ["tests/test_app.py#test_service:6"], "pytest fixture passed by name");
    assert.ok(uses("Service.step").some((u) => u.startsWith("app.py#dynamic:15~")), "untyped receiver is marked as inferred");
    const impact = p.query.impact("helper", 4);
    assert.match(impact, /tests that reach it: .*test_main/);
    assert.match(p.query.explore("nightly billing"), /class Service/);
    assert.match(p.query.explore("main helper"), /./);
  } finally { await p.done(); }
});

test("typescript: barrels, path aliases, default exports, JSX, interfaces, overloads, missing packages", async () => {
  const p = project({
    "tsconfig.json": `{"compilerOptions":{"strict":true,"jsx":"preserve","module":"esnext","moduleResolution":"bundler","paths":{"@/*":["./src/*"]}},"include":["src"]}`,
    "src/lib/index.ts": "export * from './store'\nexport { default as Button } from './button'\n",
    "src/lib/store.ts": `export interface Store { get(k: string): string }
export class MemoryStore implements Store {
  constructor(private m = new Map<string, string>()) {}
  get(k: string): string { return this.m.get(k) ?? "" }
}
export function open(k: number): Store
export function open(k: string): Store
export function open(k: unknown): Store { return new MemoryStore() }
export const api = { fetchAll() { return open("a") }, ping: () => open(1) }
`,
    "src/lib/button.tsx": "export default function Button(p: { label: string }) { return <b>{p.label}</b> }\n",
    "src/page.tsx": `import { open, Button as Btn, api } from "@/lib"
import { z } from "zod"
export const Page = () => { const s = open("k"); s.get("a"); api.ping(); z.get("b"); return <Btn label="x" /> }
`,
  });
  try {
    const r = await p.graph.sync();
    assert.deepEqual(r.errors, []);
    const uses = (s: string) => p.query.uses(p.query.find(s)[0]!).map((u) => `${p.graph.store.get("SELECT qual FROM defs WHERE id=?", u.src)!.qual}:${u.line + 1}${u.via ? ` via ${u.via}` : ""}${u.status === 2 ? "~" : ""}`).sort();
    assert.deepEqual(uses("open"), ["Page:3", "api.fetchAll:9", "api.ping:9"], "overloads collapse into one definition");
    assert.deepEqual(uses("MemoryStore.get"), ["Page:3 via Store.get"], "interface dispatch; the zod call is not attributed to us");
    assert.deepEqual(uses("Button"), ["Page:3"], "aliased default export used as a JSX element");
    assert.deepEqual(uses("api.ping"), ["Page:3"]);
    assert.deepEqual(uses("MemoryStore"), ["open:8"]);
  } finally { await p.done(); }
});

test("a return type that changes only by inference re-resolves callers; a typed body edit does not", async () => {
  const lib = (body: string, ann = "") => `class Red:\n    def go(self): return 1\nclass Blue:\n    def go(self): return 2\ndef make()${ann}:\n    ${body}\n`;
  const p = project({ "lib.py": lib("return Red()"), "mid.py": "from lib import make\ndef relay():\n    return make()\n", "app.py": "from mid import relay\ndef main():\n    relay().go()\n" });
  const users = (s: string) => p.query.uses(p.query.find(s)[0]!).length;
  try {
    await p.graph.sync();
    assert.deepEqual([users("Red.go"), users("Blue.go")], [1, 0]);
    p.write("lib.py", lib("return Blue()"));
    await p.graph.fresh();
    assert.deepEqual([users("Red.go"), users("Blue.go")], [0, 1], "two files downstream of an edit that renamed nothing");
    p.write("lib.py", lib("return Blue()", " -> Blue"));
    await p.graph.fresh();
    p.write("lib.py", lib("x = Blue(); return x", " -> Blue"));
    const r = await p.graph.fresh();
    assert.ok(r.resolved <= 5, `only lib.py's own references are looked at again, not ${r.resolved}`);
  } finally { await p.done(); }
});

test("python: super, fixture names, usefixtures, decorators, symlinks, binary files", async () => {
  const p = project({
    "a.py": "import functools\ndef deco(f): return f\nclass A:\n    def hi(self): return 1\nclass B(A):\n    @deco\n    def hi(self): return super().hi()\n",
    "conftest.py": "import pytest\n@pytest.fixture(name='db')\ndef make_db(): return 1\n",
    "test_a.py": "import pytest\ndef test_x(db): pass\n@pytest.mark.usefixtures('db')\ndef test_y(): pass\n",
    "blob.js": "var a\0b = function () {}",
  });
  symlinkSync(join(p.root, "a.py"), join(p.root, "link.py"));
  const users = (s: string) => p.query.uses(p.query.find(s)[0]!).map((u) => p.graph.store.get("SELECT qual FROM defs WHERE id=?", u.src)!.qual).sort();
  try {
    await p.graph.sync();
    assert.deepEqual(users("B.hi"), [], "super().hi() does not call the method it is written in");
    assert.deepEqual(users("A.hi"), ["B.hi"]);
    assert.deepEqual(users("deco"), ["B.hi"], "a decorator is used by what it decorates");
    assert.deepEqual(users("make_db"), ["test_x", "test_y"]);
    assert.deepEqual(p.graph.store.all("SELECT path FROM files ORDER BY 1").map((f) => f.path), ["a.py", "blob.js", "conftest.py", "test_a.py"]);
  } finally { await p.done(); }
});

test("impact on a base method covers mixins and callers of concrete overrides", async () => {
  const p = project({ "a.py": `class Base:
    def save(self) -> int: return 1
class Mixin:
    def save(self) -> int: return 2
class Real(Mixin, Base): pass
class Sub(Base):
    def save(self) -> int: return 3
def f(s: Sub): return s.save()
def g(b: Base): return b.save()
def h(): return f(Sub())
` });
  try {
    await p.graph.sync();
    const out = p.query.impact("Base.save", 1);
    assert.match(out, /overridden by 2:\n[^]*Mixin\.save/);
    assert.match(out, /uses of those overrides:\n  a\.py\n    8 f: def f\(s: Sub\): return s\.save\(\)/);
    assert.match(p.query.impact("Mixin.save", 1), /9 g \(via Base\.save\): def g/);
    assert.match(p.query.explore("h Sub.save"), /h a\.py:10 → f a\.py:8 → Sub\.save/);
    assert.match(p.query.explore("g Sub.save"), /g a\.py:9 ⇢ Sub\.save/);
  } finally { await p.done(); }
});

test("text check accounts for every line, including strings the graph cannot see", async () => {
  const p = project({
    "a.py": "class A:\n    def zap(self) -> int: return 1\ndef f(a: A): return a.zap(\n    )\ndef g(x): return x.zap()\ndef h(a): return getattr(a, 'zap')\n# zap later\n",
    "b.py": "class Other:\n    def zap(self): return 2\nclass Third:\n    def zap(self): return 3\nclass Fourth:\n    def zap(self): return 4\nOther().zap()\n",
  });
  try {
    await p.graph.sync();
    const out = p.query.impact("A.zap", 1);
    assert.match(out, /3 f: def f\(a: A\): return a\.zap\( \)/, "a call that spans lines is shown whole");
    assert.match(out, /unresolved, the receiver's type is unknown:\n  a\.py\n    5 def g/);
    assert.match(out, /"zap" is on 9 lines of indexed code\. 1 definition or override, 1 use counted above, 1 unresolved, 3 unrelated definition, 1 tied to something else by the type checker, 2 not a reference/);
    assert.match(out, /6 def h\(a\): return getattr\(a, 'zap'\)/);
  } finally { await p.done(); }
});

test("unresolved uses: receivers named like the class first, everything else accounted for", async () => {
  const noise = Array.from({ length: 30 }, (_, i) => `def n${i}(obj): obj.zap()\n`).join("");
  const p = project({
    "a_noise.py": noise,
    "store.py": "class BaseStorage:\n    def zap(self): return 1\nclass QuerySet:\n    def zap(self): return 2\nclass C3:\n    def zap(self): return 3\nclass C4:\n    def zap(self): return 4\n",
    "z.py": "class K:\n    def __init__(self, s): self.file_storage = s\n    def run(self, storages, get_storage):\n        self.file_storage.zap()\n        storages[0].zap()\n        get_storage(\n            1,\n        ).zap()\ndef q(qs, restorage): qs.zap(); restorage.zap()\n",
    "tests/test_a.py": "def test_a(storage): storage.zap()\n",
  });
  try {
    await p.graph.sync();
    const out = p.query.impact("BaseStorage.zap", 1);
    assert.match(out, /named like the class \(a hint, not proof\), 3 in code:\n  z\.py\n    4 self\.file_storage\.zap\(\)\n    5 storages\[0\]\.zap\(\)\n    8 \)\.zap\(\)/);
    assert.match(out, /other receivers in code, 32, by name:\n  obj ×30: a_noise\.py:1,2/);
    assert.match(out, /qs ×1: z\.py:9\n  restorage ×1: z\.py:9/);
    assert.match(out, /in tests, 1: storage ×1/);
    assert.match(p.query.impact("QuerySet.zap", 1), /named like the class \(a hint, not proof\), 1 in code:\n  z\.py\n    9 def q/);
  } finally { await p.done(); }
});

test("a test-named directory that code uses is a testing library; a suite stays tests whatever its files are called", async () => {
  const lib = "from pkg.core import ping\ndef helper(): return ping()\n";
  const p = project({
    "pkg/__init__.py": "", "pkg/core.py": "def ping() -> int: return 1\n",
    "pkg/cli.py": "from pkg.test.client import helper\ndef main(): return helper()\n",
    "pkg/test/__init__.py": "", "pkg/test/client.py": "from pkg.test.inner import ping2\n" + lib, "pkg/test/inner.py": "def ping2(): return 2\n", "pkg/test/other.py": lib,
    "pkg/test/tests/__init__.py": "", "pkg/test/tests/checks.py": "from pkg.test.client import helper\ndef test_h(): helper()\n",
    "pkg/sub/__init__.py": "", "pkg/sub/apps.py": "def ready():\n    from pkg.sub.tests.settings import DEBUG\n    return DEBUG\n",
    "pkg/sub/tests/__init__.py": "from pkg.sub.tests.testcore import *\nfrom pkg.sub.tests.settings import *\n", "pkg/sub/tests/settings.py": "DEBUG = True\n", "pkg/sub/tests/testcore.py": "from pkg.sub.tests.base import helper\n", "pkg/sub/tests/base.py": lib,
    "tests/util.py": lib, "tests/test_a.py": "from tests.util import helper\n",
    "scripts/run.py": "from tests.util import helper\nfrom pkg.sub.tests.base import helper as h2\n",
  });
  try {
    await p.graph.sync();
    const tests = () => p.graph.store.all("SELECT path FROM files WHERE test=1 ORDER BY path").map((f: any) => f.path).join(" ");
    const suite = "pkg/sub/tests/base.py pkg/sub/tests/testcore.py pkg/test/other.py pkg/test/tests/__init__.py pkg/test/tests/checks.py tests/test_a.py tests/util.py";
    assert.equal(tests(), suite, "pkg/cli.py uses client.py, which uses inner.py: both are code, with their package file. One constant read from a suite moves that file only. A script elsewhere changes nothing");
    assert.match(p.query.impact("ping", 1), /direct uses: 1 in code, 3 in tests[^]*pkg\/test\/client\.py\n    3 helper: def helper\(\): return ping\(\)/);
    p.write("pkg/cli.py", "def main(): return 1\n");
    await p.graph.sync();
    assert.equal(tests(), "pkg/sub/tests/base.py pkg/sub/tests/testcore.py pkg/test/__init__.py pkg/test/client.py pkg/test/inner.py pkg/test/other.py pkg/test/tests/__init__.py pkg/test/tests/checks.py tests/test_a.py tests/util.py", "untouched files change sides once code stops using them");
    assert.match(p.query.impact("ping", 1), /direct uses: 0 in code, 4 in tests/);
    // A run that died after writing edges leaves the mark that flags are owed. The next run pays.
    p.graph.store.run("UPDATE files SET test=1-test");
    p.graph.store.setMeta("tests", "");
    await p.graph.sync();
    assert.match(tests(), /^pkg\/sub\/tests\/base\.py .* tests\/util\.py$/);
  } finally { await p.done(); }
});

test("impact counts test callers of overrides, and never lists an unresolved use twice", async () => {
  const p = project({
    "base.py": "class Base:\n    def run(self) -> int: return 0\nclass Sub(Base):\n    def run(self) -> int: return 1\n",
    "tests/test_sub.py": "from base import Sub\ndef test_it(): assert Sub().run() == 1\n",
    "s.py": "class Storage:\n    def zap(self): return 1\n" + [2, 3, 4, 5].map((i) => `class C${i}:\n    def zap(self): return ${i}\n`).join(""),
    "u.py": Array.from({ length: 45 }, (_, i) => `def f${i}(storage): return storage.zap()\n`).join("") + "def g(thing): return thing.zap()\n",
  });
  try {
    await p.graph.sync();
    assert.match(p.query.impact("Base.run", 1), /tests that reach it: tests\/test_sub\.py/);
    const out = p.query.impact("Storage.zap", 1);
    assert.match(out, /plus 46 unresolved uses/);
    assert.match(out, /45 in code:[^]*… 5 more like these\nother receivers in code, 1, by name:\n  thing ×1: u\.py:46\n/);
  } finally { await p.done(); }
});

test("routes: every equally short one, with the code at each step", async () => {
  const p = project({ "a.py": "def end(): return 1\ndef left(): return end()\ndef right(): return end()\ndef start(x):\n    if x: return left()\n    return right()\n" });
  try {
    await p.graph.sync();
    const out = p.query.explore("start end");
    assert.match(out, /2 equally short routes/);
    assert.match(out, /start a\.py:4 → left a\.py:2 → end a\.py:1/);
    assert.match(out, /start a\.py:4 → right a\.py:3 → end a\.py:1/);
    assert.match(out, /3\tdef right\(\): return end\(\)/);
  } finally { await p.done(); }
});

test("commonjs: destructured require, exports.name, module.exports", async () => {
  const p = project({
    "lib.cjs": "function legacy() { return 1 }\nmodule.exports = { legacy }\nmodule.exports.third = function () { return 3 }\n",
    "use.cjs": "const { legacy: old } = require('./lib.cjs')\nconst { legacy } = require('./lib.cjs')\nconst all = require('./lib.cjs')\nfunction go() { all.legacy(); all.third() }\n",
  });
  const users = (s: string) => p.query.uses(p.query.find(s)[0]!).map((u) => `${p.query.find("go")[0]!.id === u.src ? "go" : "top"}:${u.line + 1}`).sort();
  try {
    await p.graph.sync();
    assert.deepEqual(users("legacy").filter((x) => x !== "top:3"), ["go:4", "top:1", "top:2", "top:2"]);
    assert.deepEqual(users("third"), ["go:4"]);
  } finally { await p.done(); }
});

test("implicit protocol methods are never reported as unused", async () => {
  const p = project({ "a.py": "class C:\n    def __enter__(self): return self\n    def __exit__(self, *a): ...\ndef f():\n    with C(): pass\n" });
  try { await p.graph.sync(); assert.match(p.query.impact("C.__enter__"), /INCOMPLETE/); } finally { await p.done(); }
});

test("answers follow the working tree, and say so when a name is unknown", async () => {
  const p = project({ "a.py": "def one():\n    return 1\n" });
  try {
    await p.graph.fresh();
    assert.match(p.query.impact("one"), /none found/);
    p.write("b.py", "from a import one\n\ndef two():\n    return one()\n");
    await p.graph.fresh();
    assert.match(p.query.impact("one"), /b\.py\n    4 two: return one\(\)/);
    p.write("a.py", "# moved down\n\ndef one():\n    return 1\n");
    await p.graph.fresh();
    assert.match(p.query.explore("one"), /a\.py:3 function one\n3\tdef one/);
    p.remove("a.py");
    await p.graph.fresh();
    assert.match(p.query.impact("one"), /No definition/);
  } finally { await p.done(); }
});

const WS = {
  "package.json": `{"name":"mono","private":true,"workspaces":["packages/*","!packages/old"]}`,
  "packages/shapes/package.json": `{"name":"@w/shapes","types":"./dist/index.d.ts","exports":{".":{"types":"./dist/index.d.ts"},"./*":{"types":"./dist/*.d.ts"}}}`,
  "packages/shapes/src/index.ts": `export * from "./box";\nexport { default } from "./box";\n`,
  "packages/shapes/src/box.ts": `export class Box {\n  open() { return 1; }\n}\nexport default function make() { return new Box(); }\n`,
  "packages/shapes/src/extra.ts": `export const extra = () => 2;\n`,
  "packages/old/package.json": `{"name":"@w/old"}`,
  "packages/old/src/index.ts": `export function legacy() {}\n`,
  "fixtures/react/package.json": `{"name":"react"}`,
  "fixtures/react/index.ts": `export function useState() {}\n`,
  "packages/app/package.json": `{"name":"@w/app"}`,
  "packages/app/src/main.ts": `import make, { Box } from "@w/shapes";\nimport * as all from "@w/shapes";\nimport { extra } from "@w/shapes/extra";\nimport { useState } from "react";\nimport { legacy } from "@w/old";\nexport function run() {\n  const b = new Box();\n  b.open();\n  make().open();\n  all.Box;\n  extra(); useState(); legacy();\n}\n`,
};
const target = (p: ReturnType<typeof project>, name: string, line: number) => ({
  ...p.graph.store.get("SELECT s.status,(SELECT group_concat(d.key) FROM edges e JOIN defs d ON d.id=e.dst WHERE e.site=s.id) t FROM sites s JOIN files f ON f.id=s.file WHERE f.path='packages/app/src/main.ts' AND s.name=? AND s.line=?", name, line - 1) as { status: number; t: string },
});

test("imports between workspace packages reach the source, installed or not, and nothing is written", async () => {
  for (const linked of [false, true]) {
    const p = project(WS);
    try {
      if (linked) { mkdirSync(join(p.root, "node_modules/@w"), { recursive: true }); symlinkSync("../../packages/shapes", join(p.root, "node_modules/@w/shapes")); }
      const before = readdirSync(p.root, { recursive: true }).sort();
      await p.graph.sync();
      assert.deepEqual(target(p, "Box", 7), { status: 1, t: "packages/shapes/src/box.ts#Box" });
      assert.deepEqual(target(p, "open", 8), { status: 1, t: "packages/shapes/src/box.ts#Box.open" });
      assert.deepEqual(target(p, "open", 9), { status: 1, t: "packages/shapes/src/box.ts#Box.open" });
      assert.deepEqual(target(p, "Box", 10), { status: 1, t: "packages/shapes/src/box.ts#Box" });
      assert.deepEqual(target(p, "extra", 11), { status: 1, t: "packages/shapes/src/extra.ts#extra" });
      assert.notEqual(target(p, "useState", 11).status, 1, "a fixture that borrows a package name is not that package");
      assert.notEqual(target(p, "legacy", 11).status, 1, "excluded from the workspace");
      assert.deepEqual(readdirSync(p.root, { recursive: true }).sort(), before);
    } finally { await p.done(); }
  }
});

test("workspace links follow edits the way a fresh index would", async () => {
  const p = project(WS);
  try {
    await p.graph.sync();
    const same = async (what: string) => { await p.graph.sync(); const q = new Graph(p.root, ":memory:"); await q.sync(); assert.deepEqual(snapshot(p.graph), snapshot(q), what); await q.close(); };
    p.write("packages/shapes/src/more.ts", "export function more() {}\n");
    p.write("packages/app/src/second.ts", `import { more } from "@w/shapes/more";\nmore();\n`);
    await same("a new subpath");
    p.write("packages/shapes/src/index.ts", `export { extra as Box } from "./extra";\n`);
    await same("the entry exports something else");
    p.remove("packages/shapes/src/index.ts");
    await same("the entry is gone");
    p.write("package.json", `{"name":"mono"}`);
    await same("no longer a workspace");
  } finally { await p.done(); }
});

const link = async (files: Record<string, string>, main: string, linked: Record<string, string> = {}) => {
  const p = project({ "package.json": `{"name":"mono","workspaces":["packages/*"]}`, "packages/a/index.ts": main, "packages/a/package.json": `{"name":"@x/a"}`, ...files });
  for (const [name, to] of Object.entries(linked)) { mkdirSync(dirname(join(p.root, "node_modules", name)), { recursive: true }); symlinkSync(join(p.root, to), join(p.root, "node_modules", name)); }
  await p.graph.sync();
  return { ...p, at: (name: string, line: number) => { const r = p.graph.store.all("SELECT s.status,d.key FROM sites s JOIN files f ON f.id=s.file LEFT JOIN edges e ON e.site=s.id LEFT JOIN defs d ON d.id=e.dst WHERE f.path LIKE 'packages/a/index.%' AND s.name=? AND s.line=?", name, line - 1); return `${r[0]?.status} ${r.map((x) => x.key).sort()}`; } };
};
const B = { "@x/b": "packages/b" };

test("an exports map is read by its own rules", async () => {
  for (const linked of [{}, B]) {
    const p = await link({
      "packages/b/package.json": JSON.stringify({ name: "@x/b", exports: { ".": { browser: "./src/web.ts", default: "./src/any.ts" }, "./a": { "react-server": "./src/server.ts", default: "./src/client.ts" }, "./*": "./src/*.ts", "./internal/*": "./src/private/*.ts", "./internal/secret": null, "./index": "./src/server.ts" } }),
      ...Object.fromEntries(["web", "any", "server", "client", "internal/foo", "private/foo", "private/secret"].map((f) => [`packages/b/src/${f}.ts`, "export function f() {}\n"])),
    }, `import { f as r } from "@x/b";\nimport { f as c } from "@x/b/a";\nimport { f as i } from "@x/b/internal/foo";\nimport { f as s } from "@x/b/internal/secret";\nimport { f as x } from "@x/b/index";\nr();\nc();\ni();\ns();\nx();\n`, linked);
    try {
      assert.equal(p.at("r", 6), "1 packages/b/src/any.ts#f");
      assert.equal(p.at("c", 7), "1 packages/b/src/client.ts#f");
      assert.equal(p.at("i", 8), "1 packages/b/src/private/foo.ts#f");
      assert.doesNotMatch(p.at("s", 9), /^1/);
      assert.equal(p.at("x", 10), "1 packages/b/src/server.ts#f", "a subpath called index is not the package root");
    } finally { await p.done(); }
  }
});

test("a dependency on something else than the package in the repository is not tied to it", async () => {
  const cases: [string, string, boolean][] = [["^2.0.0", "5.0.0", false], ["npm:zzz@1", "1.0.0", false], ["^5.1.0", "5.2.3", true], ["^0.2.0", "0.3.0", false], ["~1.2.0", "1.3.0", false], ["workspace:*", "1.0.0", true], ["1.x || ^3", "3.4.0", true]];
  await Promise.all(cases.map(async ([range, version, ours]) => {
    const p = await link({ "packages/a/package.json": JSON.stringify({ name: "@x/a", dependencies: { "@x/b": range } }), "packages/b/package.json": JSON.stringify({ name: "@x/b", version }), "packages/b/index.ts": "export function log() {}\n" }, `import { log } from "@x/b";\nlog();\n`);
    try { assert.equal(p.at("log", 2), ours ? "1 packages/b/index.ts#log" : "4 ", `${range} against ${version}`); } finally { await p.done(); }
  }));
  const p = await link({ "packages/b/package.json": `{"name":"url"}`, "packages/b/index.ts": "export function parse() {}\n" }, `import { parse } from "url";\nparse();\n`);
  try { assert.doesNotMatch(p.at("parse", 2), /^1/, "node:url wins over a package called url"); } finally { await p.done(); }
});

test("CommonJS packages of a workspace keep what they export", async () => {
  const main = `const Client = require("@x/b");\nfunction run() { const f = new Client(); f.go(); }\n`, b = `class Foo {\n  go() {}\n}\nmodule.exports = Foo;\n`;
  const cases: [Record<string, string>, Record<string, string>, string][] = [
    [{ "packages/b/package.json": `{"name":"@x/b"}`, "packages/b/index.js": b }, B, "packages/b/index.js"],
    [{ "packages/b/package.json": `{"name":"@x/b","main":"lib"}`, "packages/b/lib/index.js": b }, B, "packages/b/lib/index.js"],
    [{ "packages/b/package.json": `{"name":"@x/b","main":"./dist/index.js"}`, "packages/b/src/index.js": b }, B, "packages/b/src/index.js"],
    [{ "packages/b/package.json": `{"name":"@x/b"}`, "packages/b/index.js": b }, {}, "packages/b/index.js"],
  ];
  for (const [files, linked, at] of cases) {
    const p = await link({ "packages/a/index.js": main, ...files }, "", linked);
    try { assert.match(p.at("Client", 2), new RegExp(`${at}#Foo`)); assert.equal(p.at("go", 2), `1 ${at}#Foo.go`); } finally { await p.done(); }
  }
});

test("a default export without a name of its own leads to what it is made of", async () => {
  const wraps = ["memo(Panel)", "memo(Panel, same);", "memo(Panel as any)", "memo(Panel!)", "memo<(p: { a: number }) => null>(Panel)", "memo(/* pure */ Panel)", "(memo(Panel))", "Panel as any", `withName("panel", Panel)`, "connect(() => {\n  const a = 1;\n  return a;\n})(Panel)", "memo(forwardRef(Panel));", `memo(Panel)\n\ntrack("x")(audit)`, "memo(Panel, (a, b) => pick(a)(keys) === pick(b)(keys));"];
  const files: Record<string, string> = {};
  wraps.forEach((w, i) => { files[`p${i}.tsx`] = `function Panel${i}() { return null }\nconst same = 1, keys = 1; function audit() {}\nexport default ${w.replaceAll("Panel", `Panel${i}`)}\n`; files[`app${i}.tsx`] = `import P from "./p${i}";\nexport const App${i} = () => <div><P /></div>;\n`; });
  files["inline.tsx"] = `const Ctx = make(null);\nexport default memo((props: any) => {\n  const theme = use(Ctx);\n  return <b>{theme}</b>;\n});\n`;
  files["inlineapp.tsx"] = `import P from "./inline";\nexport const InlineApp = () => <P />;\n`;
  files["stack.tsx"] = `const RowStack = () => null;\nexport default { Row: RowStack };\n`;
  files["stackapp.tsx"] = `import Stack from "./stack";\nexport const StackApp = () => <Stack.Row />;\n`;
  files["lazy.tsx"] = `const Later = lazy(() => import("./p0"));\n`;
  files["old.js"] = `function Old() {}\nmodule.exports = memo(Old);\n`;
  files["oldapp.js"] = `const Old = require("./old");\nfunction oldApp() { Old(); }\n`;
  const p = project(files);
  try {
    await p.graph.sync();
    wraps.forEach((w, i) => assert.match(p.query.impact(`Panel${i}`, 1), new RegExp(`2 App${i} \\(via default export\\)`), w));
    assert.doesNotMatch(p.query.impact("p11.tsx:audit", 1), /app11/);
    assert.doesNotMatch(p.query.impact("p12.tsx:keys", 1), /app12/);
    assert.doesNotMatch(p.query.impact("Ctx", 1), /inlineapp/);
    assert.match(p.query.impact("RowStack", 2), /StackApp/);
    assert.match(p.query.impact("Panel0", 1), /lazy\.tsx\n\s+1 ~Later \(via import\(\)\)/);
    assert.match(p.query.impact("Old", 1), /oldApp/);
  } finally { await p.done(); }
});

test("explore never drops or swaps a name silently, and keeps to its budget", async () => {
  const p = project({
    "box.py": "class Base:\n    def close(self): return 1\n    def undo(self): return 2\n\nclass Box(Base):\n    def open(self): return 3\n",
    "use.py": "from box import Box\n\ndef opener(b: Box):\n    return b.open()\n",
    "other.py": "class A1:\n    def close(self): pass\nclass A2:\n    def close(self): pass\nclass A3:\n    def close(self): pass\n\ndef größe_max(): return 1\n",
    "many.py": Array.from({ length: 45 }, (_, i) => `def many_${i}(x):\n    """${"words ".repeat(12)}"""\n    return many_${(i + 1) % 45}(x)\n`).join("\n"),
  });
  try {
    await p.graph.sync();
    assert.match(p.query.explore("Box Box.open Base"), /method Box\.open\n\(source shown above\)\nused by 1 in code[^\n]*\n\s+use\.py/);
    const close = p.query.explore("Box close Base.undo");
    assert.match(close, /method Base\.close/);
    assert.match(close, /also defined elsewhere: close ×3/);
    assert.match(p.query.explore("Box.close Box.open Box.undo"), /^Box\.close is inherited from Base\.close/);
    assert.doesNotMatch(p.query.explore("größe_max Box.open Base.undo"), /no definition/);
    assert.match(p.query.explore("how does undo work"), /Base\.undo/);
    const names = Array.from({ length: 40 }, (_, i) => `many_${i}`).join(" ");
    for (const b of [300, 1000, 6600]) for (const q of [names, "many_1 many_2", "Box"]) { const n = p.query.explore(q, b).length; assert.ok(n <= b * 3.6, `${n} chars for a budget of ${b}: ${q.slice(0, 20)}`); }
    for (const q of ["constructor", "__proto__ toString hasOwnProperty", "( [ * + ?", "many.py:2", "many.py", "🙂"]) p.query.explore(q);
  } finally { await p.done(); }
});

test("explore shows every named definition, prefers a bare name's own definition, and says what does not exist", async () => {
  const long = Array.from({ length: 400 }, (_, i) => `  const v${i} = "some filler text number ${i}";`).join("\n");
  const p = project({
    "scene.ts": `import { mutate } from "./mutate";\nexport class Scene {\n  mutate() { mutate(); this.fire(); }\n  fire() { return "fired"; }\n}\n`,
    "mutate.ts": `export function mutate() { return "free function"; }\n`,
    "big.ts": `import { mutate } from "./mutate";\nexport function bigOne() {\n${long}\n  mutate();\n${long.replaceAll("const v", "const w")}\n}\n`,
    "noise.ts": `export function mutateNoise() {}\nexport function fireNoise() {}\n`,
  });
  try {
    await p.graph.sync();
    const out = p.query.explore("mutate Scene.fire bigOne renderNothing");
    assert.match(out, /^no definition is named renderNothing/);
    assert.ok(out.indexOf("## mutate.ts:1 function mutate") < out.indexOf("## scene.ts:3 method Scene.mutate") && out.includes("## mutate.ts:1"), out.slice(0, 600));
    assert.match(out, /4\t  fire\(\) \{ return "fired"; \}/);
    assert.match(out, /403\t  mutate\(\);/, "a cut body keeps the line that uses another named one");
    assert.match(out, /… lines \d+-\d+ not shown/);
    assert.doesNotMatch(out.slice(out.indexOf("##")), /Noise/);
    assert.ok(out.length < 24_500, `${out.length} chars`);
  } finally { await p.done(); }
});
