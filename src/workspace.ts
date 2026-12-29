// What is in the repository right now: file listing, config fingerprint, language server setup.
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, matchesGlob, resolve } from "node:path";
import { hashText, langOf, EXTRACTOR_VERSION, type Family } from "./extract.ts";
import type { ServerSpec } from "./lsp.ts";

const MAX_BYTES = 1_500_000;
/** A repository can name a program for git to run. Indexing must not run it. */
const SAFE = ["-c", "core.fsmonitor=false"];
const SKIP_DIR = /(^|\/)(node_modules|\.venv|venv|site-packages|dist|build|out|\.next|__pycache__|\.git|vendor)(\/|$)/;
const TEST_DIR = /^(tests?|__tests__|specs?|e2e)$/;
const TEST_FILE = /^(test_.*|.*_test|conftest)\.py$|\.(test|spec)\.[cm]?[jt]sx?$/;

/**
 * Where a path says it is a test. "name": the file name says so, final. "": nothing says so.
 * Otherwise the outermost directory named like tests, when nothing deeper says so again. Such a file
 * is a test unless code depends on it, which only the graph knows; see Graph.flagTests.
 */
export function testDir(path: string): string {
  const parts = path.split("/"), name = parts.pop()!;
  if (TEST_FILE.test(name)) return "name";
  const i = parts.findIndex((p) => TEST_DIR.test(p));
  if (i < 0) return "";
  return parts.slice(i + 1).some((p) => TEST_DIR.test(p)) ? "name" : parts.slice(0, i + 1).join("/");
}

export function findRoot(from: string): string {
  const abs = realpathSync(resolve(from));
  try {
    return realpathSync(execFileSync("git", [...SAFE, "rev-parse", "--show-toplevel"], { cwd: abs, stdio: ["ignore", "pipe", "ignore"] }).toString().trim());
  } catch { return abs; }
}

/** The graph lives outside the repository: nothing to gitignore, nothing to commit by accident. */
export const dbPathFor = (root: string) =>
  join(process.env.CALLMAP_HOME ?? join(homedir(), ".cache", "callmap"), `${basename(root)}-${hashText(root).slice(0, 10)}.db`);

export interface Stat { path: string; stamp: string }

function gitList(root: string): string[] | null {
  try {
    return execFileSync("git", [...SAFE, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] })
      .toString("utf8").split("\0").filter(Boolean);
  } catch { return null; }
}

function walk(root: string, rel = "", out: string[] = []): string[] {
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!SKIP_DIR.test(p) && !e.name.startsWith(".")) walk(root, p, out); }
    else if (e.isFile()) out.push(p);
  }
  return out;
}

export function listFiles(root: string): Stat[] {
  const out: Stat[] = [];
  for (const path of new Set(gitList(root) ?? walk(root))) {
    if (!langOf(path) || SKIP_DIR.test(path) || /\.min\.[cm]?js$/.test(path)) continue;
    const s = lstatSync(join(root, path), { bigint: true, throwIfNoEntry: false });
    if (!s?.isFile() || s.size > MAX_BYTES) continue;
    out.push({ path, stamp: `${s.mtimeNs}:${s.ctimeNs}:${s.size}` });
  }
  return out;
}

