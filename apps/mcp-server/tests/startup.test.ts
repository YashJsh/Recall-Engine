import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Pool } from "pg";

// The built bin, as an MCP client would launch it. `pnpm test` builds it first.
const serverEntry = fileURLToPath(new URL("../../dist/index.js", import.meta.url));

function runServer(env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverEntry], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("Recall MCP server startup", () => {
  it("exits non-zero with a clear stderr message when the infrastructure is unreachable", async () => {
    const result = await runServer({
      ...process.env,
      DATABASE_URL: "postgresql://recall:recall@127.0.0.1:1/recall",
    });

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /could not connect to PostgreSQL, Redis, or Qdrant/);
    assert.match(result.stderr, /pnpm db:up && pnpm qdrant:up/);
    assert.equal(result.stdout, "", "stdout belongs to the MCP protocol");
  });

  it("serves MCP over stdio from any folder and shuts down when stdin closes", async () => {
    const tenant = `mcp-stdio-test-${randomUUID()}`;
    const launchFolder = await mkdtemp(join(tmpdir(), "recall-mcp-cwd-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      // MCP clients launch the server from the user's own project, not the Recall repo.
      cwd: launchFolder,
      env: { ...process.env, RECALL_TENANT: tenant, RECALL_USER: "stdio-user" } as Record<string, string>,
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (chunk) => { stderr += chunk; });
    const exited = new Promise<void>((resolve) => { transport.onclose = resolve; });
    const client = new Client({ name: "recall-mcp-stdio-test", version: "0.0.0" });
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });

    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const recalled = await client.callTool({ name: "recall", arguments: { query: "anything at all" } });

      assert.deepEqual(tools.map((tool) => tool.name).sort(), ["list_episodes", "recall", "sync_turn"]);
      assert.equal(recalled.isError, undefined);
      assert.match(stderr, /ready for user "stdio-user" in tenant "mcp-stdio-test-/);
    } finally {
      await client.close();
      await exited;
      await pool.query('DELETE FROM "Tenant" WHERE "externalId" = $1', [tenant]);
      await pool.end();
      await rm(launchFolder, { recursive: true, force: true });
    }
    assert.match(stderr, /shutting down \(stdin closed\)/);
  });

  for (const stop of ["stdin", "SIGTERM"] as const) {
    it(`exits with code 0 after serving a request when stopped by ${stop}`, async () => {
      const tenant = `mcp-exit-test-${randomUUID()}`;
      const child = spawn(process.execPath, [serverEntry], {
        env: { ...process.env, RECALL_TENANT: tenant, RECALL_USER: "exit-user" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.on("exit", (code, signal) => resolve({ code, signal }));
      });
      const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
      let stdout = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
        // Stop once the recall result (request id 2) arrives, so the embedding model is loaded.
        if (stdout.includes('"id":2')) {
          if (stop === "stdin") child.stdin.end();
          else child.kill("SIGTERM");
        }
      });

      send({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "exit-test", version: "0" } },
      });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "recall", arguments: { query: "anything" } } });

      const pool = new Pool({ connectionString: process.env.DATABASE_URL });
      try {
        assert.deepEqual(await exit, { code: 0, signal: null });
        // Even after the embedding model loads, stdout carries only JSON-RPC messages.
        for (const line of stdout.split("\n").filter(Boolean)) {
          assert.equal(JSON.parse(line).jsonrpc, "2.0", `non-protocol stdout: ${line}`);
        }
      } finally {
        await pool.query('DELETE FROM "Tenant" WHERE "externalId" = $1', [tenant]);
        await pool.end();
      }
    });
  }
});
