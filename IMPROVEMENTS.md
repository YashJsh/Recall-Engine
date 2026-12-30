# Future Improvements

## 1. Keep the conversation's original user prompt available during summarization

**Status:** Deferred until the project is complete. The current summary flow is acceptable for now.

### Current behavior

Each summary generation receives the previous summary and the newly selected messages. The original user prompt is available only if it is still in that message batch, or if earlier summaries preserved it accurately.

### Proposed improvement

Keep the conversation's initial user prompt (or a concise, explicitly confirmed statement of the user's original goal) as a durable context anchor. Include that anchor in every summary-generation request alongside the previous summary and newly selected messages. This should help later summaries preserve the reason the conversation began, even after many compaction rounds.

### End-of-project evaluation

Before and after implementing the anchor, run the same representative long conversations through both summary flows. Compare whether each final summary retains the original user goal, key constraints, and decisions. Record examples where the anchored version improves the result, makes no difference, or causes unwanted bias. Keep this as an evaluation first; decide whether to retain the change based on the observed summaries.

## 2. Enforce semantic-memory supersession links in PostgreSQL

**Status:** Deferred. `SemanticMemory` validates supersession targets, but the database does not enforce this relationship.

### Current behavior and risk

`SemanticMemory.supersedesMemoryId` is stored as a UUID and checked by the store against an active fact owned by the same tenant and user. A write that bypasses the store, such as direct SQL or a future code path using Prisma directly, could still create a dangling link or point to a fact owned by another user. The database would accept it, making the history chain unreliable.

### Proposed improvement

Add a self-relation with a composite foreign key from `(tenantId, userId, supersedesMemoryId)` to `(tenantId, userId, id)`. Define the deletion behavior deliberately so removing or retaining prior facts cannot silently break a chain. Add migration and integration coverage for a valid same-owner link, a missing predecessor, a cross-owner predecessor, and deletion behavior.

## 3. Preserve complete evidence for facts confirmed across turns

**Status:** Deferred until the semantic extraction and storage flows are evaluated together.

### Current behavior and risk

The extractor rewrites short confirmations into standalone facts. Its candidate and the current `SemanticMemory` record carry only one `sourceMessageId`. In the live sample, a combined Redis/PostgreSQL fact cited the user's short “Yes, that is the design I want” reply. The fact text made sense on its own, but following that one source message did not show what the user had confirmed.

A second live sample showed the prompt instruction is not enough to guarantee standalone facts. Given “I can remind you every Friday at 9 AM” followed by “Yes, Friday at 9 AM works,” the extractor returned “The user agrees to a reminder on Friday at 9 AM” instead of stating the reminder preference directly. We need to iterate on this behavior and test it with a small set of confirmation examples before relying on extracted candidates.

The prompt now includes explicit confirmation and correction examples. A follow-up live check returned “The user wants a weekly review reminder on Fridays at 9 AM” for the confirmation case, and “The user wants to use Redis directly for working memory” for a Redis correction. These two examples pass, but broader evaluation is still needed. The confirmation cites the confirming user message, while the correction cites the original user statement.

### Proposed improvement

Keep the fact text self-contained, and support multiple provenance references so a stored fact can point to the original user statement and later user confirmation. If assistant messages are retained to explain context, keep them explicitly separate from user evidence. Expand the confirmation/correction evaluation set and confirm a reviewer can understand both each fact and why it was extracted from its provenance.

## 4. Avoid saving the same fact across repeated extraction runs

**Status:** Partly addressed; semantic comparison now runs when Qdrant is configured.

### Current behavior and risk

`AutomaticSemanticMemoryService` searches Qdrant for up to five similar active facts for the same tenant/user and asks Groq whether each candidate is the same, new, updated, or uncertain. This avoids many repeated writes when the vector index is current. It does not provide a database idempotency guarantee if Qdrant is unavailable, stale, or omitted from service configuration.

### Proposed improvement

Before attaching automatic extraction to every turn, make indexing durable and retryable, then evaluate repeated mentions across separate calls. Add a database-level idempotency or reconciliation strategy for vector-index failures.

## 5. Keep PostgreSQL and Qdrant indexes in sync

**Status:** Deferred to a later iteration; the current app service writes PostgreSQL first, then Qdrant.

### Current behavior and risk

PostgreSQL is authoritative. If a Qdrant upsert fails after the PostgreSQL fact is created, the fact remains valid but is missing from semantic search. A supersession can also update PostgreSQL while the matching Qdrant status update fails, leaving an outdated vector searchable until it is repaired. PostgreSQL and Qdrant do not share a transaction, so they cannot be changed atomically at the exact same moment.

