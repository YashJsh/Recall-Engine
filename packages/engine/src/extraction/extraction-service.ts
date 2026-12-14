import { SemanticMemoryCategory, type SemanticMemoryCategory as SemanticMemoryCategoryType } from "../generated/prisma/enums.js";
import type { ExtractionInput, ExtractionMessage, SemanticFactCandidate } from "./extractor.js";
import type { SemanticMemory, SemanticMemoryScope, SemanticMemoryRecord } from "../semantic-memory/semantic-memory.js";
import type { EpisodicMemory, EpisodeRecord } from "../episodic-memory/episodic-memory.js";
import { normalizeMemoryText } from "../memory-index/memory-scope.js";
import type { SemanticFactComparator } from "../semantic-memory/fact-comparator.js";

export interface SemanticFactExtractor {
  extract(input: ExtractionInput): Promise<SemanticFactCandidate[]>;
}

/** Where facts are saved, and compared against similar active facts. */
export type SemanticFactMemory = Pick<SemanticMemory, "save" | "findSimilarActive">;

export type SkippedSemanticFactReason =
  | "unsupported_source"
  | "confirmation_only"
  | "invalid_candidate"
  | "duplicate_in_batch"
  | "same_as_existing"
  | "uncertain_comparison"
  | "not_a_fact"
  | "low_durability"
  | "duplicate_episode";

export interface SkippedSemanticFact {
  candidate: SemanticFactCandidate;
  reason: SkippedSemanticFactReason;
}

/** Saves event episodes (and indexes them); returns null for a duplicate. */
export type EventEpisodeWriter = Pick<EpisodicMemory, "saveEvent">;

export interface AutomaticSemanticMemoryResult {
  extracted: SemanticFactCandidate[];
  saved: SemanticMemoryRecord[];
  /** Event episodes saved from this turn. */
  savedEpisodes: EpisodeRecord[];
  skipped: SkippedSemanticFact[];
  supersededMemoryIds: string[];
}

const CATEGORIES = Object.values(SemanticMemoryCategory);
/** Earlier messages given to the extractor only to resolve references in the newest user message. */
export const EXTRACTION_CONTEXT_LIMIT = 4;
export const DEFAULT_DURABILITY_THRESHOLD = 0.7;
export const DEFAULT_EVENT_DURABILITY_THRESHOLD = 0.3;

export interface AutomaticSemanticMemoryOptions {
  /** Minimum durability (0–1) for a fact candidate to be saved. Defaults to 0.7. */
  durabilityThreshold?: number;
  /** Where kind=event candidates go. Without it, events are skipped as not_a_fact. */
  episodes?: EventEpisodeWriter;
  /** Minimum durability (0–1) for an event to become an episode. Defaults to 0.3. */
  eventDurabilityThreshold?: number;
  /** Clock used to give the extractor the current date. */
  now?: () => Date;
}
export interface ExtractAndSaveOptions {
  /** The date relative dates resolve against: when the target message was written. Defaults to now. */
  currentDate?: Date;
}

const CONFIRMATION_ONLY_PATTERN = /^(?:the\s+)?user\s+(?:agrees?|agreed|confirms?|confirmed|says?\s+yes|said\s+yes)\b/i;

/**
 * Extracts candidates from the newest user message, keeps only durable facts, and saves them.
 * The last supplied message is the extraction target; up to EXTRACTION_CONTEXT_LIMIT earlier
 * messages are reference-only context.
 */
export class AutomaticSemanticMemoryService {
  private readonly durabilityThreshold: number;
  private readonly eventDurabilityThreshold: number;
  private readonly episodes?: EventEpisodeWriter;
  private readonly now: () => Date;

  constructor(
    private readonly extractor: SemanticFactExtractor,
    private readonly facts: SemanticFactMemory,
    /** Decides whether a fact repeats or updates a similar one. Without it, facts are saved as new. */
    private readonly comparator?: SemanticFactComparator,
    options: AutomaticSemanticMemoryOptions = {},
  ) {
    this.durabilityThreshold = validThreshold(
      options.durabilityThreshold ?? DEFAULT_DURABILITY_THRESHOLD,
      "durabilityThreshold",
    );
    this.eventDurabilityThreshold = validThreshold(
      options.eventDurabilityThreshold ?? DEFAULT_EVENT_DURABILITY_THRESHOLD,
      "eventDurabilityThreshold",
    );
    if (options.episodes) this.episodes = options.episodes;
    this.now = options.now ?? (() => new Date());
  }