/** Anything outside source files that can change what a name resolves to. A new value forces re-resolution. */
export function configFingerprint(root: string, files: Stat[]): string {
  const names = ["tsconfig.json", "jsconfig.json", "package.json", "pyproject.toml", "pyrightconfig.json", "setup.cfg", "setup.py"];
  const dirs = new Set<string>([""]);
  for (const f of files) for (let d = dirname(f.path); d !== "." && !dirs.has(d); d = dirname(d)) dirs.add(d);
  const parts = [EXTRACTOR_VERSION];
  // Path aliases usually live in a file reached through `extends`, under any name, in any directory.
  const followed = new Set<string>();
  const follow = (file: string, py = basename(file) === "pyrightconfig.json") => {
    if (followed.has(file)) return;
    followed.add(file);
    const fs = statSync(file, { throwIfNoEntry: false });
    if (!fs?.isFile() || fs.size > MAX_BYTES) return; // a device or a pipe never ends
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { return; }
    parts.push(file, hashText(text));
    let ext: unknown, refs: unknown;
    try { ({ extends: ext, references: refs } = JSON.parse(text.replace(/^\uFEFF/, "").replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, s) => s ?? "").replace(/,(\s*[}\]])/g, "$1"))); } catch { return; }
    // A solution-style config holds nothing itself and names the configs that do.
    for (const r of Array.isArray(refs) ? refs : []) {
      if (typeof r?.path !== "string") continue;
      const p = resolve(dirname(file), r.path);
      for (const c of [p, join(p, "tsconfig.json")]) if (statSync(c, { throwIfNoEntry: false })?.isFile()) { follow(c); break; }
    }
    for (const e of Array.isArray(ext) ? ext : [ext]) {
      if (typeof e !== "string") continue;
      if (py || /^\.\.?\//.test(e) || e.startsWith("/")) {
        const p = resolve(dirname(file), e);
        for (const c of py ? [p] : [p, `${p}.json`, join(p, "tsconfig.json")]) if (statSync(c, { throwIfNoEntry: false })?.isFile()) { follow(c, py); break; }
      } else {
        const req = createRequire(file);
        let named: string[] = [];
        try { const pj = req.resolve(`${e}/package.json`), f = JSON.parse(readFileSync(pj, "utf8")).tsconfig; if (typeof f === "string") named = [resolve(dirname(pj), f)]; } catch { /* not a package root, or no such field */ }
        for (const c of [...named, e, `${e}.json`, `${e}/tsconfig.json`]) { try { follow(req.resolve(c)); break; } catch { /* next spelling */ } }
      }
    }
  };
  const stampModules = (dir: string, label: string) => {
    const nm = join(dir, "node_modules");
    let inner: string[] = [];
    try { inner = readdirSync(nm); } catch { /* a file, or none */ }
    for (const e of ["", ...inner.filter((e) => e.startsWith("@")).sort()]) { const s = statSync(join(nm, e), { throwIfNoEntry: false }); if (s) parts.push(label, "node_modules", e, String(s.mtimeMs)); }
  };
  // Packages are looked up in every directory above the importing file, past the root as well.
  for (let d = dirname(root); ; d = dirname(d)) { stampModules(d, d); if (dirname(d) === d) break; }
  for (const d of [...dirs].sort()) {
    let entries: string[];
    try { entries = readdirSync(join(root, d)); } catch { continue; }
    // tsconfig.base.json, tsconfig.app.json: path aliases usually live in a file reached through `extends`.
    if (entries.includes("node_modules")) stampModules(join(root, d), d);
    for (const n of entries.sort()) if (names.includes(n) || /^[tj]sconfig.*\.json$/.test(n)) {
      try { parts.push(d, n, hashText(readFileSync(join(root, d, n)))); } catch { /* a directory, or gone */ }
      // Whether a package of the repository is built decides if an import of it through a link is followed.
      if (n === "package.json") try {
        const pkg = JSON.parse(readFileSync(join(root, d, n), "utf8")), entry: string[] = [];
        const leaves = (v: unknown) => { if (typeof v === "string") entry.push(v); else if (v && typeof v === "object" && entry.length < 64) Object.values(v).forEach(leaves); };
        if (typeof pkg?.name === "string") [pkg.types, pkg.typings, pkg.main, pkg.module, pkg.exports].forEach(leaves);
        for (const e of new Set(entry)) parts.push(d, "built", e, String(existsSync(join(root, d, e.replace(/\*.*$/, "")))));
      } catch { /* not JSON */ }
      if (/^[tj]sconfig.*\.json$/.test(n) || n === "pyrightconfig.json") follow(join(root, d, n));
    }
  }
  for (const n of [".venv", "venv", "node_modules/.package-lock.json", "node_modules"]) {
    const s = statSync(join(root, n), { throwIfNoEntry: false });
    if (s) parts.push(n, String(s.mtimeMs));
  }
  const ws = workspacePackages(root, files);
  if (ws.length) {
    const known = new Set(files.map((f) => f.path));
    parts.push(JSON.stringify(ws.map((p) => [p, ...["", ...Object.keys(p.exports ?? {}).filter((k) => k.startsWith("./") && !k.includes("*")).map((k) => k.slice(2))].map((sub) => entryOf(p, sub, known)?.file)])));
  }
  return hashText(parts.join("\0"));
}

