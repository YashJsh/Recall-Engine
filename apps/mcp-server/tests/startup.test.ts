import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectRecallEngine } from "@recall/engine";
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

  it("extracts its own user's messages by polling, new and left over, and never another user's", async () => {
    const tenant = `mcp-worker-test-${randomUUID()}`;
    // Stands in for the LLM API: every message has nothing worth saving.
    const llm = createServer((request, response) => {
      request.resume();
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { content: '{"facts":[]}' }, finish_reason: "stop" }] }));
    });
    await new Promise<void>((resolve) => llm.listen(0, "127.0.0.1", resolve));
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const engine = await connectRecallEngine();
    const client = new Client({ name: "recall-mcp-worker-test", version: "0.0.0" });
    const pending = async () => (await pool.query(
      `SELECT m."content" FROM "ConversationMessage" m JOIN "Tenant" t ON t."id" = m."tenantId"
       WHERE t."externalId" = $1 AND m."pendingExtraction"`, [tenant],
    )).rows.map((row) => row.content as string).sort();
    const untilPending = async (expected: string[]) => {
      const deadline = Date.now() + 20_000;
      while (JSON.stringify(await pending()) !== JSON.stringify(expected)) {
        assert.ok(Date.now() < deadline, `still pending: ${await pending()}`);
        await sleep(50);
      }
    };

    try {
      for (const user of ["owner", "other"]) {
        const scope = await engine.identities.ensureScope({ tenant, userExternalId: user, sessionExternalId: "earlier" });
        const conversation = await engine.conversations.create(scope);
        await engine.conversations.appendMessages(scope, conversation.id, [{ role: "user", content: `Left over from ${user}.` }]);
      }
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [serverEntry],
        env: {
          ...process.env, RECALL_TENANT: tenant, RECALL_USER: "owner",
          RECALL_LLM_BASE_URL: `http://127.0.0.1:${(llm.address() as AddressInfo).port}`, RECALL_LLM_API_KEY: "test",
        } as Record<string, string>,
        stderr: "ignore",
      }));
      await untilPending(["Left over from other."]);

      await client.callTool({ name: "sync_turn", arguments: { messages: [{ role: "user", content: "A new one." }] } });
      await untilPending(["Left over from other."]);
    } finally {
      await client.close();
      await engine.close();
      llm.close();
      await pool.query('DELETE FROM "Tenant" WHERE "externalId" = $1', [tenant]);
      await pool.end();
    }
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
