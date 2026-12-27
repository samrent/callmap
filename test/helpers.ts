import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Graph } from "../src/sync.ts";
import { Query } from "../src/query.ts";

export function project(files: Record<string, string>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "callmap-")));
  const write = (p: string, text: string) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text); };
  for (const [p, t] of Object.entries(files)) write(p, t);
  const graph = new Graph(root, ":memory:");
  return {
    root, write, graph, query: new Query(graph.store, root),
    remove: (p: string) => rmSync(join(root, p)),
    done: async () => { await graph.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

/** The graph's meaning, free of row ids, so two graphs can be compared. */
export function snapshot(g: Graph): string[] {
  const st = g.store;
  return [
    ...st.all("SELECT 'def '||d.key||' '||d.kind||' '||d.line||'-'||d.end||' '||d.sig||' in '||coalesce(p.key,'') r FROM defs d LEFT JOIN defs p ON p.id=d.parent"),
    ...st.all(`SELECT 'site '||f.path||':'||s.line||':'||s.col||' '||s.name||' '||s.role||' by '||c.key||' = '||s.status||' -> '||
      coalesce((SELECT group_concat(k,',') FROM (SELECT t.key k FROM edges e JOIN defs t ON t.id=e.dst WHERE e.site=s.id ORDER BY t.key)),'') r
      FROM sites s JOIN files f ON f.id=s.file JOIN defs c ON c.id=s.src`),
    ...st.all("SELECT 'text '||d.key||' '||s.name||'|'||s.body r FROM search s JOIN defs d ON d.id=s.rowid"),
    ...st.all("SELECT 'test '||path r FROM files WHERE test=1"),
    `orphans ${st.get("SELECT (SELECT count(*) FROM edges WHERE dst NOT IN (SELECT id FROM defs) OR site NOT IN (SELECT id FROM sites)) + (SELECT count(*) FROM anchors WHERE def NOT IN (SELECT id FROM defs)) + (SELECT count(*) FROM search WHERE rowid NOT IN (SELECT id FROM defs)) n")!.n}`,
  ].map((x: any) => x.r ?? x).sort();
}
