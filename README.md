# Recall Engine

**Memory infrastructure for AI agents.** Recall Engine is a TypeScript library that a host application imports so its assistant can remember: what is happening right now, what happened before, and what is true about the user. The host app keeps full control of its own chat model. Recall Engine handles storing, extracting and recalling memory around each turn.

## What we are building

An agent that feels like it *knows* you: it remembers your preferences, recalls what happened to you and when, and keeps track of the task in hand, without the host app writing any memory logic.

The design is modelled on how people remember:

| Layer | What it holds | Example | Lifetime | Store |
|---|---|---|---|---|
| **Working memory** | State of the current task | "Drafting the API section of https://example.com/spec" | Minutes (30 min TTL) | Redis |
| **Episodic memory** | Dated events in the user's life | "Broke their leg on 2026-11-26, bedridden ~2 months" | Long-term | Postgres + Qdrant |
| **Semantic memory** | Lasting facts and preferences | "The user is vegetarian" | Long-term, can be superseded | Postgres + Qdrant |
| **Transcript** *(not a memory)* | Every message, verbatim; the source of truth that memories cite | the raw chat | Permanent | Postgres |

The transcript is kept separate from episodic memory on purpose: messages are evidence, while episodes are distilled, dated memories that cite that evidence.

## What we have built

| Capability | Status |
|---|---|
| Transcript: ordered, tenant-scoped messages with safe concurrent appends | ✅ |
| Prompt token budget: leaves out the oldest messages when a chat outgrows it | ✅ |
| Working memory: Redis notes with a token budget, priority eviction and TTL | ✅ |
| Semantic memory: automatic fact extraction, de-duplication and supersession | ✅ |
| Write gate: the extractor classifies each candidate (`fact` / `event` / `task` / `request`) and scores its durability, so only memories worth keeping are saved | ✅ |
| Episodic memory: event episodes with absolute dates ("last Friday" → `2026-11-20`) | ✅ |
| Recall: relevant facts and dated episodes injected into every prompt | ✅ |
| Memory Lab: a Next.js demo for watching memory turn by turn | ✅ |
| Automatic routing of `task` items into working memory | ⏳ planned |
| Date-range recall ("what happened last week?") | ⏳ planned |

## Architecture

### Components

```mermaid
flowchart LR
  subgraph Host["Host application"]
    UI[Chat UI] --> API[Chat handler]
    API --> LLM[Host chat model]
  end

  subgraph Recall["Recall Engine (in-process library)"]
    Turn[Turn lifecycle<br/>prepareTurn / completeTurn]
    Prompt[Prompt builder<br/>+ token budget]
    Extract[Extractor<br/>one LLM call per turn]
    Route{Write gate<br/>kind + durability}
    Retrieve[Retrieval<br/>facts + episodes]
  end

  subgraph Stores["Storage"]
    PG[(PostgreSQL<br/>transcript, facts, episodes)]
    QD[(Qdrant<br/>fact + episode vectors)]
    RD[(Redis<br/>working memory)]
  end

  LLM[[LLM: gpt-oss-120b on Bedrock<br/>extraction, comparison]]
  Embed[[FastEmbed<br/>local embeddings]]

  API -- prepareTurn --> Turn
  API -- completeTurn --> Turn
  API -- task notes --> RD
  Turn --> Prompt --> Retrieve
  Turn --> Extract --> Route
  Retrieve --> QD
  Retrieve --> PG
  Route -- fact --> PG
  Route -- event --> PG
  Route -. vectors .-> QD
  Turn --> PG
  Extract --> LLM
  Retrieve --> Embed
```

The host app owns the conversation model. Recall Engine runs inside the host's process as a library, not as a separate service, and talks to three stores. PostgreSQL is always the source of truth; Qdrant only holds vectors for search, and every search hit is re-checked in PostgreSQL.

### One conversation turn

```mermaid
sequenceDiagram
  autonumber
  participant Host as Host app
  participant RE as Recall Engine
  participant PG as PostgreSQL
  participant QD as Qdrant
  participant LLM as Host chat model
  participant X as Extractor (LLM)

  Host->>RE: prepareTurn(user message)
  RE->>PG: save user message (transcript)
  RE->>QD: search relevant facts (top 5, ≥0.5) and episodes (top 3, ≥0.6)
  RE->>PG: verify hits, load text
  RE->>PG: load the newest messages that fit the token budget
  RE-->>Host: prompt = system + facts + dated episodes + history
  Host->>LLM: prompt
  LLM-->>Host: answer
  Host->>RE: completeTurn(answer)
  RE->>PG: save answer (transcript)
  RE->>X: newest user message (+4 earlier as context, + today's date)
  X-->>RE: candidates {kind, durability, occurredAt, validUntil}
  RE->>RE: write gate (routing)
  RE->>PG: save facts / episodes
  RE->>QD: index vectors
  RE-->>Host: answer + what was saved / skipped
```

### The write gate

Every candidate the extractor returns is routed by code, not by the LLM:

