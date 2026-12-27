import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { connectRecallEngine, RecallEngineConnectionError, type RecallEngine } from "@recall/engine";
import { createRecallMcpServer } from "./server.js";

/** How long shutdown waits for a running extraction; what doesn't finish is caught up next start. */
const EXTRACTION_SHUTDOWN_TIMEOUT_MS = 10_000;

function log(message: string): void {
  process.stderr.write(`recall-mcp: ${message}\n`);
}

/** Identity comes only from the environment, never from tool arguments. */
function readIdentity(env: NodeJS.ProcessEnv): { tenant: string; user: string } {
  return {
    tenant: env.RECALL_TENANT?.trim() || "local",
    user: env.RECALL_USER?.trim() || userInfo().username,
  };
}

/** Connects the engine, resolves this session's memory scope, and serves MCP over stdio. */
export async function main(repoRoot: string): Promise<void> {
  const identity = readIdentity(process.env);

  let engine: RecallEngine;
  try {
    engine = await connectRecallEngine();
  } catch (error) {
    if (!(error instanceof RecallEngineConnectionError)) throw error;
    const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
    log(
      `could not connect to PostgreSQL, Redis, or Qdrant${cause}.\n`
      + `Start them from the Recall repo (${repoRoot}): pnpm db:up && pnpm qdrant:up\n`
      + "Redis is not in compose.yaml; start it yourself (e.g. docker run -d --name redis -p 6379:6379 redis)"
      + " or point REDIS_URL at a running one.",
    );
    // Safe to force here: the embedding model (whose native threads abort a forced exit) isn't loaded yet.
    process.exit(1);
  }

  let scope;
  try {
    // A fresh session external ID per process: each MCP session is its own Recall session.
    scope = await engine.identities.ensureScope({
      tenant: identity.tenant,
      userExternalId: identity.user,
      sessionExternalId: randomUUID(),
    });
  } catch (error) {
    log(`could not set up the memory scope: ${error instanceof Error ? error.message : String(error)}`);
    await engine.close().catch(() => undefined);
    process.exit(1);
  }

  const server = await createRecallMcpServer(engine, { scope, log });
  // Also catches up on messages an earlier process left pending. Only ever this user's.
  const extraction = engine.startExtractionWorker({ scope: { tenantId: scope.tenantId, userId: scope.userId }, log });

  let shuttingDown = false;
  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`shutting down (${reason})`);
    // Fallback only: if some handle keeps the event loop alive, don't hang forever. Unref'd, so it
    // never delays a normal exit.
    setTimeout(() => process.exit(process.exitCode ?? 0), EXTRACTION_SHUTDOWN_TIMEOUT_MS + 5_000).unref();
    await server.close().catch(() => undefined);
    if (!await extraction.stop(EXTRACTION_SHUTDOWN_TIMEOUT_MS)) {
      log("extraction still running at shutdown; the rest stays pending for the next start");
    }
    await engine.close().catch((error: unknown) => {
      log(`close failed: ${String(error)}`);
      process.exitCode = 1;
    });
    // No process.exit(): forcing an exit while the embedding model's native threads are alive
    // aborts the process (onnxruntime "mutex lock failed"). With every client closed, the
    // event loop empties and Node exits on its own.
    process.stdin.destroy();
  };
  process.stdin.on("end", () => void shutdown("stdin closed"));
  process.stdin.on("close", () => void shutdown("stdin closed"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await server.connect(new StdioServerTransport());
  log(`ready for user "${identity.user}" in tenant "${identity.tenant}"`);
}
