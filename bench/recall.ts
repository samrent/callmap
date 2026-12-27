// Compares the graph with reality: calls observed while a project's own test suite ran (trace_calls.py).
//   recall     observed caller-line -> callee pairs that the graph also has
//   precision  graph call edges on executed lines whose target was observed being called from that line
import { readFileSync } from "node:fs";
import { Graph } from "../src/sync.ts";
import { Query } from "../src/query.ts";

const [root, trace] = process.argv.slice(2) as [string, string];
const g = new Graph(root, ":memory:"), q = new Query(g.store, g.root), st = g.store;
const r = await g.sync();
const { calls, lines, wrappers } = JSON.parse(readFileSync(trace, "utf8")) as { calls: [string, number, string, number, string][]; lines: [string, number][]; wrappers: [string, number][] };
const wrapper = new Set(wrappers.map(([p, l]) => `${p}:${l}`));

const callee = (path: string, first: number, qual: string) => st.get("SELECT d.id,d.kind,d.name,p.kind pk FROM defs d JOIN files f ON f.id=d.file LEFT JOIN defs p ON p.id=d.parent WHERE f.path=? AND d.start=? AND d.name=? AND d.kind IN ('function','method')", path, first - 1, qual.split(".").pop());
const claims = new Map<string, Map<number, number>>(); // "path:line" -> callee def -> status
for (const d of st.all("SELECT id FROM defs WHERE kind IN ('function','method')")) {
  const def = (q as any).def(d.id);
  for (const u of q.uses(def)) {
    const path = (q as any).def(u.src).path, k = `${path}:${u.line + 1}`;
    (claims.get(k) ?? claims.set(k, new Map()).get(k)!).set(d.id, u.status);
  }
}
type Tally = { seen: number; exact: number; guess: number };
const zero = (): Tally => ({ seen: 0, exact: 0, guess: 0 });
const by = { named: zero(), closure: zero(), implicit: zero() };
let skipped = 0;
const missed = new Map<string, number>(), observed = new Map<string, Set<number>>();
for (const [cp, cl, dp, dl, dq] of calls) {
  if (wrapper.has(`${dp}:${dl}`)) continue; // the wrapped function was recorded instead
  const d = callee(dp, dl, dq);
  if (!d) { skipped++; continue; } // lambdas, comprehensions, class bodies
  const k = `${cp}:${cl}`;
  (observed.get(k) ?? observed.set(k, new Set()).get(k)!).add(d.id);
  // implicit: syntax calls a dunder method. closure: calling the function another call returned.
  const t = /^__(?!init__)\w+__$/.test(d.name) ? by.implicit : d.pk === "function" || d.pk === "method" ? by.closure : by.named;
  t.seen++;
  // A multi-line call is attributed to the line of the statement or an argument, so allow the caller's statement span.
  let s: number | undefined;
  for (let l = cl - 1; l <= cl + 1 && s === undefined; l++) s = claims.get(`${cp}:${l}`)?.get(d.id);
  if (s === 1) t.exact++; else if (s === 2) t.guess++; else if (t === by.named) { const n = `${d.name}  e.g. ${cp}:${cl}`; const key = [...missed.keys()].find((x) => x.startsWith(d.name + "  ")) ?? n; missed.set(key, (missed.get(key) ?? 0) + 1); }
}
const ran = new Set(lines.map(([p, l]) => `${p}:${l}`)), prec = { 1: [0, 0], 2: [0, 0] } as Record<number, [number, number]>;
for (const s of st.all("SELECT f.path,s.line,s.status,group_concat(e.dst) t FROM sites s JOIN edges e ON e.site=s.id JOIN files f ON f.id=s.file JOIN defs d ON d.id=e.dst WHERE s.role='call' AND d.kind IN ('function','method') GROUP BY s.id")) {
  const k = `${s.path}:${s.line + 1}`;
  if (!ran.has(k) || !observed.has(k)) continue;
  const want = new Set<number>(String(s.t).split(",").flatMap((x) => [Number(x), ...q.overrides((q as any).def(Number(x)), false)]));
  const hit = [...observed.get(k)!].some((o) => want.has(o));
  prec[s.status]![hit ? 0 : 1]++;
}
const pct = (a: number, b: number) => `${((100 * a) / Math.max(1, b)).toFixed(1)}%`;
console.log(`${root.split("/").pop()}: indexed ${r.files} files in ${r.ms} ms`);
for (const [k, t] of Object.entries(by)) console.log(`  ${k.padEnd(8)} calls observed ${String(t.seen).padStart(5)}  found: verified ${pct(t.exact, t.seen)}, with inferred ${pct(t.exact + t.guess, t.seen)}`);
console.log(`  (${skipped} calls to lambdas and comprehensions not counted)`);
console.log(`  precision on observed lines: verified ${pct(prec[1]![0], prec[1]![0] + prec[1]![1])} of ${prec[1]![0] + prec[1]![1]}, inferred ${pct(prec[2]![0], prec[2]![0] + prec[2]![1])} of ${prec[2]![0] + prec[2]![1]}`);
console.log("  most missed named calls:\n" + [...missed].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([n, c]) => `    ${c} ${n}`).join("\n"));
await g.close();
process.exit(0);