### Proposed improvement

Use a transactional outbox in PostgreSQL. In the same PostgreSQL transaction that creates a fact or supersedes an existing one, save durable work describing the required Qdrant upsert and status change. A retryable worker processes that work and marks it complete only after Qdrant confirms the change. Use the stable semantic-memory ID so retries are idempotent, and provide a reconciliation path to find and repair missing or stale vectors.

This gives recoverable eventual consistency: if Qdrant is unavailable, the PostgreSQL fact and its pending indexing work remain durable, and processing can resume later. PostgreSQL stays the source of truth; semantic search should continue verifying returned IDs and active status against PostgreSQL. This does not provide instantaneous all-or-nothing commits across both systems, because they do not participate in one shared transaction.

### Recovery evaluation

Test failures after the PostgreSQL transaction, during the Qdrant upsert, and after Qdrant succeeds but before the outbox item is marked complete. Confirm retries do not create duplicate vectors, superseded facts stop appearing as active after recovery, and reconciliation repairs a deliberately missing or stale vector.

## 6. Reevaluate which database is authoritative for semantic memories

**Status:** Deferred. PostgreSQL is the source of truth for the current design; Qdrant is a semantic search index.

### Why PostgreSQL is authoritative today

Qdrant finds likely matches, while PostgreSQL verifies the fact ID, tenant/user ownership, current status, exact text, and provenance before the fact is used. This keeps the searchable index from becoming the only place that can explain or validate a remembered fact. It also means a stale Qdrant result can be rejected after a fact is superseded in PostgreSQL.

### Alternative to evaluate

Consider storing and serving the canonical fact content directly from Qdrant, which could remove the PostgreSQL lookup from retrieval and simplify reads. That would also make Qdrant consistency and backup/recovery behavior part of the correctness boundary: a stale payload could give the model an outdated fact, and PostgreSQL could no longer independently confirm the current text and status.

### Evaluation before changing the choice

After the retrieval and recovery flows are implemented, compare both designs for read latency, ownership/status guarantees, supersession behavior, provenance traceability, tenant isolation, backup/restore, and recovery after partial writes. Decide whether the simpler read is worth making the vector database authoritative, and document which system owns fact history if the design changes. Do not remove PostgreSQL's semantic-memory records until this evaluation is complete.

## 7. Automatic memory in Claude Code through hooks

**Status:** Deferred until the MCP server (v1) ships. Decided while designing MCP support.

### Current behavior and risk

MCP servers cannot add context to the prompt on their own. They answer only when the agent calls a tool. In v1, push-like behavior comes from two places: the user's profile placed in the server instructions at startup, and `sync_turn` returning relevant memories. Both still depend on the client honoring instructions and on the agent remembering to call `sync_turn`. An agent that skips the call misses relevant memories, and its messages are never captured.

### Proposed improvement

Ship a Claude Code plugin that uses hooks, so memory works without the agent deciding anything:

- `SessionStart`: inject the user's profile facts.
- `UserPromptSubmit`: search memory with the user's prompt and inject the results. This matches what `prepareTurn` does for library hosts.
- Session end (`Stop`/`SessionEnd`): send the new transcript messages to the ingest pipeline.

Hooks must have short timeouts and fail open: if Recall is slow or down, the session continues without memory. Keep the MCP tools for clients without hooks. Supermemory's Claude Code plugin is a reference for this split.

## 8. HTTP API for apps not written in TypeScript

**Status:** Proposed; comes after MCP. Today only TypeScript hosts that import the library can use Recall Engine.

### Proposed improvement

Add `apps/http-server` as another thin adapter over `@recall/engine`, so Python, mobile, or other backends can connect. Mem0, Zep, and Supermemory all offer a REST API as their main integration, with MCP as an extra. Keep the logic for `sync_turn`, `recall`, and the profile in one shared layer used by both the MCP and HTTP adapters, so they cannot drift. Where that shared layer lives (the engine package or a separate package) is still to be decided.

## 9. Remote MCP over Streamable HTTP with authenticated scope

**Status:** Deferred. v1 uses stdio only, with tenant and user fixed by server config (`RECALL_TENANT_ID`, `RECALL_USER_ID`).

### Proposed improvement

Add a Streamable HTTP transport through the transport-agnostic `createRecallMcpServer(engine, scope)` factory. Once one server serves many users, scope must come from authentication (such as an OAuth or API-key token mapped to tenant and user), never from environment variables or tool arguments. Design the auth flow and per-request scope before exposing the server beyond localhost.

Planned identity model:

