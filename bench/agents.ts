// A/B: the same questions, the same model, the same built-in search tools. One arm also has callmap.
// Answers are scored against keys collected by reading the source with grep, never with callmap.
// Starts two headless Claude runs per task and repetition and spends real tokens (capped at $0.30 per run).
//   node bench/agents.ts <corpus dir> <callmap checkout> <out.json> [reps] [model] [task ids, comma separated]
// The corpus dir holds shallow clones: django a recent main, httpx e347fb5, hono 602ee77. The line
// numbers in the keys belong to those commits.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const [corpus, tool, out, reps = "3", model = "claude-sonnet-5-6", only] = process.argv.slice(2) as string[];
if (!corpus || !tool || !out) throw new Error("usage: node bench/agents.ts <corpus dir> <callmap checkout> <out.json> [reps] [model]");
interface Task { id: string; repo: string; q: string; want: RegExp[]; avoid?: RegExp[]; fresh?: true }
const at = (f: string, l: number) => { const p = f.replace(/[.]/g, "\\."); return new RegExp(`${p}[^\\n]{0,80}?\\b${l}\\b|\\b${l}\\b[^\\n]{0,40}${p}`); };
const TASKS: Task[] = [
  { id: "behaviour", repo: "httpx", q: "When a client follows a redirect, what decides whether the Authorization header is dropped? Name the functions involved with file:line and state the exact condition.",
    want: [/_redirect_headers/, /_same_origin/, /_is_https_redirect/, /443/] },
  { id: "trace", repo: "django", q: "Trace the call chain from Model.save() on a new, plain instance down to the method that executes the INSERT statement. List every function in order with file:line.",
    want: [/save_base/, /_save_table/, /_do_insert/, /_insert\b/, /SQLInsertCompiler/, at("compiler.py", 1925)] },
  { id: "signature", repo: "django", q: "I am going to change the signature of Field.get_db_prep_save. List every override and every call site in the django/ package (not tests) that I must update, each as file:line on its own line.",
    want: [at("array.py", 142), at("related.py", 1272), at("fields/__init__.py", 2905), at("json.py", 107), at("array.py", 144), at("schema.py", 502), at("expressions.py", 1177), at("related.py", 1282), at("json.py", 121), at("compiler.py", 1747), at("compiler.py", 2076)] },
  { id: "dispatch", repo: "hono", q: "I am going to change the return type of the match method of the Router interface. List every place in src/ (not tests) that calls match on a router, each as file:line on its own line. Do not list String.match or other unrelated match methods.",
    want: [at("hono-base.ts", 358), at("combine/index.ts", 174), at("method-not-allowed/index.ts", 121), at("dev/index.ts", 77), at("smart-router/router.ts", 38)],
    avoid: [at("cache/index.ts", 295), at("etag/index.ts", 34), at("trie.ts", 46)] },
  // Added before the second run, keys fixed before the changed tool was tried on them.
  { id: "common-py", repo: "django", fresh: true, q: "I am going to change the signature of Storage.delete (django.core.files.storage). List every override and every call on a storage object in the django/ package (not tests) that I must update, each as file:line on its own line. Do not list delete methods of models, querysets, caches or sessions.",
    want: [at("filesystem.py", 154), at("memory.py", 258), at("collectstatic.py", 288), at("collectstatic.py", 294), at("collectstatic.py", 346), at("staticfiles/storage.py", 462), at("staticfiles/storage.py", 471), at("staticfiles/storage.py", 590), at("fields/files.py", 120)],
    avoid: [at("forms/models.py", 807), at("admin/options.py", 1490), at("admin/options.py", 1486)] },
  { id: "common-ts", repo: "hono", fresh: true, q: "I am going to change the signature of the add method of the Router interface. List every place in src/ (not tests) that calls add on a router, each as file:line on its own line. Do not list Set.add or other unrelated add methods.",
    want: [at("hono-base.ts", 331), at("combine/index.ts", 166), at("method-not-allowed/index.ts", 99), at("pattern-router/router.ts", 33), at("prepared-router.ts", 105), at("smart-router/router.ts", 36)],
    avoid: [at("trie-router/node.ts", 49), at("ip-restriction/index.ts", 66), at("concurrent.ts", 40)] },
  { id: "hops", repo: "flask", fresh: true, q: "Trace how the session cookie gets written at the end of a request: from Flask.wsgi_app to the method that sets the cookie. List every function in order with file:line, and say under which condition the cookie is not written.",
    want: [/full_dispatch_request/, /finalize_request/, /process_response/, /save_session/, /should_set_cookie/, at("sessions.py", 337)] },
  // Added before receiver-name ranking was written. rank-signal is there because receiver names cannot help it.
  { id: "rank-cache", repo: "django", fresh: true, q: "I am going to change the signature of BaseCache.set (django.core.cache.backends.base). List every override and every call on a Django cache object in the django/ package (not tests/) that I must update, each as file:line on its own line. Do not list calls on third-party cache clients, Python sets, events or related managers.",
    want: [at("cache/backends/base.py", 284), at("cache/backends/base.py", 332), at("cache/backends/base.py", 382), at("backends/db.py", 107), at("dummy.py", 18), at("filebased.py", 30), at("filebased.py", 48), at("locmem.py", 52), at("memcached.py", 78), at("memcached.py", 173), at("memcached.py", 179), at("redis.py", 203), at("cached_db.py", 46), at("cached_db.py", 91), at("middleware/cache.py", 142), at("middleware/cache.py", 145), at("templatetags/cache.py", 54), at("utils/cache.py", 442), at("utils/cache.py", 447)],
    avoid: [at("memcached.py", 80), at("redis.py", 122), at("redis.py", 205), at("registry.py", 127)] },
  { id: "rank-session", repo: "django", fresh: true, q: "I am going to change the signature of SessionBase.save (django.contrib.sessions.backends.base). List every override and every call on a session store in the django/ package (not tests/) that I must update, each as file:line on its own line. Do not list save methods of models, forms or files.",
    want: [at("backends/cache.py", 57), at("backends/cache.py", 81), at("cached_db.py", 88), at("cached_db.py", 89), at("backends/db.py", 74), at("backends/db.py", 114), at("backends/file.py", 109), at("backends/file.py", 118), at("backends/file.py", 182), at("signed_cookies.py", 39), at("signed_cookies.py", 49), at("signed_cookies.py", 80), at("sessions/middleware.py", 62), at("test/client.py", 844), at("test/client.py", 920)],
    avoid: [at("base_session.py", 21), at("backends/db.py", 127), at("backends/db.py", 153)] },
  { id: "rank-field", repo: "django", fresh: true, q: "I am going to change the signature of the clean method of form fields (django.forms.fields.Field.clean). List every override and every call on a form field in the django/ package (not tests/) that I must update, each as file:line on its own line. Do not list clean methods of model fields, models, forms, formsets or validators.",
    want: [at("admin/options.py", 1392), at("gis/forms/fields.py", 78), at("gis/forms/fields.py", 84), at("array.py", 32), at("array.py", 33), at("array.py", 34), at("array.py", 211), at("array.py", 220), at("django/forms/fields.py", 275), at("django/forms/fields.py", 683), at("django/forms/fields.py", 702), at("django/forms/fields.py", 712), at("django/forms/fields.py", 943), at("django/forms/fields.py", 944), at("django/forms/fields.py", 1020), at("django/forms/fields.py", 1021), at("django/forms/fields.py", 1045), at("django/forms/fields.py", 1050), at("django/forms/fields.py", 1052), at("django/forms/fields.py", 1101), at("django/forms/fields.py", 1145), at("forms/models.py", 1407), at("forms/models.py", 1645), at("testcases.py", 932), at("testcases.py", 933), at("testcases.py", 937), at("testcases.py", 941), at("testcases.py", 947), at("testcases.py", 949)],
    avoid: [at("createsuperuser.py", 150), at("createsuperuser.py", 233), at("createsuperuser.py", 265), at("createsuperuser.py", 319), at("db/models/base.py", 1783)] },
  { id: "rank-signal", repo: "django", fresh: true, q: "I am going to change the signature of Signal.send (django.dispatch). List every call in the django/ package (not tests/) that I must update, each as file:line on its own line. Do not list send methods of email messages.",
    want: [at("auth/__init__.py", 142), at("auth/__init__.py", 198), at("auth/__init__.py", 240), at("handlers/exception.py", 141), at("handlers/exception.py", 168), at("wsgi.py", 122), at("management/sql.py", 32), at("management/sql.py", 52), at("backends/base/base.py", 259), at("db/models/base.py", 458), at("db/models/base.py", 518), at("db/models/base.py", 622), at("db/models/base.py", 982), at("db/models/base.py", 1017), at("deletion.py", 493), at("deletion.py", 542), at("related_descriptors.py", 1365), at("related_descriptors.py", 1378), at("related_descriptors.py", 1631), at("related_descriptors.py", 1657), at("related_descriptors.py", 1690), at("related_descriptors.py", 1710), at("response.py", 352), at("dummy.py", 24), at("immediate.py", 30), at("immediate.py", 38), at("immediate.py", 68), at("immediate.py", 72), at("test/client.py", 178), at("testcases.py", 1158), at("testcases.py", 1171), at("testcases.py", 1258), at("test/utils.py", 112), at("test/utils.py", 513), at("autoreload.py", 359), at("autoreload.py", 386)],
    avoid: [at("auth/forms.py", 417), at("mail/__init__.py", 184), at("mail/__init__.py", 324)] },
];
const CHOSEN = only ? TASKS.filter((t) => only.split(",").includes(t.id)) : TASKS;
interface Run { turns: number; task: string; arm: string; ok: boolean; score: number; wrong: number; tools: Record<string, number>; context: number; output: number; usd: number; ms: number; answer: string }

