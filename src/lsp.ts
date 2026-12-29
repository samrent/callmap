// Minimal LSP client. One question matters here: "where is the name at this position defined?"
// Any language server that answers it is a compiler-grade resolver, so nothing below is language specific.
import { spawn, type ChildProcess } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";

export interface Pos { line: number; character: number }
export interface Loc { path: string; line: number; col: number }

export interface ServerSpec {
  command: string;
  args: string[];
  settings?: Record<string, unknown>;
}

type Waiter = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class LspClient {
  private proc: ChildProcess;
  private buf: Buffer = Buffer.alloc(0);
  private seq = 0;
  private waiting = new Map<number, Waiter>();
  private root: string;
  private spec: ServerSpec;
  dead: Error | null = null;

  constructor(spec: ServerSpec, root: string) {
    this.spec = spec;
    this.root = root;
    this.proc = spawn(spec.command, spec.args, { cwd: root, stdio: ["pipe", "pipe", "ignore"] });
    this.proc.stdout!.on("data", (d: Buffer) => this.feed(d));
    this.proc.stdin!.on("error", (e) => this.die(e));
    this.proc.on("error", (e) => this.die(e));
    this.proc.on("exit", (c, s) => this.die(new Error(`language server exited (${c ?? s})`)));
  }

  private die(e: Error) {
    if (this.dead) return;
    this.dead = e;
    for (const w of this.waiting.values()) { clearTimeout(w.timer); w.reject(e); }
    this.waiting.clear();
  }

  private feed(d: Buffer) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      const h = this.buf.indexOf("\r\n\r\n");
      if (h < 0) return;
      const m = /content-length: *(\d+)/i.exec(this.buf.toString("latin1", 0, h));
      if (!m) return this.die(new Error("malformed LSP header"));
      const end = h + 4 + Number(m[1]);
      if (this.buf.length < end) return;
      const body = this.buf.toString("utf8", h + 4, end);
      this.buf = this.buf.subarray(end);
      this.dispatch(JSON.parse(body));
    }
  }

  private dispatch(msg: any) {
    if (msg.method !== undefined && msg.id !== undefined) {
      // Server-to-client request. Answer enough to keep the server moving.
      let result: unknown = null;
      if (msg.method === "workspace/configuration")
        result = msg.params.items.map((i: any) => section(this.spec.settings ?? {}, i.section));
      else if (msg.method === "workspace/workspaceFolders") result = this.folders();
      this.send({ id: msg.id, result });
      return;
    }
    const w = msg.id !== undefined ? this.waiting.get(msg.id) : undefined;
    if (!w) return;
    this.waiting.delete(msg.id);
    clearTimeout(w.timer);
    if (msg.error) w.reject(new Error(msg.error.message));
    else w.resolve(msg.result);
  }

  private send(m: object) {
    if (this.dead) return;
    const s = JSON.stringify({ jsonrpc: "2.0", ...m });
    this.proc.stdin!.write(`Content-Length: ${Buffer.byteLength(s)}\r\n\r\n${s}`);
  }

  request(method: string, params: unknown, timeoutMs = 60_000): Promise<any> {
    if (this.dead) return Promise.reject(this.dead);
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiting.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: unknown) { this.send({ method, params }); }

  private folders() { return [{ uri: pathToFileURL(this.root).href, name: "root" }]; }

  async start() {
    await this.request("initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(this.root).href,
      workspaceFolders: this.folders(),
      capabilities: {
        workspace: { configuration: true, workspaceFolders: true, didChangeWatchedFiles: { dynamicRegistration: true } },
        textDocument: { definition: { linkSupport: true }, synchronization: {} },
      },
    });
    this.notify("initialized", {});
    this.notify("workspace/didChangeConfiguration", { settings: this.spec.settings ?? {} });
  }

  open(path: string, languageId: string, text: string) {
    this.notify("textDocument/didOpen", { textDocument: { uri: pathToFileURL(path).href, languageId, version: 1, text } });
  }
  /** A file that exists only here. An answer that lands in it means the file it stands for. */
  private standIns = new Map<string, string>();
  standIn(path: string, languageId: string, text: string, to?: string) {
    if (to) this.standIns.set(path, to);
    this.open(path, languageId, text);
  }
  close(path: string) { this.notify("textDocument/didClose", { textDocument: { uri: pathToFileURL(path).href } }); }

  /** type: 1 created, 2 changed, 3 deleted */
  filesChanged(changes: { path: string; type: 1 | 2 | 3 }[]) {
    this.notify("workspace/didChangeWatchedFiles", {
      changes: changes.map((c) => ({ uri: pathToFileURL(c.path).href, type: c.type })),
    });
  }

  async definition(path: string, p: Pos): Promise<Loc[]> {
    const r = await this.request("textDocument/definition", { textDocument: { uri: pathToFileURL(path).href }, position: p });
    const out: Loc[] = [];
    for (const l of r ? (Array.isArray(r) ? r : [r]) : []) {
      const uri: string = l.targetUri ?? l.uri;
      const at: Pos = (l.targetSelectionRange ?? l.range).start;
      // Bundled library files come back with non-file schemes. They are outside the repo by definition.
      const file = uri.startsWith("file:") ? fileURLToPath(uri) : uri, real = this.standIns.get(file);
      out.push(real ? { path: real, line: 0, col: 0 } : { path: file, line: at.line, col: at.character });
    }
    return out;
  }

  async stop() {
    if (this.dead) return;
    try { await this.request("shutdown", null, 2000); this.notify("exit", null); } catch { /* it is going away regardless */ }
    this.proc.kill();
  }
}

function section(settings: Record<string, unknown>, name?: string): unknown {
  if (!name) return settings;
  let v: any = settings;
  for (const k of name.split(".")) v = v?.[k];
  return v ?? null;
}
