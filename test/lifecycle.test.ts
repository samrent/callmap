import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { project, snapshot } from "./helpers.ts";
import { Graph } from "../src/sync.ts";

const BIN = join(import.meta.dirname, "../bin/callmap.js");
const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`m${i}.py`, `from m${(i + 1) % 40} import f${(i + 1) % 40}\n\ndef f${i}(x):\n    return f${(i + 1) % 40}(x)\n`]));
const cli = (home: string, root: string, killAfter?: number) => new Promise<{ code: number | null; out: string }>((done) => {
  const c = spawn(process.execPath, [BIN, "index", "--root", root], { env: { ...process.env, CALLMAP_HOME: home } });
  let out = "";
  c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d));
  if (killAfter) setTimeout(() => c.kill("SIGKILL"), killAfter);
  c.on("exit", (code) => done({ code, out }));
});

test("simultaneous first runs, a killed run and a corrupt cache all end in the right graph", async () => {
  const p = project(files), home = mkdtempSync(join(tmpdir(), "callmap-home-"));
  try {
    await p.graph.sync();
    const want = snapshot(p.graph);
    const check = async (what: string) => { const g = new Graph(p.root, join(home, readdirSync(home).find((f) => f.endsWith(".db"))!)); await g.fresh(); assert.deepEqual(snapshot(g), want, what); await g.close(); };
    for (const r of await Promise.all([1, 2, 3, 4].map(() => cli(home, p.root)))) assert.equal(r.code, 0, r.out);
    await check("four processes at once");
    writeFileSync(join(home, readdirSync(home).find((f) => f.endsWith(".db"))!), "garbage ".repeat(2000));
    await cli(home, p.root, 450);
    assert.equal((await cli(home, p.root)).code, 0);
    await check("corrupt cache, then a run killed part-way, then a normal run");
  } finally { await p.done(); }
});