export interface WorkspacePackage {
  name: string; dir: string; version: string;
  base: string; pnpm: boolean; // the workspace it belongs to; pnpm links a package only on `workspace:`
  exports: Record<string, unknown> | null; mains: string[]; source: string[];
}

const readJson = (file: string): any => {
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
  try { return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch { return undefined; }
};
const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);
function dirsOf(files: Stat[]): Set<string> {
  const dirs = new Set<string>([""]);
  for (const f of files) for (let d = dirname(f.path); d !== "." && !dirs.has(d); d = dirname(d)) dirs.add(d);
  return dirs;
}
const under = (dir: string, base: string) => !base || dir === base || dir.startsWith(base + "/");

/** Packages that a workspace of this repository declares. Only those count: a fixture may be called "react". */
export function workspacePackages(root: string, files: Stat[]): WorkspacePackage[] {
  const dirs = [...dirsOf(files)].sort(), json = new Map<string, any>(), out = new Map<string, WorkspacePackage>();
  for (const d of dirs) { const j = readJson(join(root, d, "package.json")); if (j && typeof j === "object") json.set(d, j); }
  for (const base of dirs) {
    const w = json.get(base)?.workspaces, pnpm = pnpmGlobs(join(root, base, "pnpm-workspace.yaml"));
    const globs = [...(Array.isArray(w) ? w : Array.isArray(w?.packages) ? w.packages : []), ...pnpm]
      .filter((g): g is string => typeof g === "string").map((g) => g.replace(/^(!?)(?:\.\/)?/, "$1").replace(/\/$/, ""));
    if (!globs.length) continue;
    const found = new Map<string, WorkspacePackage | null>();
    for (const [dir, j] of json) {
      if (dir === base || !under(dir, base) || out.has(dir) || typeof j.name !== "string" || !/^(@[\w.~-]+\/)?[\w.~-]+$/.test(j.name) || /^\.+$/.test(j.name) || isBuiltin(j.name)) continue;
      const rel = base ? dir.slice(base.length + 1) : dir;
      if (!globs.some((g) => !g.startsWith("!") && matchesGlob(rel, g)) || globs.some((g) => g.startsWith("!") && matchesGlob(rel, g.slice(1)))) continue;
      const exp = j.exports, keyed = exp && typeof exp === "object" && !Array.isArray(exp) && Object.keys(exp).some((k) => k.startsWith("."));
      found.set(j.name, found.has(j.name) ? null : { // two packages of one name: nobody can say which is meant
        name: j.name, dir, version: typeof j.version === "string" ? j.version : "0.0.0", base, pnpm: pnpm.length > 0, exports: exp == null ? null : keyed ? exp : { ".": exp },
        mains: strings([j.types, j.typings, j.main]), source: strings([j.source, j.module]),
      });
    }
    for (const p of found.values()) if (p) out.set(p.dir, p);
  }
  return [...out.values()];
}

/** Would a package manager satisfy this range with the package in the repository, instead of fetching one? */
function local(range: unknown, p: WorkspacePackage, member: boolean): boolean {
  if (range === undefined) return true; // not declared: it can only come from where the workspace links it
  if (typeof range !== "string") return false;
  if (/^(workspace|link|file|portal):/.test(range)) return true;
  if (!member || p.pnpm) return false;
  const v = /^(\d+)\.(\d+)\.(\d+)$/.exec(p.version)?.slice(1).map(Number);
  return range.split("||").some((r) => {
    r = r.trim();
    if (r === "" || r === "*" || r === p.version) return true;
    const m = /^([~^]|>=|=)?\s*v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?$/.exec(r);
    if (!m || !v) return false;
    const n = m.slice(2).map((x) => (x === undefined || /\D/.test(x) ? undefined : Number(x))), at = [n[0]!, n[1] ?? 0, n[2] ?? 0];
    const least = v[0]! - at[0]! || v[1]! - at[1]! || v[2]! - at[2]!;
    if (m[1] === ">=") return least >= 0;
    // How many leading numbers must agree: all up to the first that is not zero for ^, two for ~, those written otherwise.
    const written = n.findIndex((x) => x === undefined), given = written < 0 ? 3 : written;
    const fixed = m[1] === "^" ? Math.min(at.findIndex((x) => x > 0) + 1 || 3, given) : m[1] === "~" ? Math.min(2, given) : given;
    return least >= 0 && at.slice(0, fixed).every((x, i) => x === v[i]);
  });
}

