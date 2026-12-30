import { createChatClient, DEFAULT_LLM_MODEL, jsonReplyInstruction, llmSettingsFromEnv, parseJsonReply, type ChatClient } from "../llm/chat-client.js";
import { SemanticMemoryCategory, type SemanticMemoryCategory as SemanticMemoryCategoryType } from "../generated/prisma/enums.js";
import { EXTRACTION_PROMPT } from "../prompts/extraction.js";

const CATEGORIES = Object.values(SemanticMemoryCategory);

const KINDS = ["fact", "event", "task", "request"] as const;

const FACTS_SCHEMA = {
  type: "object",
  properties: {
    facts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          content: { type: "string" },
          category: { type: "string", enum: CATEGORIES },
          kind: { type: "string", enum: [...KINDS] },
          durability: { type: "number" },
          occurredAt: { type: "string" },
          sourceMessageId: { type: "string" },
        },
        required: ["content", "category", "kind", "durability", "occurredAt", "sourceMessageId"],
        additionalProperties: false,
      },
    },
  },
  required: ["facts"],
  additionalProperties: false,
};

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
        { role: "system", content: `${EXTRACTION_PROMPT}\n\n${jsonReplyInstruction(FACTS_SCHEMA)}` },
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
    return validateCandidates(response);
  }
}

/** Checks shape only; whether a candidate cites a target is the caller's check (one bad citation must not discard a batch). */
function validateCandidates(response: string): SemanticFactCandidate[] {
  let parsed: unknown;
  try {
    parsed = parseJsonReply(response);
  } catch {
    throw new Error("The LLM returned invalid JSON for semantic fact extraction");
  }

  if (!isRecord(parsed) || !Array.isArray(parsed.facts)) {
    throw new Error("The extraction response must contain a facts array");
  }

  return parsed.facts.map((fact: unknown) => {
    if (!isRecord(fact)
      || typeof fact.content !== "string"
      || !fact.content.trim()
      || typeof fact.category !== "string"
      || !CATEGORIES.includes(fact.category as SemanticMemoryCategoryType)
      || typeof fact.kind !== "string"
      || !(KINDS as readonly string[]).includes(fact.kind)
      || typeof fact.durability !== "number"
      || !Number.isFinite(fact.durability)
      || fact.durability < 0
      || fact.durability > 1
      || typeof fact.occurredAt !== "string"
      || typeof fact.sourceMessageId !== "string") {
      throw new Error("The LLM returned an invalid semantic fact candidate");
    }
    const occurredAt = parseOccurredAt(fact.occurredAt);
    if (occurredAt === undefined) throw new Error("The LLM returned an invalid semantic fact candidate");
    return {
      content: fact.content.trim(),
      category: fact.category as SemanticMemoryCategoryType,
      kind: fact.kind as SemanticFactKind,
      durability: fact.durability,
      occurredAt,
      sourceMessageId: fact.sourceMessageId,
    };
  });
}

/** "" → null; a valid YYYY-MM-DD → that date at UTC midnight; anything else → undefined (invalid). */
function parseOccurredAt(value: string): Date | null | undefined {
  if (!value.trim()) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return undefined;
  const date = new Date(`${match[0]}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== match[0] ? undefined : date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
