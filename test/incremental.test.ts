// The central property: syncing after an edit gives the same graph as indexing the result from scratch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Graph } from "../src/sync.ts";
import { project, snapshot } from "./helpers.ts";

function rng(seed: number) { return () => ((seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0) >>> 0) / 2 ** 32; }

async function same(g: Graph, root: string, what: string) {
  const fresh = new Graph(root, ":memory:");
  try {
    assert.equal((await fresh.sync()).pending, 0);
    const a = new Set(snapshot(g)), b = new Set(snapshot(fresh));
    assert.deepEqual({ onlyIncremental: [...a].filter((x) => !b.has(x)).slice(0, 8), onlyScratch: [...b].filter((x) => !a.has(x)).slice(0, 8) }, { onlyIncremental: [], onlyScratch: [] }, what);
  } finally { await fresh.close(); }
}

const STEPS = Number(process.env.STEPS ?? 25), SEED = Number(process.env.SEED ?? 1);
const NAMES = ["alpha", "beta", "gamma", "delta"], CLASSES = ["Red", "Blue"];

for (const lang of ["python", "typescript"] as const) test(`${lang}: random edits, incremental equals scratch`, async () => {
  const rand = rng(SEED * 7919 + (lang === "python" ? 0 : 1)), pick = <T,>(a: T[]): T => a[Math.floor(rand() * a.length)]!;
  const mods = ["m0", "m1", "m2", "m3", "m4"];
  const gen = (self: string): string => {
    const other = () => pick(mods.filter((m) => m !== self)), out: string[] = [], imports = Math.floor(rand() * 4);
    if (lang === "python") {
      for (let i = 0; i < imports; i++) out.push(pick([`from ${other()} import ${pick(NAMES)}`, `from ${other()} import ${pick(NAMES)} as ${pick(NAMES)}`, `import ${other()}`, `from ${other()} import ${pick(CLASSES)}`, `from ${other()} import *`]));
      for (const c of CLASSES) if (rand() < 0.5) out.push(`class ${c}${rand() < 0.3 ? `(${pick(CLASSES)})` : ""}:`, `    def ${pick(NAMES)}(self): return ${pick([`${pick(CLASSES)}()`, "self", `${pick(NAMES)}()`])}`, `    ${pick(NAMES)} = ${pick(CLASSES)}`);
      for (const n of NAMES) if (rand() < 0.5) out.push(`def ${n}(x=None)${rand() < 0.4 ? ` -> "${pick(CLASSES)}"` : ""}:`, `    y = ${pick([`${pick(CLASSES)}()`, `${pick(NAMES)}()`, `${other()}.${pick(NAMES)}()`])}`, `    y.${pick(NAMES)}().${pick(NAMES)}()`, `    return ${pick(["y", `y.${pick(NAMES)}()`, `${pick(NAMES)}(x)`])}`);
    } else {
      for (let i = 0; i < imports; i++) out.push(pick([`import { ${pick(NAMES)} } from "./${other()}"`, `import { ${pick(NAMES)} as ${pick(NAMES)}${i} } from "./${other()}"`, `import * as ns${i} from "./${other()}"`, `import { ${pick(CLASSES)} } from "./${other()}"`, `export * from "./${other()}"`]));
      for (const c of CLASSES) if (rand() < 0.5) out.push(`export class ${c}${rand() < 0.3 ? ` extends ${pick(CLASSES)}` : ""} {`, `  ${pick(NAMES)}() { return ${pick([`new ${pick(CLASSES)}()`, "this", `${pick(NAMES)}()`])} }`, `}`);
      for (const n of NAMES) if (rand() < 0.5) out.push(`export function ${n}(x?: any)${rand() < 0.4 ? `: ${pick(CLASSES)}` : ""} {`, `  const y = ${pick([`new ${pick(CLASSES)}()`, `${pick(NAMES)}()`, `ns${pick([0, 1, 2])}.${pick(NAMES)}()`])}`, `  y.${pick(NAMES)}().${pick(NAMES)}()`, `  return ${pick(["y", `y.${pick(NAMES)}()`, `${pick(NAMES)}0(x)`])}`, "}");
    }
    return out.join("\n") + "\n";
  };
  const texts = new Map<string, string>();
  // The smallest edit that can change types elsewhere: no name appears or disappears, only what is returned.
  const tweak = (s: string) => { const at = [...s.matchAll(/\b(Red|Blue)\(\)|return (y|self|this)\b/g)]; if (!at.length) return s; const m = pick(at); return s.slice(0, m.index) + (m[1] ? `${m[1] === "Red" ? "Blue" : "Red"}()` : `return ${lang === "python" ? "" : "new "}${pick(CLASSES)}()`) + s.slice(m.index + m[0].length); };
  const ext = lang === "python" ? "py" : "ts";
  const p = project({ ...Object.fromEntries(mods.map((m) => { const t = gen(m); texts.set(m, t); return [`${m}.${ext}`, t]; })), ...(lang === "typescript" ? { "tsconfig.json": `{"compilerOptions":{"strict":true,"module":"esnext","moduleResolution":"bundler"}}` } : {}) });
  const alive = new Set(mods);
  try {
    await p.graph.sync();
    await same(p.graph, p.root, "initial");
    for (let step = 1; step <= STEPS; step++) {
      const m = pick(mods), act = alive.has(m) && alive.size > 2 && rand() < 0.2 ? "delete" : alive.has(m) && rand() < 0.6 ? "tweak" : "rewrite";
      if (act === "delete") { p.remove(`${m}.${ext}`); alive.delete(m); }
      else { const t = act === "tweak" ? tweak(texts.get(m)!) : (lang === "python" ? "#" : "//") + ` ${step}\n` + gen(m); texts.set(m, t); p.write(`${m}.${ext}`, t); alive.add(m); }
      const r = await p.graph.fresh();
      assert.deepEqual([r.errors, r.pending], [[], 0]);
      await same(p.graph, p.root, `step ${step}: ${act} ${m}`);
    }
  } finally { await p.done(); }
});