```mermaid
flowchart TD
  C[Candidate from the newest user message] --> K{kind?}
  K -- fact --> F{durability ≥ 0.7?}
  F -- yes --> CMP[Compare with similar facts<br/>same / new / update]
  CMP --> SEM[(Semantic memory)]
  F -- no --> SKIP[Skipped: low_durability]
  K -- event --> E{durability ≥ 0.3?}
  E -- yes --> EPI[(Episodic memory<br/>with occurredAt)]
  E -- no --> SKIP2[Skipped: low_durability]
  K -- task / request --> SKIP3[Skipped: not_a_fact]
```

Durability is calibrated in the extractor prompt. Life milestones (a promotion, an injury, a big payout) score 0.7+, notable events (finishing a course) 0.3–0.6, and routine events (coffee, a daily run) under 0.1.

| Message | Result |
|---|---|
| "I got promoted last Friday" | episode, `2026-11-20` |
| "I had my biggest payout today, 10k" | episode, durability ~0.8 |
| "I'm vegetarian" | semantic fact |
| "I had coffee this morning" | skipped (trivial) |
| "Give me a fun fact today" | skipped (request) |

## Quick start

Requires Node.js, Docker, and an Amazon Bedrock API key (or any OpenAI-compatible provider, e.g. Groq).

```sh
cp .env.example .env          # set RECALL_LLM_API_KEY
pnpm install
pnpm db:up && pnpm qdrant:up   # PostgreSQL + Qdrant (also run Redis on 127.0.0.1:6379)
pnpm db:migrate
pnpm build                     # builds @recall/engine first, then the apps
```

This is a pnpm workspace. One `.env` at the repository root is shared by every package.

### Use it from your app

```ts
import { connectRecallEngine } from "@recall/engine";

const recall = await connectRecallEngine();          // once, at startup
const scope = { tenantId, userId, sessionId };

const conversation = await recall.conversations.create(scope);
const prepared = await recall.conversations.prepareTurn({
  scope,
  conversationId: conversation.id,
  systemPrompt: "You are a helpful assistant.",
  userMessage: "When did I get promoted?",
});

const answer = await yourModel.complete(prepared.prompt.messages); // your own LLM

const completed = await recall.conversations.completeTurn({
  scope,
  preparedTurn: prepared,
  assistantContent: answer,
});
// completed.semanticMemory.result → saved facts, savedEpisodes, skipped (with reasons)

await recall.close();                                // on shutdown
```

Retry failed extractions, and extract messages saved by `appendMessages` or `saveTurnAndRecall`, with the background worker:

```ts
const worker = recall.startExtractionWorker();       // all users; { scope } limits it to one
await worker.stop();                                 // optional: recall.close() stops it too
```

- Off unless you start it. It polls PostgreSQL at once, then 5 seconds (`pollMs`) after each run finishes. An empty poll is one cheap indexed query.
- It needs a process that keeps running, such as a server or a worker script. In serverless functions, call `semanticMemory.processPendingExtractions(scope)` on a schedule instead.
- Several workers can run at once, in one process or many: each message is claimed first.
- `stop(timeoutMs)` waits for the model call in progress (default 10 seconds). Unfinished messages stay pending.
- It logs to stderr; pass `log` to change that.

Get the `scope` from your own IDs with `recall.identities.ensureScope({ tenant, userExternalId, sessionExternalId })`. It creates the rows on first use and returns the same scope every time after.

Other operations: `recall.conversations.appendMessages` and `saveTurnAndRecall` (save messages and return relevant memories, for clients that run their own model; they stay pending until the worker extracts them), `recall.workingMemory.*` (task notes), `recall.semanticMemory.*` (retrieve, getById, listProfile, saveFact, extractAndSave, processPendingExtractions), and `recall.episodicMemory.*` (retrieve, list, saveEvent).

### Use it from Claude Code (MCP)

`@recall/mcp-server` gives MCP agents your memory: they sync each turn and search what you've told them. It runs from this repo over stdio. After the quick start (infrastructure up, `pnpm build`), register it once:

```sh
claude mcp add recall --scope user \
  -e RECALL_USER=your-name \
  -- node /absolute/path/to/this/repo/apps/mcp-server/dist/index.js
```

- `RECALL_TENANT` (default `local`) and `RECALL_USER` (default: your OS username) choose whose memory it uses. Use the same values in every client (Claude Code, Cursor, Claude Desktop) to share one memory.
- The server reads the repo's root `.env` itself, wherever the client launches it from. Variables set in the client config win.
- Tools (none takes an identity):
  - `sync_turn({ messages })`: the agent calls it at the start of every user message with up to 20 recent messages, ending with the user's new one. It saves them to one transcript conversation per MCP session (messages already saved are skipped) and returns memories relevant to the new message. The extraction worker saves new facts and events in the background (it polls every 5 seconds), so they show up in later turns and sessions.
  - `recall({ query, limit? })` searches facts and past events.
  - `list_episodes({ limit? })` lists recent events, newest first.