  async extractAndSave(
    scope: SemanticMemoryScope,
    sourceConversationId: string,
    messages: ExtractionMessage[],
    options: ExtractAndSaveOptions = {},
  ): Promise<AutomaticSemanticMemoryResult> {
    const target = messages.at(-1);
    if (!target || target.role !== "user") {
      throw new Error("The last extraction message must be the newest user message");
    }
    const context = messages.slice(0, -1).slice(-EXTRACTION_CONTEXT_LIMIT);
    const extracted = await this.extractor.extract({ context, target, currentDate: options.currentDate ?? this.now() });
    const saved: SemanticMemoryRecord[] = [];
    const savedEpisodes: EpisodeRecord[] = [];
    const skipped: SkippedSemanticFact[] = [];
    const supersededMemoryIds: string[] = [];
    const seenFacts = new Set<string>();

    for (const candidate of extracted) {
      if (candidate.sourceMessageId !== target.id) {
        skipped.push({ candidate, reason: "unsupported_source" });
        continue;
      }
      if (!candidate.content.trim() || !CATEGORIES.includes(candidate.category as SemanticMemoryCategoryType)) {
        skipped.push({ candidate, reason: "invalid_candidate" });
        continue;
      }
      if (candidate.kind === "event" && this.episodes) {
        if (!(candidate.durability >= this.eventDurabilityThreshold)) {
          skipped.push({ candidate, reason: "low_durability" });
        } else {
          const episode = await this.episodes.saveEvent(scope, {
            content: candidate.content,
            occurredAt: candidate.occurredAt,
            sourceConversationId,
            sourceMessageId: candidate.sourceMessageId,
          });
          if (episode) savedEpisodes.push(episode);
          else skipped.push({ candidate, reason: "duplicate_episode" });
        }
        continue;
      }
      if (candidate.kind !== "fact") {
        skipped.push({ candidate, reason: "not_a_fact" });
        continue;
      }
      if (!(candidate.durability >= this.durabilityThreshold)) {
        skipped.push({ candidate, reason: "low_durability" });
        continue;
      }
      if (CONFIRMATION_ONLY_PATTERN.test(candidate.content.trim())) {
        skipped.push({ candidate, reason: "confirmation_only" });
        continue;
      }

      const dedupeKey = normalizeMemoryText(candidate.content);
      if (seenFacts.has(dedupeKey)) {
        skipped.push({ candidate, reason: "duplicate_in_batch" });
        continue;
      }
      seenFacts.add(dedupeKey);

      let supersedesMemoryId: string | undefined;
      if (this.comparator) {
        const similarFacts = await this.facts.findSimilarActive(scope, candidate.content, 5);
        if (similarFacts.length > 0) {
          const comparison = await this.comparator.compare(candidate, similarFacts);
          if (comparison.action === "same") {
            skipped.push({ candidate, reason: "same_as_existing" });
            continue;
          }
          if (comparison.action === "uncertain") {
            skipped.push({ candidate, reason: "uncertain_comparison" });
            continue;
          }
          if (comparison.action === "update") supersedesMemoryId = comparison.existingMemoryId;
        }
      }

      const record = await this.facts.save(scope, {
        content: candidate.content.trim(),
        category: candidate.category,
        sourceConversationId,
        sourceMessageId: candidate.sourceMessageId,
        ...(supersedesMemoryId ? { supersedesMemoryId } : {}),
      });
      if (supersedesMemoryId) supersededMemoryIds.push(supersedesMemoryId);
      saved.push(record);
    }

    return { extracted, saved, savedEpisodes, skipped, supersededMemoryIds };
  }
}

function validThreshold(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${name} must be a number between 0 and 1`);
  }
  return value;
}
