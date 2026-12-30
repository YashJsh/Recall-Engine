import { SemanticMemoryCategory, type SemanticMemoryCategory as SemanticMemoryCategoryType } from "../generated/prisma/enums.js";
import type { ExtractionInput, ExtractionMessage, ExtractionTarget, SemanticFactCandidate } from "./extractor.js";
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
  /** For duplicate_episode: the user's already saved episode for the same event. */
  existingEpisodeId?: string;
}

/** Saves event episodes (and indexes them), or returns the user's already saved episode for the same event. */
export type EventEpisodeWriter = Pick<EpisodicMemory, "saveEvent">;

export interface AutomaticSemanticMemoryResult {
  extracted: SemanticFactCandidate[];
  saved: SemanticMemoryRecord[];
  /** Event episodes saved from this extraction. */
  savedEpisodes: EpisodeRecord[];
  skipped: SkippedSemanticFact[];
  supersededMemoryIds: string[];
}

const CATEGORIES = Object.values(SemanticMemoryCategory);
/** Messages before the first target given to the extractor only to resolve references. */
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
  /** Clock giving the default target's written date. */
  now?: () => Date;
}
export interface ExtractAndSaveOptions {
  /**
   * User messages in `messages` to extract from, in one model call. Defaults to the last message,
   * written now. Messages after the last target are ignored.
   */
  targets?: ExtractionTarget[];
  /**
   * Called when comparing or saving one memory fails, with the message it came from; the rest are
   * still saved. Without it, the first such error is thrown. A failed model call always throws,
   * because then nothing is known about any target.
   */
  onSaveError?: (sourceMessageId: string, error: unknown) => void;
}

const CONFIRMATION_ONLY_PATTERN = /^(?:the\s+)?user\s+(?:agrees?|agreed|confirms?|confirmed|says?\s+yes|said\s+yes)\b/i;

/**
 * Extracts candidates from the target user messages, keeps only durable facts, and saves them.
 * By default the last supplied message is the only target. Up to EXTRACTION_CONTEXT_LIMIT messages
 * before the first target, and any non-target messages between targets, are reference-only context.
 * A candidate must cite one of the targets.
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
    const targets = options.targets ?? [{ id: messages.at(-1)?.id ?? "", writtenAt: this.now() }];
    const targetIds = new Set(targets.map(({ id }) => id));
    const indexes = messages.flatMap((message, index) => targetIds.has(message.id) ? [index] : []);
    const valid = targets.length > 0
      && targetIds.size === targets.length
      && indexes.length === targets.length
      && indexes.every((index) => messages[index]?.role === "user");
    if (!valid) throw new Error("Every extraction target must be a distinct user message in the supplied messages");
    const first = indexes[0]!;
    const last = indexes.at(-1)!;
    const extracted = await this.extractor.extract({
      messages: [...messages.slice(Math.max(0, first - EXTRACTION_CONTEXT_LIMIT), first), ...messages.slice(first, last + 1)],
      targets,
    });
    const saved: SemanticMemoryRecord[] = [];
    const savedEpisodes: EpisodeRecord[] = [];
    const skipped: SkippedSemanticFact[] = [];
    const supersededMemoryIds: string[] = [];
    const seenFacts = new Set<string>();

    const saveCandidate = async (candidate: SemanticFactCandidate): Promise<void> => {
      if (!targetIds.has(candidate.sourceMessageId)) {
        skipped.push({ candidate, reason: "unsupported_source" });
        return;
      }
      if (!candidate.content.trim() || !CATEGORIES.includes(candidate.category as SemanticMemoryCategoryType)) {
        skipped.push({ candidate, reason: "invalid_candidate" });
        return;
      }
      if (candidate.kind === "event" && this.episodes) {
        if (!(candidate.durability >= this.eventDurabilityThreshold)) {
          skipped.push({ candidate, reason: "low_durability" });
        } else {
          const result = await this.episodes.saveEvent(scope, {
            content: candidate.content,
            occurredAt: candidate.occurredAt,
            sourceConversationId,
            sourceMessageId: candidate.sourceMessageId,
          });
          if (result.status === "saved") savedEpisodes.push(result.episode);
          else skipped.push({ candidate, reason: "duplicate_episode", existingEpisodeId: result.existingEpisode.id });
        }
        return;
      }
      if (candidate.kind !== "fact") {
        skipped.push({ candidate, reason: "not_a_fact" });
        return;
      }
      if (!(candidate.durability >= this.durabilityThreshold)) {
        skipped.push({ candidate, reason: "low_durability" });
        return;
      }
      if (CONFIRMATION_ONLY_PATTERN.test(candidate.content.trim())) {
        skipped.push({ candidate, reason: "confirmation_only" });
        return;
      }

      const dedupeKey = normalizeMemoryText(candidate.content);
      if (seenFacts.has(dedupeKey)) {
        skipped.push({ candidate, reason: "duplicate_in_batch" });
        return;
      }
      seenFacts.add(dedupeKey);

      let supersedesMemoryId: string | undefined;
      if (this.comparator) {
        const similarFacts = await this.facts.findSimilarActive(scope, candidate.content, 5);
        if (similarFacts.length > 0) {
          const comparison = await this.comparator.compare(candidate, similarFacts);
          if (comparison.action === "same") {
            skipped.push({ candidate, reason: "same_as_existing" });
            return;
          }
          if (comparison.action === "uncertain") {
            skipped.push({ candidate, reason: "uncertain_comparison" });
            return;
          }
          if (comparison.action === "update") supersedesMemoryId = comparison.existingMemoryId;
        }
      }

      const record = await this.facts.save(scope, {
        content: candidate.content.trim(),
        category: candidate.category,
        sourceConversationId,
        sourceMessageId: candidate.sourceMessageId,
        validUntil: candidate.validUntil ?? null,
        ...(supersedesMemoryId ? { supersedesMemoryId } : {}),
      });
      if (supersedesMemoryId) supersededMemoryIds.push(supersedesMemoryId);
      saved.push(record);
    };

    for (const candidate of extracted) {
      try {
        await saveCandidate(candidate);
      } catch (error) {
        if (!options.onSaveError) throw error;
        options.onSaveError(candidate.sourceMessageId, error);
      }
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