- Each session starts already knowing you: the server instructions carry your facts (every category, newest first, up to 20 facts / about 500 tokens), read once when the client connects. Facts learned mid-session show up in the next session; `recall` finds them sooner. This only affects MCP sessions, not apps that use the engine directly.
- The worker only processes this user's messages. Its first poll is at startup, catching up on messages an earlier session saved but didn't extract (e.g. it was closed mid-way). On shutdown the server waits up to 10 s for a running extraction. A failed message waits 1, 2, 4, then 8 minutes between tries, and is retried by the first poll after its wait.
- Logs go to stderr. If PostgreSQL, Redis, or Qdrant is down, the server exits with a message saying how to start them.

To read the Memory Lab demo's memory, use its identity: `-e RECALL_TENANT=recall-engine-next-demo -e RECALL_USER=recall-engine-next-demo-user`.

### Run the Memory Lab demo

```sh
pnpm build                  # the demo uses the engine's built output
cd apps/next-demo
set -a && . ../../.env && set +a && pnpm dev     # http://127.0.0.1:3000
```

Chat on the left. The inspector on the right shows the exact prompt, recalled memories, and what each turn saved or skipped. `/architecture` has an illustrated explainer.

## Configuration

Set these as environment variables, or pass the matching option to `connectRecallEngine`.

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | *required* | PostgreSQL |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Working memory |
| `QDRANT_URL` | `http://127.0.0.1:6333` | Vector search |
| `QDRANT_COLLECTION` / `QDRANT_EPISODE_COLLECTION` | `semantic_memories` / `episodes` | Vector collections |
| `RECALL_LLM_API_KEY` | *required for extraction* | Key for the engine's LLM (extraction, comparison) |
| `RECALL_LLM_BASE_URL` | `https://bedrock-mantle.us-east-1.api.aws/v1` | Any OpenAI-compatible API; Groq: `https://api.groq.com/openai/v1` |
| `RECALL_LLM_MODEL` | `openai.gpt-oss-120b` | On Groq: `openai/gpt-oss-120b` |
| `RECALL_CONTEXT_INPUT_TOKEN_BUDGET` | 12000 | Prompt budget; the oldest messages that don't fit are left out |
| `RECALL_WORKING_MEMORY_TOKEN_BUDGET` / `_SESSION_TTL_MS` | 4000 / 1800000 | Working memory limits |
| `RECALL_SEMANTIC_MEMORY_TOP_K` / `_SCORE_THRESHOLD` | 5 / 0.5 | Fact recall |
| `RECALL_SEMANTIC_MEMORY_DURABILITY_THRESHOLD` | 0.7 | Minimum durability to save a fact |
| `RECALL_EPISODIC_MEMORY_TOP_K` / `_SCORE_THRESHOLD` | 3 / 0.6 | Episode recall |
| `RECALL_EPISODIC_MEMORY_EVENT_DURABILITY_THRESHOLD` | 0.3 | Minimum durability to save an event |

Option only: `extractionRetryDelaysMs`, the waits before each retry of a failed extraction (default 1, 2, 4 and 8 minutes). `completeTurn` leaves a message pending when its extraction fails; the extraction worker (`startExtractionWorker`) retries it, or call `semanticMemory.processPendingExtractions` yourself.

## Project layout

```
packages/engine/                   @recall/engine, the library
  prisma/                          schema and migrations
  src/
    index.ts                       public exports
    engine/                        connectRecallEngine, public types, option parsing
    turn/                          prepareTurn / completeTurn lifecycle, prompt building
    transcript/                    messages, prompt history within the token budget
    extraction/                    newest user message → fact/event candidates → routed
    semantic-memory/               facts: save, supersede, retrieve, compare
    episodic-memory/               episodes: save events, retrieve, list
    working-memory/                Redis task notes
    prompts/                       LLM prompts, one file each
    memory-index/                  vector index, verified retrieval, shared scope/source checks
    infrastructure/                PostgreSQL and Redis clients
    generated/                     Prisma client (generated)
  tests/                           mirrors src/
apps/next-demo/                    @recall/next-demo, Memory Lab (Next.js)
apps/mcp-server/                   @recall/mcp-server, MCP server for agents (stdio)
compose.yaml, .env                 shared infrastructure and configuration
docs/flow.md                       codebase guide + step-by-step turn flow
```

## Testing

```sh
pnpm test               # working memory (Redis)
pnpm test:episodic      # everything else (PostgreSQL; LLM and vector calls are faked)
pnpm test:demo          # demo integration test (run `pnpm build` first)
pnpm test:mcp           # MCP server: protocol tests (real engine) and stdio startup
```

Run the PostgreSQL suite with the demo server stopped: one test counts open database connections.

## Further reading

- [`docs/flow.md`](docs/flow.md): codebase guide (folder map, where to change things) and the turn flow in detail
- [`IMPROVEMENTS.md`](IMPROVEMENTS.md): deferred improvements
