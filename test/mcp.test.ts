import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { project } from "./helpers.ts";

test("mcp: handshake, tools, errors, live edits, clean stdout", async () => {
  const p = project({ "a.py": "def one():\n    return 1\n" });
  const child = spawn(process.execPath, [join(import.meta.dirname, "../bin/callmap.js"), "mcp", "--root", p.root], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, CALLMAP_HOME: mkdtempSync(join(tmpdir(), "callmap-home-")) } });
  const waiting = new Map<number, (m: any) => void>();
  createInterface({ input: child.stdout }).on("line", (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
  let id = 0;
  const ask = (method: string, params?: object) => new Promise<any>((r) => { waiting.set(++id, r); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  try {
    const init = await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    child.stdin.write(`{"jsonrpc":"2.0","method":"notifications/initialized"}\n`);
    const list = await ask("tools/list");
    assert.deepEqual(list.result.tools.map((t: any) => t.name), ["explore", "impact"]);
    assert.ok(JSON.stringify(list.result).length < 1900, "tool schemas are paid for on every turn");
    p.write("b.py", "from a import one\n\ndef two():\n    return one()\n");
    const hit = await ask("tools/call", { name: "impact", arguments: { symbol: "one" } });
    assert.match(hit.result.content[0].text, /b\.py\n    4 two: return one\(\)/);
    assert.equal((await ask("tools/call", { name: "impact", arguments: {} })).result.isError, true);
    assert.equal((await ask("nope")).error.code, -32601);
  } finally {
    child.stdin.end();
    assert.equal(await new Promise((r) => child.on("exit", r)), 0, "exits when the client goes away");
    await p.done();
  }
});
