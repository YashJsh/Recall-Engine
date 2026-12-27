# Add an MCP server as a second entry point over the in-process library

Agents such as Claude Code, Claude Desktop, and Cursor can't import our TypeScript library: their code isn't ours to change, and they reach outside capabilities through MCP. So we add `@recall/mcp-server`, a local stdio MCP server that agents launch themselves. It is a second entry point, not a replacement: it imports `@recall/engine` in process, exactly as a host application does, and turns each MCP tool call into engine calls.

ADR-0001 still holds for the library. Recall Engine stays an in-process library that owns memory storage and orchestration. The MCP server is one more host application of it, and holds no memory logic of its own, so a future HTTP adapter can reuse the engine the same way without copying anything.

## Consequences
- Identity is set once by whoever installs the server (environment variables, defaulting to the `local` tenant and the OS username) and resolved through `identities.ensureScope` at startup. Tools never take identity arguments, so a confused or prompt-injected agent can't reach anyone else's memory.
- Each server process is one MCP session and gets a fresh session external ID. Its `sync_turn` calls write to one transcript conversation, created on the first call. The agent runs its own model, so the server never calls one to answer; it re-sends recent messages and Recall skips any it already has. The engine's extraction worker, limited to this user, extracts those messages in the background (pending extraction), so the agent never waits on a model call.
- stdout belongs to the MCP protocol. All logging goes to stderr, and dependencies must not write to stdout.
- v1 runs from the repo (`node <repo>/apps/mcp-server/dist/index.js`) and changes its working directory to the repo root, because the engine reads `.env` and caches the embedding model relative to the working directory. It is not published to npm.
- Each server process opens its own PostgreSQL, Redis, and Qdrant connections. Several agents running at once means several connection sets; fine for local use.
