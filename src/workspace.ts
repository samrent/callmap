// What is in the repository right now: file listing, config fingerprint, language server setup.
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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
  return hashText(parts.join("\0"));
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
