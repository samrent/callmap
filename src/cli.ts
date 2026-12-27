import { parseArgs } from "node:util";
import { statSync, existsSync, copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Graph } from "./sync.ts";
import { Query } from "./query.ts";
import { serve } from "./mcp.ts";
import { dbPathFor, findRoot } from "./workspace.ts";

const HELP = `callmap - a code graph of the working tree, for coding agents

  callmap index                      build or refresh the graph (queries do this on their own)
  callmap explore <query...>         source, users and callees of matching symbols
  callmap impact <symbol> [--depth]  every use, transitively, and the tests that reach it
  callmap status                     size, coverage and location of the graph
  callmap export <file>              write a portable copy, e.g. from CI
  callmap import <file>              start from an exported copy; only differing files are re-indexed
  callmap mcp                        serve explore and impact over MCP (stdio)

  --root <dir>   repository (default: current directory)      --budget <n>  explore output tokens
`;

export async function main(argv: string[]) {
  const { values: o, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { root: { type: "string", default: "." }, depth: { type: "string" }, budget: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  const [cmd, ...rest] = positionals;
  if (o.help || !cmd) return void console.log(HELP);
  if (cmd === "mcp") return serve(o.root);
  if (cmd === "import") {
    if (!rest[0] || !existsSync(rest[0])) throw new Error("import needs an existing file");
    const db = dbPathFor(findRoot(o.root));
    mkdirSync(dirname(db), { recursive: true });
    for (const x of ["-wal", "-shm"]) rmSync(db + x, { force: true });
    copyFileSync(rest[0], db);
  }
  const needsArg = ["explore", "impact", "export"].includes(cmd);
  if (!needsArg && !["index", "status", "import"].includes(cmd)) throw new Error(`unknown command "${cmd}"\n\n${HELP}`);
  if (needsArg && !rest.length) throw new Error(`${cmd} needs an argument`);

  const g = new Graph(o.root), q = new Query(g.store, g.root);
  if (process.stderr.isTTY) g.onProgress = (m) => process.stderr.write(`\r\x1b[K${m}`);
  try {
    const r = await g.fresh();
    if (process.stderr.isTTY) process.stderr.write("\r\x1b[K");
    for (const e of r.errors.slice(0, 5)) console.error(`warning: ${e}`);
    if (r.pending) console.error(`warning: ${r.pending} references unresolved because the resolver failed on them`);
    if (cmd === "explore") console.log(q.explore(rest.join(" "), o.budget ? Number(o.budget) : undefined));
    else if (cmd === "impact") console.log(q.impact(rest[0]!, o.depth ? Number(o.depth) : undefined));
    else if (cmd === "export") { rmSync(rest[0]!, { force: true }); g.store.db.prepare("VACUUM INTO ?").run(resolve(rest[0]!)); console.log(`wrote ${rest[0]}`); }
    else {
      console.log(`${r.files} files, ${r.changed} re-indexed, ${r.removed} removed, ${r.resolved} references resolved, ${r.ms} ms`);
      if (cmd === "status") {
        const names = ["pending", "exact", "inferred", "outside the repo", "unknown", "local"];
        for (const s of g.store.all("SELECT status,count(*) n FROM sites GROUP BY 1 ORDER BY 1")) console.log(`  ${String(s.n).padStart(8)} references ${names[s.status]}`);
        console.log(`  ${String(g.store.get("SELECT count(*) n FROM defs")!.n).padStart(8)} definitions`);
        const partial = g.store.all("SELECT path FROM files WHERE partial=1 ORDER BY path").map((f: any) => f.path);
        if (partial.length) console.log(`  ${String(partial.length).padStart(8)} files only partly parsed, top-level definitions recovered from text: ${partial.slice(0, 8).join(", ")}${partial.length > 8 ? ", …" : ""}`);
        const db = dbPathFor(g.root);
        console.log(`  ${db} (${(statSync(db).size / 1e6).toFixed(1)} MB)`);
      }
    }
  } finally { await g.close(); }
}
