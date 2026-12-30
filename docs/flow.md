# Codebase guide and turn flow

Paths below are relative to `packages/engine/`, the library package of this pnpm workspace.

Start here if you are new to Recall Engine. Read `GLOSSARY.md` first: the folder names below use its terms.

## Where to start reading

1. `src/index.ts`: everything the package exports.
2. `src/engine/recall-engine.ts`: `connectRecallEngine` builds every module and returns the public API (`RecallEngine`, typed in `src/engine/types.ts`).
3. `src/turn/conversation-turn.ts`: `prepareTurn` / `completeTurn`, the main path through the code (walked through below).

## Folder map

| Folder | What it owns | Main entry points |
|---|---|---|
| `src/engine/` | Wiring, public API types, option parsing (explicit value, then env var, then default) | `connectRecallEngine`, `readOptions` |
| `src/turn/` | The conversation turn lifecycle and prompt assembly | `ConversationTurnMemoryService`, `ConversationPromptBuilder` |
| `src/transcript/` | Messages, compaction, compaction summaries (the transcript is a record, not a memory; ADR 0002) | `Transcript`, `ConversationContextCompactor`, `ConversationSummaryService` |
| `src/extraction/` | Turns the newest user message into fact/event candidates and routes them | `LlmSemanticFactExtractor`, `AutomaticSemanticMemoryService` |
| `src/semantic-memory/` | Durable facts: save, supersede, retrieve, compare | `SemanticMemory`, `LlmSemanticFactComparator` |
| `src/episodic-memory/` | Dated event episodes: save, retrieve, list | `EpisodicMemory` |
| `src/working-memory/` | Short-lived session notes in Redis | `RedisWorkingMemory` |
| `src/memory-index/` | Shared plumbing for both durable memory kinds: vector index, verified retrieval, memory scope and source checks | `QdrantVectorIndex`, `InMemoryVectorIndex`, `retrieveVerified`, `assertMemoryScope`, `findOwnedUserMessage` |
| `src/infrastructure/` | PostgreSQL and Redis clients | `createPostgresClient`, `connectRedis` |
| `src/generated/` | Prisma client, generated from `prisma/schema.prisma`; do not edit | |

Imports flow one way: nothing imports from a folder to its left. Semantic and episodic memory share scope checks, source-message checks and text normalisation through `src/memory-index/memory-scope.ts`.

```
engine → turn → transcript, extraction → semantic-memory, episodic-memory → memory-index, infrastructure
```

## Rules that hold everywhere

- **PostgreSQL is the source of truth.** Qdrant only finds candidates. Every retrieved fact or episode is re-checked in Postgres for scope, existence and status.
- **Every memory cites a user message** (`sourceMessageId`), checked when it is saved.
- **Memory scope:** the transcript and working memory are scoped to tenant + user + session. Semantic and episodic memory are scoped to tenant + user, so they span sessions.
- **Recall Engine never calls the chat model.** The host application does (ADR 0001). Recall Engine calls its own LLM (gpt-oss-120b on Bedrock by default, `RECALL_LLM_*`) only to extract, compare and summarize.

## Where to make common changes

| I want to… | Go to |
|---|---|
| change what gets remembered | `src/extraction/extractor.ts` (prompt), `src/extraction/extraction-service.ts` (thresholds, routing) |
| change how facts are deduped or superseded | `src/semantic-memory/fact-comparator.ts`, `SemanticMemory.save` |
| change how memories enter the prompt | `src/turn/prompt-builder.ts`, plus the `format*PromptContext` functions next to each memory kind |
| change the token budget or compaction | `src/transcript/compaction.ts`, defaults in `src/engine/options.ts` |
| add a public option | `src/engine/types.ts` (`RecallEngineOptions`), `src/engine/options.ts` (a top-k + score threshold pair goes through `retrievalSettings`) |
| change how episodes are deduped | `normalizeMemoryText` in `src/memory-index/memory-scope.ts`, the `Episode` unique key in `prisma/schema.prisma` (new migration) |
| add a new memory kind | copy the shape of `src/episodic-memory/` and reuse `src/memory-index/` |
| change the database schema | `prisma/schema.prisma`, then `pnpm db:migrate` (from the repo root) |

## Tests

`tests/` mirrors `src/`. Most tests use real PostgreSQL and `InMemoryVectorIndex` with the fake embedder in `tests/support/hashing-embedder.ts`, so they need no Qdrant and no LLM. `tests/memory-index/vector-index.test.ts` also runs against a real Qdrant when one is reachable. Commands are in the README.

# Turn flow (one chat turn)

## Step 1: `prepareTurn` (before the AI answers)
`ConversationTurnMemoryService.prepareTurn` in `src/turn/conversation-turn.ts` runs these in order.

1. **Save the user message** to Postgres `ConversationMessage` (`Transcript.appendMessage`, `src/transcript/transcript.ts`).
2. **Build the chat history** (`src/transcript/compaction.ts`):
   - Load this conversation's messages.
   - If the total is over 12k tokens, summarize the oldest messages into a `ConversationSummary` and keep the rest verbatim.
   - Otherwise send everything verbatim. Short chats therefore never get a summary.
