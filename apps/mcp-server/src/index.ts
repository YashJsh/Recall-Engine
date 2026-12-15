#!/usr/bin/env node
// stdout belongs to the MCP protocol: anything human-readable goes to stderr.
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// v1 runs from the repo. MCP clients launch the server from the user's own project folder, but the
// engine reads `.env` and caches the embedding model relative to the working directory, so run from
// the repo root instead. Values already in the environment (e.g. from the client config) still win.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
process.chdir(repoRoot);
if (existsSync(".env")) process.loadEnvFile(".env");

// Imported only after the working directory is set, because the engine loads `.env` on import.
const { main } = await import("./main.js");
await main(repoRoot);
