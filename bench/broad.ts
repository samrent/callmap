// Broad questions ("how does X work?") over MCP in clean headless sessions: no user settings, no other tools.
// Arms: search (built-in tools only), callmap (this checkout), and optionally before (another checkout).
// Spends real tokens, capped per run.
//   node bench/broad.ts <corpus dir> <out.json> [reps] [before checkout] [before CALLMAP_HOME]
// CALLMAP_HOME should already hold the indexes, so that no session waits for one.
// The questions are the ones codegraph publishes for these two repositories. The key is a list of functions a
// complete answer has to mention; it was fixed before the first run.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [corpus, out, reps = "3", before, beforeHome] = process.argv.slice(2) as string[];
if (!corpus || !out) throw new Error("usage: node bench/broad.ts <corpus dir> <out.json> [reps] [before checkout] [before CALLMAP_HOME]");
const TASKS = [
  { id: "django", q: "How does Django's ORM build and execute a query from a QuerySet?", want: [/_fetch_all/, /ModelIterable/, /get_compiler/, /as_sql/, /execute_sql/, /_chain|_clone/, /cursor/] },
  { id: "excalidraw", q: "How does Excalidraw render and update canvas elements?", want: [/Scene/, /mutateElement/, /triggerUpdate|triggerRender/, /renderStaticScene/, /renderInteractiveScene/, /StaticCanvas/, /generateElementCanvas|elementWithCanvasCache/, /ShapeCache|generateElementShape/] },
];
const MODELS = ["claude-sonnet-5-6", "claude-opus-5-6"];
const ARMS = before ? ["search", "before", "callmap"] : ["search", "callmap"];
interface Run { task: string; model: string; arm: string; ok: boolean; turns: number; calls: Record<string, number>; context: number; first: number; task_tokens: number; output: number; usd: number; ms: number; chars: { callmap: number; other: number }; score: number; of: number; answer: string }
const SEARCH = ["Read", "Grep", "Glob", "Bash(rg:*)", "Bash(grep:*)", "Bash(sed -n:*)", "Bash(cat:*)", "Bash(head:*)", "Bash(ls:*)", "Bash(find:*)", "Bash(wc:*)"];

function run(t: (typeof TASKS)[number], model: string, arm: string): Promise<Run> {
  const root = resolve(corpus!, t.id), tool = arm === "before" ? resolve(before!) : resolve(import.meta.dirname, ".."), home = arm === "before" ? beforeHome : process.env.CALLMAP_HOME;
  const mcpServers = arm === "search" ? {} : { callmap: { command: process.execPath, args: [join(tool, "bin/callmap.js"), "mcp", "--root", root], env: home ? { CALLMAP_HOME: home } : {} } };
  const args = ["-p", t.q, "--model", model, "--effort", "medium", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--setting-sources", "",
    "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers }), "--tools", "Read,Grep,Glob,Bash", "--allowedTools", [...SEARCH, "mcp__callmap__explore", "mcp__callmap__impact"].join(","), "--max-budget-usd", "1.5"];
  return new Promise((done) => {
    const child = spawn("claude", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
    let buf = "", final: any = {};
    const calls: Record<string, number> = {}, names = new Map<string, string>(), usage = new Map<string, any>(), chars = { callmap: 0, other: 0 };
    child.stdout.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
        let m: any;
        try { m = JSON.parse(buf.slice(0, i)); } catch { continue; }
        if (m.type === "assistant") {
          usage.set(m.message.id, m.message.usage);
          for (const c of m.message.content) if (c.type === "tool_use") { calls[c.name] = (calls[c.name] ?? 0) + 1; names.set(c.id, c.name); }
        } else if (m.type === "user" && Array.isArray(m.message?.content)) for (const c of m.message.content) if (c.type === "tool_result") {
          const n = typeof c.content === "string" ? c.content.length : (c.content ?? []).reduce((a: number, x: any) => a + (x.text?.length ?? 0), 0);
          chars[names.get(c.tool_use_id)?.startsWith("mcp__callmap") ? "callmap" : "other"] += n;
        }
        if (m.type === "result") final = m;
      }
    });
    child.on("exit", () => {
      const a: string = final.result ?? "", ctx = [...usage.values()].map((u) => (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0));
      const context = ctx.reduce((x, y) => x + y, 0), first = ctx[0] ?? 0;
      done({ task: t.id, model, arm, ok: final.subtype === "success" && !final.is_error, turns: ctx.length, calls, context, first, task_tokens: context - first * ctx.length, output: final.usage?.output_tokens ?? 0,
        usd: final.total_cost_usd ?? 0, ms: final.duration_ms ?? 0, chars, score: t.want.filter((w) => w.test(a)).length, of: t.want.length, answer: a });
    });
  });
}

const jobs: (() => Promise<Run>)[] = [];
for (let r = 0; r < Number(reps); r++) for (const t of TASKS) for (const m of MODELS) for (const a of r % 2 ? [...ARMS].reverse() : ARMS) jobs.push(() => run(t, m, a));
const results: Run[] = [];
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let j = jobs.shift(); j; j = jobs.shift()) {
    const r = await j();
    if (!r.context) { console.error(`stopped: a run never reached the model (${r.answer || "no output"})`); process.exit(1); }
    results.push(r);
    writeFileSync(out, JSON.stringify(results, null, 1));
  }
}));

const mean = (rs: Run[], f: (r: Run) => number) => rs.reduce((a, r) => a + f(r), 0) / rs.length;
const count = (r: Run) => Object.values(r.calls).reduce((a, b) => a + b, 0);
const line = (name: string, keep: (r: Run) => boolean) => {
  const base = results.filter((r) => r.arm === "search" && keep(r));
  for (const arm of ARMS) {
    const rs = results.filter((r) => r.arm === arm && keep(r)), v = (f: (r: Run) => number, d = 0) => `${mean(rs, f).toFixed(d)}${arm === "search" ? "" : ` (${(100 * (mean(rs, f) / mean(base, f) - 1)).toFixed(0)}%)`}`;
    console.log(`${name.padEnd(18)} ${arm.padEnd(8)} n${rs.length} ok ${rs.filter((r) => r.ok).length} | calls ${v(count, 1)} | turns ${v((r) => r.turns, 1)} | tokens ${v((r) => r.context)} | task tokens ${v((r) => r.task_tokens)} | $${v((r) => r.usd, 3)} | ${v((r) => r.ms / 1000)} s | chars callmap ${mean(rs, (r) => r.chars.callmap).toFixed(0)}, other ${mean(rs, (r) => r.chars.other).toFixed(0)} | key ${rs.reduce((a, r) => a + r.score, 0)}/${rs.reduce((a, r) => a + r.of, 0)}`);
  }
};
for (const t of TASKS) { for (const m of MODELS) line(`${t.id} ${m.split("-")[1]}`, (r) => r.task === t.id && r.model === m); line(t.id, (r) => r.task === t.id); }
line("all", () => true);