3. **Retrieve semantic facts** (`SemanticMemory.retrieve`, `src/semantic-memory/semantic-memory.ts`):
   - Embed the user message and search Qdrant.
   - Keep the top 5 with similarity ≥ 0.5, then re-check each one in Postgres (`retrieveVerified`, `src/memory-index/verified-retrieval.ts`). Missing, superseded or out-of-scope facts are dropped.
4. **Retrieve episodes** (`EpisodicMemory.retrieve`, `src/episodic-memory/episodic-memory.ts`): the top 3 episodes with similarity ≥ 0.6, from the Qdrant `episodes` collection, then verified in Postgres.
5. **Build the prompt** (`ConversationPromptBuilder.build`, `src/turn/prompt-builder.ts`): system prompt + retrieved facts + dated episodes + history + the new message.

## Step 2: the host app calls its own LLM (`apps/next-demo/lib/chat-handler.ts`, relative to the repo root)
- The system prompt also includes the **working-memory notes** from Redis.
- The model may call these tools:
  - `save_temporary_note` writes a note to Redis (30-minute expiry). This is the **only** way anything reaches working memory.
  - `clear_temporary_notes` clears the notes, only when the user explicitly asks.
- The model writes its answer.

## Step 3: `completeTurn` (after the AI answers)
`ConversationTurnMemoryService.completeTurn` in `src/turn/conversation-turn.ts` runs these in order.

1. **Save the assistant message** to Postgres (`Transcript.appendAssistantReplyAfter`). The same transaction marks the user message pending extraction and claims it.
2. **Extract** (`LlmSemanticFactExtractor`, `src/extraction/extractor.ts`; routing in `AutomaticSemanticMemoryService.extractAndSave`, `src/extraction/extraction-service.ts`):
   - Send the newest user message as the target (written now), plus up to 4 earlier messages as context, to the engine's LLM.
   - Pending extraction (`PendingExtractions`, `src/extraction/pending-extractions.ts`) uses the same path but sends a batch of pending user messages from one conversation (at most `EXTRACTION_BATCH_LIMIT`) as targets in one call. Each target carries the date it was written. Context comes from the stored transcript: up to 4 messages before the first target, plus the messages between targets.
   - The prompt (`src/prompts/extraction.ts`) sets the reply format: a JSON array. The extractor reads it into `{content, category, kind, durability, occurredAt, validUntil, sourceMessageId}` for each candidate. A missing message ID is filled in when there is one target; in a batch it fails the reply. A candidate whose `sourceMessageId` is not one of the targets is skipped (`unsupported_source`).
   - Routing:
     - `kind = fact` with durability ≥ 0.7 goes on to the steps below (semantic memory). After its `validUntil` day it is kept, but left out of search, the profile and comparisons.
     - Facts and events both save `statedAt`, the source message's time.
     - `kind = event` with durability ≥ 0.3 is saved as an **event episode** (`EpisodicMemory.saveEvent`). Events skip the comparator. The same event text from the same user message is skipped (`duplicate_episode`), so retries are safe; mentioned again in another message, it is saved again.
     - Everything else is skipped.
3. **Compare** each fact with similar existing ones (`src/semantic-memory/fact-comparator.ts`). The result is one of:
   - skip: a duplicate
   - save new
   - supersede: replace the old fact
4. **Save** with `SemanticMemory.save`: it writes Postgres `SemanticMemory` (and marks the old fact superseded in the same transaction), then indexes it in Qdrant. If indexing fails, it throws `MemoryIndexError`; `reindex` repairs it.

If extraction fails, the turn still completes: `completeTurn` returns `semanticMemory.status = "failed"`. The message stays pending, and is retried after 1, 2, 4 and 8 minutes, then left alone. The retries come from the extraction worker (`ExtractionWorker`, `src/extraction/extraction-worker.ts`): `recall.startExtractionWorker()` polls for due messages every 5 seconds. It is off unless the host starts it (the MCP server does, for its own user). A host that can't keep a process running calls `processPendingExtractions` itself.

## Where each layer gets written

| Layer | Written by | When |
|---|---|---|
| Working (Redis) | the chat model's tool call | only if the model chooses to |
| Transcript messages (Postgres) | prepareTurn / completeTurn | every turn |
| Compaction summaries (Postgres) | compactor | only when history is over 12k tokens |
| Semantic (Postgres + Qdrant) | extractor | every turn |
| Episodic, events (Postgres + Qdrant) | extractor | every turn with an event |

## Known gaps
- **Date-range questions** ("what happened last week?") rely on relevance search only; there is no date filter.
- **Working memory depends on the chat model choosing to call a tool.**

## Routing

| kind | Destination |
|---|---|
| `fact` | semantic memory |
| `event` | episodic memory (event episode, with `occurredAt`) |
| `task` | dropped (working memory routing not built yet) |
| `request` | dropped |
