// MCP over stdio: newline-delimited JSON-RPC. Two tools, because every tool description is re-sent on
// every turn of every conversation whether or not it is used.
import { createInterface } from "node:readline";
import { Graph } from "./sync.ts";
import { Query } from "./query.ts";

const TOOLS = [
  {
    name: "explore",
    description: "Find code by symbol name or by description. Returns the source of the best matches with line numbers, who uses them and what they call. Use instead of grep plus reading files. Reflects uncommitted edits.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Symbols (`Flask.dispatch_request`, `app.py:966`) and/or a few words describing the behaviour. Two symbols also return the call path between them; naming every function of a flow returns all their bodies at once." },
        max_tokens: { type: "integer", description: "Output budget. Default and maximum 6600." },
      },
      required: ["query"],
    },
  },
  {
    name: "impact",
    description: "List every use of a symbol, then what uses those, and the tests that reach it. Resolved by the type checker, not by text match; says explicitly when the list may be incomplete.",
    inputSchema: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "`name`, `Class.method` or `path/file.py:Class.method`" },
        depth: { type: "integer", description: "1 = direct uses only. Default 2." },
      },
      required: ["symbol"],
    },
  },
].map((t) => ({ ...t, annotations: { readOnlyHint: true, openWorldHint: false } }));

// Sent once per session. States what is guaranteed, so that not re-checking is a conclusion, not an order.
const INSTRUCTIONS = `callmap answers from a graph of the working tree, synced with disk before every answer.
- explore: for how something works, or where. Name both ends of a flow to get the route and its code in one call.
- impact: before changing a symbol. Lists each use with its code, then accounts for every line where the name appears as text. If nothing is unresolved, a further grep for that name adds nothing. If something is, those uses are ordered and grouped by receiver name: open only the ones the name leaves in doubt.
Source shown is current and numbered as in the file: treat it as already read. Edges marked ~ are guesses from the name; check those.
Covers Python and TypeScript/JavaScript code. Use text search for strings, comments, config and other languages.`;

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const PATIENCE_MS = 25_000; // a first index may take longer than a client is willing to wait

export async function serve(from: string, dbPath?: string) {
  const graph = new Graph(from, dbPath), query = new Query(graph.store, graph.root);
  const send = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  void graph.sync().catch((e) => console.error(`callmap: ${e.message}`)); // warm up before the first question

  const call = async (name: string, a: any): Promise<string> => {
    if (name !== "explore" && name !== "impact") throw new Error(`unknown tool ${name}`);
    const arg = name === "explore" ? a?.query : a?.symbol;
    if (typeof arg !== "string" || !arg.trim()) throw new Error(`${name} needs a non-empty "${name === "explore" ? "query" : "symbol"}" string`);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((r) => { timer = setTimeout(() => r(null), PATIENCE_MS); });
    const report = await Promise.race([graph.fresh(), late]);
    clearTimeout(timer);
    const pending = report ? report.pending : graph.store.get("SELECT count(*) n FROM sites WHERE status=0")!.n;
    let note = "";
    if (pending) note = `Note: ${pending} references are still being resolved, so use lists may be incomplete.\n`;
    if (report?.errors.length) note += `Note: ${report.errors.length} files had problems, first: ${report.errors[0]}\n`;
    return note + (name === "explore" ? query.explore(arg, clamp(a.max_tokens, 300, 6600, 6600)) : query.impact(arg, clamp(a.depth, 1, 5, 2)));
  };

  const handle = async (m: any) => {
    if (m.id === undefined || m.method === undefined) return; // notifications and stray responses
    try {
      if (m.method === "initialize") {
        const v = m.params?.protocolVersion;
        send({ id: m.id, result: { protocolVersion: PROTOCOLS.includes(v) ? v : PROTOCOLS[0], capabilities: { tools: {} }, instructions: INSTRUCTIONS, serverInfo: { name: "callmap", version: "0.1.0" } } });
      } else if (m.method === "ping") send({ id: m.id, result: {} });
      else if (m.method === "tools/list") send({ id: m.id, result: { tools: TOOLS } });
      else if (m.method === "tools/call") {
        try { send({ id: m.id, result: { content: [{ type: "text", text: await call(m.params?.name, m.params?.arguments) }] } }); }
        catch (e) { send({ id: m.id, result: { isError: true, content: [{ type: "text", text: (e as Error).message }] } }); }
      } else send({ id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } });
    } catch (e) { send({ id: m.id, error: { code: -32603, message: (e as Error).message } }); }
  };

  const inflight = new Set<Promise<void>>();
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    let m: any;
    try { m = JSON.parse(line); } catch { send({ id: null, error: { code: -32700, message: "parse error" } }); continue; }
    const p: Promise<void> = handle(m).finally(() => inflight.delete(p));
    inflight.add(p);
  }
  await Promise.all(inflight);
  await graph.close();
}

const clamp = (v: unknown, lo: number, hi: number, d: number) => (Number.isFinite(Number(v)) && v != null ? Math.min(hi, Math.max(lo, Math.trunc(Number(v)))) : d);
