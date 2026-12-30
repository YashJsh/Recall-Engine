import { createChatClient, DEFAULT_LLM_MODEL, llmSettingsFromEnv, parseJsonReply, type ChatClient } from "../llm/chat-client.js";
import { SemanticMemoryCategory, type SemanticMemoryCategory as SemanticMemoryCategoryType } from "../generated/prisma/enums.js";
import { EXTRACTION_PROMPT } from "../prompts/extraction.js";

/** The prompt's category names, and what each is saved as. */
const CATEGORY_BY_LABEL: ReadonlyMap<unknown, SemanticMemoryCategoryType> = new Map([
  ["Identity & Personal Life", SemanticMemoryCategory.identity_personal_life],
  ["Relationships & Social Life", SemanticMemoryCategory.relationships_social_life],
  ["Career & Education", SemanticMemoryCategory.career_education],
  ["Goals & Aspirations", SemanticMemoryCategory.goals_aspirations],
  ["Preferences & Beliefs", SemanticMemoryCategory.preferences_beliefs],
  ["Projects & Instructions", SemanticMemoryCategory.projects_instructions],
]);

const KINDS = ["fact", "event", "task", "request"] as const;

export type SemanticFactKind = typeof KINDS[number];

export interface ExtractionInput {
  /**
   * A slice of one conversation, oldest first: the targets plus the messages around them. Only
   * targets are evidence; the rest is reference context for resolving what a target refers to.
   */
  messages: ExtractionMessage[];
  /**
   * The user messages in `messages` to extract from, in order. Candidates may cite only these.
   * The caller (AutomaticSemanticMemoryService) checks that each is a user message in `messages`.
   */
  targets: ExtractionTarget[];
}

export interface ExtractionTarget {
  id: string;
  /** When the message was written; its relative dates ("yesterday") resolve against this. */
  writtenAt: Date;
}

export interface ExtractionMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
}

export interface SemanticFactCandidate {
  content: string;
  category: SemanticMemoryCategoryType;
  kind: SemanticFactKind;
  /** 0–1: how likely the statement stays true and useful in later conversations. */
  durability: number;
  /** Events only: when it happened (UTC midnight of the stated date), or null when unclear. */
  occurredAt: Date | null;
  /** Facts only: the last day it is true (UTC midnight), when the user gave an end. */
  validUntil?: Date | null;
  /** A target's ID when the model follows the rules; callers must skip candidates citing anything else. */
  sourceMessageId: string;
}

interface ExtractorOptions {
  model?: string;
  /** Injectable client keeps extraction tests independent of network and credentials. */
  client?: ChatClient;
}

/** Extracts with the engine's LLM (RECALL_LLM_* settings) unless a client is injected. */
export class LlmSemanticFactExtractor {
  private readonly client: ChatClient;
  private readonly model: string;

  constructor(options: ExtractorOptions = {}) {
    if (options.client) {
      this.client = options.client;
      this.model = options.model?.trim() || DEFAULT_LLM_MODEL;
      return;
    }
    const settings = llmSettingsFromEnv("extract semantic facts");
    this.client = createChatClient(settings);
    this.model = options.model?.trim() || settings.model;
  }

  async extract(input: ExtractionInput): Promise<SemanticFactCandidate[]> {
    const { messages, targets } = input;
    const ids = new Set<string>();
    for (const message of messages) {
      if (!message.id.trim() || !message.content.trim()) throw new Error("Messages require non-empty IDs and content");
      if (ids.has(message.id)) throw new Error(`Duplicate message ID: ${message.id}`);
      ids.add(message.id);
    }
    const targetDates = new Map(targets.map(({ id, writtenAt }) => [id, writtenAt]));
    const requestMessages = messages.map((message) => {
      const { id, role, content } = message;
      const writtenAt = targetDates.get(id);
      if (!writtenAt) return { id, role, content };
      return {
        id,
        role,
        content,
        target: true,
        date: writtenAt.toISOString().slice(0, 10),
        weekday: writtenAt.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }),
      };
    });

    const completion = await this.client.chat.completions.create({
      model: this.model,
      temperature: 0.1,
      messages: [
        { role: "system", content: EXTRACTION_PROMPT },
        { role: "user", content: JSON.stringify({ messages: requestMessages }) },
      ],
    });

    const choice = completion.choices[0];
    // A cut-off answer can still be valid JSON with only some of the facts. Treating it as complete
    // would mark every target extracted and lose the rest, so fail and let the caller retry.
    if (choice?.finish_reason === "length") {
      throw new Error("Extraction was cut off at the model's output limit before finishing");
    }
    const response = choice?.message?.content;
    if (typeof response !== "string" || !response.trim()) throw new Error("The LLM returned an empty extraction response");
    return parseCandidates(response, targets);
  }
}

/**
 * Reads the prompt's reply format into candidates. Checks shape only; whether a candidate cites a target is
 * the caller's check (one bad citation must not discard a batch). `stated_at` is ignored: it is saved from the
 * source message's time.
 */
function parseCandidates(response: string, targets: ExtractionTarget[]): SemanticFactCandidate[] {
  let parsed: unknown;
  try {
    parsed = parseJsonReply(response);
  } catch {
    throw new Error("The LLM returned invalid JSON for semantic fact extraction");
  }

  if (!Array.isArray(parsed)) throw new Error("The extraction response must be a JSON array");

  return parsed.map((memory: unknown) => {
    if (!isRecord(memory)) throw new Error("The LLM returned an invalid semantic fact candidate");
    const { type, text, durability } = memory;
    const category = CATEGORY_BY_LABEL.get(memory.category);
    const occurredAt = parseDate(memory.happened_at);
    const validUntil = parseDate(memory.valid_until);
    if (typeof text !== "string"
      || !text.trim()
      || category === undefined
      || !(KINDS as readonly unknown[]).includes(type)
      || typeof durability !== "number"
      || !Number.isFinite(durability)
      || durability < 0
      || durability > 1
      || occurredAt === undefined
      || validUntil === undefined) {
      throw new Error("The LLM returned an invalid semantic fact candidate");
    }
    return {
      content: text.trim(),
      category,
      kind: type as SemanticFactKind,
      durability,
      occurredAt,
      validUntil,
      sourceMessageId: sourceMessageId(memory.source_message_id, targets),
    };
  });
}

/** A missing ID is filled in when there is only one message it can be; otherwise the reply fails, and each message is retried alone. */
function sourceMessageId(value: unknown, targets: ExtractionTarget[]): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (targets.length === 1) return targets[0]!.id;
  throw new Error("The LLM returned a memory without the ID of the message it came from");
}

/** Missing, null, "" or "null" → null; a valid YYYY-MM-DD → that date at UTC midnight; anything else → undefined (invalid). */
function parseDate(value: unknown): Date | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text === "" || text === "null") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return undefined;
  const date = new Date(`${text}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text ? undefined : date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
