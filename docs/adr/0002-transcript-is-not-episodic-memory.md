# Separate the transcript from episodic memory

We previously called the stored messages and compaction summaries "episodic memory". They are actually the **transcript**: the raw source of truth that semantic facts cite through `sourceMessageId`. Episodic memory now means distilled, dated records of specific past events that mattered to the user (for example "won a 15km marathon on 2026-11-24"), cited to transcript messages and retrieved by relevance in later conversations, the same way semantic facts are.

Compaction summaries stay on the transcript side: they exist only to fit a long conversation into the token budget, not to be recalled later.

## Consequences
- Episodic memory, as redefined, does not exist yet. It needs its own storage (Postgres + Qdrant), a write path (the extractor labelling items as events), and retrieval in prompt building.
- Until it exists, the extractor should drop event-type items instead of saving them as semantic facts.
- Update (#9, #14): episodic memory now exists for **events only**. The extractor routes `kind = event` candidates (durability ≥ 0.3) to it instead of dropping them; each episode cites one user message, and duplicates are skipped per source message. Per-conversation summary episodes were dropped; re-adding them needs a new decision.
- Update (#24): duplicates are now also skipped across messages. Before saving, an event is compared with the user's similar episodes (vector similarity ≥ 0.8, dated within 3 days of it, or both undated) by an LLM episode comparator; when it says "same", nothing is saved and the existing episode is returned (`saveEvent` → `{ status: "duplicate", existingEpisode }`, extraction skip reason `duplicate_episode` with `existingEpisodeId`). Similarity alone can't decide: repeats and different events (broke leg vs broke arm) score alike. "Uncertain" saves the event, since a duplicate costs less than a lost event. A dated and an undated mention are never matched. The per-message dedupe stays as a cheap first check.
- Update (#56): compaction summaries were removed. A prompt over the token budget leaves out the oldest messages instead; the transcript keeps them.
- Code names (`EpisodicMemory` class, `src/episodic-memory.ts`, the demo's "Episodic" tab) still use the old meaning and should be renamed to transcript terms in a follow-up. (Done for the code: the class is now `Transcript` in `src/transcript.ts`.)