- **Tenant comes from an API key.** Tenants are provisioned on purpose, and each gets a key. Every request sends `Authorization: Bearer <key>`, and the server resolves the tenant from it. A caller can't claim another tenant without holding that tenant's key.
- **User comes from the app's trusted backend.** The backend holds the key and passes the user's external ID with each request. Users are created inside the tenant the first time they're seen, the way Mem0 handles `user_id`.
- **Remote MCP in hosted clients (Claude.ai, ChatGPT)** uses an OAuth login, and the token resolves to the tenant and user.
- The LLM never supplies an identity, whatever the transport.

## 10. Publish the MCP server to npm

**Status:** Deferred until the tool API settles. In v1, clients run `node <repo>/apps/mcp-server/dist/index.js` against local Docker infrastructure.

### Proposed improvement

Publish `@recall/mcp-server` so clients can launch it with `npx`. This needs stable tool names and schemas, a versioning policy, a documented env and config contract, and clear startup errors when Postgres, Redis, or Qdrant can't be reached.

## 11. Review the quality of batch and multi-target extraction

**Status:** Marked for review. v1 changes the extractor to read several pending user messages in one Groq call, with context loaded from the database.

### Risk to evaluate

The extractor was built and tuned for one target message per call. With several targets, the model may attach a fact to the wrong `sourceMessageId`, miss facts in the middle messages, or merge facts from different messages. Context from the database is only as complete as what the agent ingested, so sparse ingests give thin context.

### Evaluation

Run the same conversations through single-target and multi-target extraction. Compare which facts were found, whether each cites the right source, and the Groq cost. Set or adjust the batch-size cap (`EXTRACTION_BATCH_LIMIT`) from those results.

Known gaps left for this evaluation:

- **Citations to the wrong target.** The code checks only that a candidate cites *some* target in the batch, not the right one. A true fact can be saved pointing at the wrong message. Count how often this happens. If it's frequent, add a guard such as asking the model for a short exact quote from the source and checking it's really in the cited message.
- **No size limit on context.** A batch sends every message between its first and last target. Long assistant replies or big gaps can make the prompt too large. The batch then fails, and its messages are retried one at a time until they run out of tries. If the eval or real use shows this, cut long context messages and close a batch early once a text budget is reached.
- **Batches smaller than they could be.** Pending messages are read 50 at a time across all conversations and grouped only within that read. Interleaved backlogs (e.g. startup catch-up after several sessions died) give more, smaller batches than needed. Reading one conversation at a time would fill batches to the cap.

## 12. MCP tools left out of v1

**Status:** Deferred. v1 exposes only `sync_turn`, `recall`, and `list_episodes`.

### Candidates

- Working memory (Redis session items).
- Conversation browsing, transcript reads, and summary versions.
- Forget or delete memories. This needs a policy on who may delete, and whether to delete for real or mark as superseded.
- Transcript dedupe beyond the per-conversation content hash, if agents re-send old messages more often than expected.

## 13. Keep late extraction retries from undoing newer facts

**Status:** Deferred. Found while adding extraction retries (#50); reasoned from the code, not reproduced yet.

### Current behavior and risk

A failed message waits before its retry (1, 2, 4, then 8 minutes), and newer messages are extracted meanwhile. So facts can be saved out of order: "I live in Pune" fails and waits, "I moved to Goa" is saved, then the Pune retry runs. The fact comparator isn't told when each fact was said, so it may treat Pune as the update and supersede Goa, leaving an outdated fact active.

### Proposed improvement

Compare the dates of the source messages before superseding: a fact from an older message must not replace one from a newer message. Cover it with a test that retries an old message after a newer one has been saved.

### Related: the claim covers a whole batch, the timeout one call

One LLM request may take up to 60 seconds, but a batch makes several (one extraction, then comparisons) under a single 2-minute claim. Several slow calls could outlast the claim, and another run could extract the same messages again. Real batches of 10 took 18 to 35 seconds. If this shows up, renew the claim while the batch is running.

## 14. Recover messages that ran out of extraction tries

**Status:** Deferred. Known limit of the extraction retries (#50, #51).

### Current behavior and risk

A message is tried 5 times: once, then after 1, 2, 4 and 8 minutes. If every try fails, it stays saved and pending, but nothing tries it again. So an LLM outage longer than about 15 minutes, or a wrong API key, leaves the messages from that time without memories even after the problem is fixed. The only sign is the failure lines in the log. The text itself isn't lost.

### Proposed improvement

- Add a way to list messages that are out of tries, and to reset them so the worker picks them up again.
- Don't use up tries when the whole LLM is failing (outage, bad key, rate limit), only when one message is the problem. Or add longer waits at the end, such as 1 hour and 1 day.