const CONDITIONS = new Set(["types", "import", "require", "node", "default"]);
/** What a target in an exports map leads to, by the rules: the first condition that applies wins, null forbids. */
function follow(v: unknown): string | null | undefined {
  if (typeof v === "string" || v === null) return v;
  if (Array.isArray(v)) { for (const x of v) { const r = follow(x); if (r) return r; } return undefined; }
  if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (CONDITIONS.has(k)) { const r = follow(x); if (r !== undefined) return r; }
  return undefined;
}

const SOURCE = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".d.ts"];
/**
 * The indexed source file behind `package/sub`, or behind the package itself when sub is empty.
 * direct: the package itself leads there. Otherwise it leads to build output, and this is what it is built from.
 */
export function entryOf(p: WorkspacePackage, sub: string, known: Set<string>): { file: string; direct: boolean } | undefined {
  const hit = (rel: string) => {
    const at = join(p.dir, rel);
    if (/\.(?![cm]?[jt]sx?$)[a-z]+$/.test(at) && !known.has(at)) return undefined; // css, json, svg
    if (known.has(at) && !/\.d\.[cm]?ts$/.test(at)) return at;
    const stem = at.replace(/(\.d)?\.[cm]?[jt]sx?$/, "");
    return SOURCE.map((e) => stem + e).find((f) => known.has(f)) ?? SOURCE.map((e) => join(stem, "index" + e)).find((f) => known.has(f));
  };
  let first: string[], others: string[];
  if (p.exports) {
    const key = sub ? "./" + sub : ".";
    let v = p.exports[key], star = "";
    if (v === undefined && sub) {
      const best = Object.keys(p.exports).filter((k) => { const [h, t] = k.split("*"); return t !== undefined && key.startsWith(h!) && key.endsWith(t) && key.length >= k.length; })
        .sort((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length)[0];
      if (best) { const [h, t] = best.split("*"); star = key.slice(h!.length, key.length - t!.length); v = p.exports[best]; }
    }
    const to = follow(v), fill = (x: string) => x.replaceAll("*", star);
    if (v === undefined || to === null) return undefined; // the package does not offer it
    first = to ? [fill(to)] : [];
    others = strings(v).map(fill);
  } else [first, others] = sub ? [[sub], []] : [p.mains.length ? p.mains : ["index"], p.source];
  for (const n of first) { const f = hit(n); if (f) return { file: f, direct: true }; }
  // A condition of the package's own may name the source ("development", "excalidraw-source"). Believed when only one does.
  const named = new Set(others.map(hit).filter((f): f is string => !!f));
  if (named.size === 1) return { file: [...named][0]!, direct: false };
  // Build output mirrors the source tree under another directory name.
  for (const n of first) { const g = n.replace(/^(?:\.\/)?(?:dist|build|lib|out|es|esm|cjs)\//, "src/"), f = g !== n && hit(g); if (f) return { file: f, direct: false }; }
  const f = sub || !first.some((n) => /^(?:\.\/)?(?:dist|build|lib|out|es|esm|cjs)\//.test(n)) ? undefined : hit("src/index") ?? hit("index");
  return f ? { file: f, direct: false } : undefined;
}

export interface Link { path: string; language: string; text: string; to?: string }
/**
 * Files that exist only in the checker's memory and lead imports between packages of a workspace to source, where
 * the checker cannot get there itself: nothing is installed, or the package leads to build output. Nothing is written.
 */
export function packageLinks(root: string, files: Stat[], ws: WorkspacePackage[]): Link[] {
  if (!ws.length) return [];
  const known = new Set(files.map((f) => f.path)), names = new Set(ws.map((p) => p.name)), members = new Set(ws.flatMap((p) => [p.dir, p.base]));
  const home = new Map<string, string>(), deps = new Map<string, Record<string, unknown>>(), modules = new Map<string, boolean>();
  const homeOf = (dir: string): string => { // the directory of the nearest package.json
    let h = home.get(dir);
    if (h === undefined) {
      const j = readJson(join(root, dir, "package.json"));
      if (j && typeof j === "object") deps.set(dir, { ...j.peerDependencies, ...j.optionalDependencies, ...j.devDependencies, ...j.dependencies });
      h = j || !dir ? dir : homeOf(dirname(dir) === "." ? "" : dirname(dir));
      home.set(dir, h);
    }
    return h;
  };
  // Who imports what: importing package -> imported name -> subpaths.
  const wants = new Map<string, Map<string, Set<string>>>();
  for (const f of files) {
    if (langOf(f.path)?.family !== "ts") continue;
    let text: string;
    try { text = readFileSync(join(root, f.path), "utf8"); } catch { continue; }
    for (const m of text.matchAll(/\b(?:from|import|require)\s*\(?\s*(["'])((?:@[^/"'\n]+\/)?[^/"'\n]+)(?:\/([^"'\n]+))?\1/g)) {
      if (!names.has(m[2]!)) continue;
      const h = homeOf(dirname(f.path) === "." ? "" : dirname(f.path)), by = wants.get(h) ?? new Map<string, Set<string>>();
      wants.set(h, by);
      (by.get(m[2]!) ?? by.set(m[2]!, new Set()).get(m[2]!)!).add(m[3] ?? "");
    }
  }
  const hasModules = (d: string) => { let y = modules.get(d); if (y === undefined) modules.set(d, (y = existsSync(join(root, d, "node_modules")))); return y; };
  // Directory that gets a stand-in -> package -> subpaths. null: the name means a package that is not here.
  const place = new Map<string, Map<string, { p: WorkspacePackage | null; subs: Set<string>; linked?: boolean }>>();
  for (const [from, by] of wants) for (const [name, subs] of by) {
    const p = ws.filter((x) => x.name === name && under(from, x.base)).sort((a, b) => b.base.length - a.base.length)[0];
    if (!p) continue;
    let linked: string | undefined;
    for (let d = from; ; d = dirname(d) === "." ? "" : dirname(d)) { if (hasModules(d) && existsSync(join(root, d, "node_modules", name))) { linked = d; break; } if (!d) break; }
    let at = from, to: WorkspacePackage | null = p;
    if (linked !== undefined) {
      if (realpathSync(join(root, linked, "node_modules", name)) !== join(root, p.dir)) continue; // a published version is installed
      at = linked;
    } else if (!local(deps.get(from)?.[name], p, members.has(from))) to = null;
    const here = place.get(at) ?? new Map();
    place.set(at, here);
    const e = here.get(name) ?? { p: to, subs: new Set<string>() };
    here.set(name, e);
    for (const x of subs) e.subs.add(x);
    if (linked !== undefined) e.linked = true;
  }
  const out: Link[] = [];
  for (const [at, here] of [...place].sort((a, b) => (a[0] < b[0] ? -1 : 1))) for (const [name, e] of [...here].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const { p, subs, linked } = e;
    const entries = [...subs].sort().map((sub) => ({ sub, to: p ? entryOf(p, sub, known) : undefined }));
    if (linked && entries.every((x) => !x.to || x.to.direct)) continue; // the checker gets there on its own
    const dir = join(root, at, "node_modules", name), exports: Record<string, string> = {};
    entries.forEach(({ sub, to }, i) => {
      if (!to) return;
      const target = join(root, to.file);
      let own = "";
      try { own = readFileSync(target, "utf8"); } catch { /* gone: the next sync sees it */ }
      const cjs = /\.cjs$/.test(to.file) || (/\bmodule\.exports\b|^\s*exports\.\w+\s*=/m.test(own) && !/^\s*(?:import|export)\b/m.test(own)), file = `__callmap/${i}${cjs ? ".cts" : ".ts"}`;
      const up = JSON.stringify("../".repeat(join(at, "node_modules", name, file).split("/").length - 1) + to.file.replace(/(\.d)?\.([cm]?)[jt]sx?$/, (_, _d, k) => (k ? `.${k}js` : "")));
      exports[sub ? "./" + sub : "."] = "./" + file;
      out.push({ path: join(dir, file), language: "typescript", to: target, text: cjs ? `import x = require(${up});\nexport = x;\n` : `export * from ${up};\n${/\bdefault\b/.test(own) ? `export { default } from ${up};\n` : ""}` });
    });
    out.push({ path: join(dir, "package.json"), language: "json", text: JSON.stringify({ name, version: "0.0.0", ...(exports["."] ? { types: exports["."] } : {}), exports }) });
  }
  return out;
}

function pnpmGlobs(file: string): string[] {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return []; }
  const out: string[] = [];
  let on = false;
  for (const l of text.split(/\r?\n/)) {
    if (/^packages\s*:/.test(l)) { on = true; continue; }
    if (/^\S/.test(l) && !/^[-#]/.test(l)) on = false;
    const m = on && /^\s*-\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/.exec(l);
    if (m) out.push((m[1] ?? m[2] ?? m[3])!);
  }
  return out;
}

const require = createRequire(import.meta.url);

export function serverFor(family: Family, root: string, files: Stat[]): ServerSpec {
  if (family === "ts")
    return { command: process.execPath, args: [join(dirname(require.resolve("typescript/package.json")), "bin", "tsc"), "--lsp", "--stdio"] };
  // The repository's virtualenv is read, never run: a clone can carry a `.venv/bin/python` of its own making.
  const packages = [".venv", "venv"].flatMap((v) => {
    const found: string[] = [];
    for (const lib of ["lib", "Lib"]) {
      let dirs: string[] = [];
      try { dirs = lib === "Lib" ? [""] : readdirSync(join(root, v, lib)).filter((d) => /^python\d/.test(d)); } catch { continue; }
      for (const d of dirs) { const p = join(root, v, lib, d, "site-packages"); if (existsSync(p)) found.push(p); }
    }
    return found;
  });
  // pyright takes the language version only from an interpreter it can run. Give it one of ours that
  // answers with the venv's version (from the name of its lib/pythonX.Y directory) and runs nothing.
  const ver = packages.map((p) => /[\\/]python(\d+)\.(\d+)[\\/]site-packages$/.exec(p)).find(Boolean);
  let stub: string | undefined;
  if (ver && process.platform !== "win32") {
    // Without the standard library's sources the checker searches for them on every answer. The venv says
    // where its base interpreter lives; that directory is read, not run.
    let lib: string | undefined;
    for (const v of [".venv", "venv"]) {
      let home: string | undefined;
      const cfg = join(root, v, "pyvenv.cfg"), cs = statSync(cfg, { throwIfNoEntry: false });
      if (!cs?.isFile() || cs.size > MAX_BYTES) continue; // a link to a device never ends
      try { home = /^home\s*=\s*(.+?)\s*$/m.exec(readFileSync(cfg, "utf8"))?.[1]; } catch { continue; }
      const dir = home && resolve(home, "..", "lib", `python${ver[1]}.${ver[2]}`);
      if (dir && existsSync(join(dir, "os.py"))) { lib = dir; break; }
    }
    const body = `#!/bin/sh\ncase "$*" in *version_info*) echo '[${ver[1]}, ${ver[2]}, 0, "final", 0]';; *) printf '%s\\n' '${JSON.stringify({ path: lib ? [lib] : [], prefix: "/nonexistent" }).replace(/'/g, `'\\''`)}';; esac\n`;
    // Named by its content and never rewritten: one file per answer, whoever runs it sees it whole.
    stub = resolve(dirname(dbPathFor(root)), `python${ver[1]}.${ver[2]}-${hashText(body).slice(0, 10)}`);
    const have = lstatSync(stub, { throwIfNoEntry: false });
    if (!(have?.isFile() && (have.mode & 0o100) && have.size === Buffer.byteLength(body) && readFileSync(stub, "utf8") === body)) {
      mkdirSync(dirname(stub), { recursive: true });
      const tmp = `${stub}.${process.pid}.tmp`;
      writeFileSync(tmp, body, { mode: 0o755 });
      renameSync(tmp, stub);
    }
  }
  return {
    command: process.execPath,
    args: [join(dirname(require.resolve("pyright/package.json")), "langserver.index.js"), "--stdio"],
    settings: {
      python: {
        ...(stub ? { pythonPath: stub } : {}),
        analysis: { diagnosticMode: "openFilesOnly", typeCheckingMode: "off", autoSearchPaths: true, extraPaths: [...importRoots(root, files), ...packages] },
      },
    },
  };
}

/** Directories that hold a top-level Python package. Monorepos rarely tell the type checker about them. */
function importRoots(root: string, files: Stat[]): string[] {
  const pkgs = new Set(files.filter((f) => basename(f.path) === "__init__.py").map((f) => dirname(f.path)));
  const roots = new Set<string>();
  for (const p of pkgs) if (p !== "." && !pkgs.has(dirname(p))) roots.add(join(root, dirname(p)));
  return [...roots].sort();
}