const SEARCH = ["Read", "Grep", "Glob", "Bash(rg:*)", "Bash(grep:*)", "Bash(sed -n:*)", "Bash(cat:*)", "Bash(head:*)", "Bash(ls:*)"];
function run(t: Task, arm: "search" | "callmap"): Promise<Run> {
  const root = join(corpus!, t.repo);
  const mcpServers = arm === "callmap" ? { callmap: { command: process.execPath, args: [join(tool!, "bin/callmap.js"), "mcp", "--root", root], env: process.env.CALLMAP_HOME ? { CALLMAP_HOME: process.env.CALLMAP_HOME } : {} } } : {};
  const args = ["-p", t.q, "--model", model, "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--setting-sources", "",
    "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers }), "--tools", "Read,Grep,Glob,Bash",
    "--allowedTools", [...SEARCH, "mcp__callmap__explore", "mcp__callmap__impact"].join(","), "--max-budget-usd", "0.3"];
  return new Promise((resolve) => {
    const child = spawn("claude", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
    let buf = "", final: any = {};
    const tools: Record<string, number> = {};
    child.stdout.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
        let m: any;
        try { m = JSON.parse(buf.slice(0, i)); } catch { continue; }
        if (m.type === "assistant") for (const c of m.message.content) if (c.type === "tool_use") tools[c.name] = (tools[c.name] ?? 0) + 1;
        if (m.type === "result") final = m;
      }
    });
    child.on("exit", () => {
      const u = final.usage ?? {}, a: string = final.result ?? "";
      resolve({
        turns: final.num_turns ?? 0, task: t.id, arm, ok: final.subtype === "success" && !final.is_error, tools, answer: a,
        score: t.want.filter((w) => w.test(a)).length / t.want.length, wrong: (t.avoid ?? []).filter((w) => w.test(a)).length,
        context: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
        output: u.output_tokens ?? 0, usd: final.total_cost_usd ?? 0, ms: final.duration_ms ?? 0,
      });
    });
  });
}

