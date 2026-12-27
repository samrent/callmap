import { test } from "node:test";
import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { project } from "./helpers.ts";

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
