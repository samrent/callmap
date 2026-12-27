// "Who uses X?" for randomly sampled functions: callmap's answer against `git grep -w X`.
// Measures one answer's size and noise. It does not measure what a whole agent session costs.
import { execFileSync } from "node:child_process";
import { Graph } from "../src/sync.ts";
import { Query, tokens } from "../src/query.ts";

const med = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1]!, sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
for (const root of process.argv.slice(2)) {
  const g = new Graph(root), q = new Query(g.store, g.root);
  await g.sync();
  const defs = g.store.all("SELECT d.id,d.name,d.qual,f.path FROM defs d JOIN files f ON f.id=d.file WHERE d.kind IN ('function','method') AND f.test=0 AND d.name NOT LIKE '\\_\\_%' ESCAPE '\\' ORDER BY d.id");
  let seed = 7;
  const picked = Array.from({ length: 150 }, () => defs[(seed = (seed * 48271) % 2147483647) % defs.length]!);
  const rows = picked.map((d) => {
    const grep = execFileSync("git", ["grep", "-nwF", "-e", d.name, "--", "*.py", "*.ts", "*.tsx", "*.mts", "*.js"], { cwd: root, maxBuffer: 1 << 28 }).toString();
    const uses = new Set(q.uses((q as any).def(d.id)).map((u: any) => `${(q as any).def(u.src).path}:${u.line + 1}`));
    const lines = grep.trim().split("\n");
    return { rg: tokens(grep), map: tokens(q.impact(`${d.path}:${d.qual}`, 1)), lines: lines.length, real: lines.filter((l) => uses.has(l.split(":").slice(0, 2).join(":"))).length };
  });
  const big = rows.filter((r) => r.lines > 20);
  console.log(`${root.split("/").pop()}: ${rows.length} functions
  tokens per answer   median grep ${med(rows.map((r) => r.rg))}, callmap ${med(rows.map((r) => r.map))}   mean grep ${Math.round(sum(rows.map((r) => r.rg)) / rows.length)}, callmap ${Math.round(sum(rows.map((r) => r.map)) / rows.length)}
  grep lines that are uses of that function: ${(100 * sum(rows.map((r) => r.real)) / sum(rows.map((r) => r.lines))).toFixed(0)}%
  names with more than 20 grep hits (${big.length}): mean grep ${big.length ? Math.round(sum(big.map((r) => r.rg)) / big.length) : 0} tokens, callmap ${big.length ? Math.round(sum(big.map((r) => r.map)) / big.length) : 0}`);
  await g.close();
}
process.exit(0);