const ARMS = ["search", "callmap"] as const;
const jobs = Array.from({ length: Number(reps) }, () => CHOSEN.flatMap((t) => ARMS.map((a) => () => run(t, a)))).flat();
const results: Run[] = [];
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let j = jobs.shift(); j; j = jobs.shift()) { const r = await j(); if (!r.context) { console.error(`stopped: a run never reached the model (${r.answer || "no output"})`); process.exit(1); } results.push(r); writeFileSync(out, JSON.stringify(results, null, 1)); }
}));

const sum = (a: number[]) => a.reduce((x, y) => x + y, 0), med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? 0;
const calls = (r: Run) => sum(Object.values(r.tools));
const old = new Set(TASKS.filter((t) => !t.fresh).map((t) => t.id));
const inGroup = (r: Run, t: string) => t === "all" || (t === "first four" ? old.has(r.task) : t === "added later" ? !old.has(r.task) : r.task === t);
for (const t of [...CHOSEN.map((t) => t.id), "first four", "added later", "all"].filter((t) => results.some((r) => inGroup(r, t)))) for (const arm of ARMS) {
  const rs = results.filter((r) => r.arm === arm && inGroup(r, t));
  console.log(`${t.padEnd(10)} ${arm.padEnd(8)} finished ${rs.filter((r) => r.ok).length}/${rs.length}  score ${(100 * sum(rs.map((r) => r.score)) / rs.length).toFixed(0)}%  wrong ${sum(rs.map((r) => r.wrong))}  total $${sum(rs.map((r) => r.usd)).toFixed(3)}, context ${sum(rs.map((r) => r.context))}, calls ${sum(rs.map(calls))}, ${(sum(rs.map((r) => r.ms)) / 1000).toFixed(0)} s | median: calls ${med(rs.map(calls))}, context ${med(rs.map((r) => r.context))}, output ${med(rs.map((r) => r.output))}, $${med(rs.map((r) => r.usd)).toFixed(3)}, ${(med(rs.map((r) => r.ms)) / 1000).toFixed(0)} s`);
}
