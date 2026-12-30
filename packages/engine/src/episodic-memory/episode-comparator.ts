import { createChatClient, DEFAULT_LLM_MODEL, jsonReplyInstruction, llmSettingsFromEnv, parseJsonReply, type ChatClient } from "../llm/chat-client.js";
import { EPISODE_COMPARISON_PROMPT } from "../prompts/episode-comparison.js";

const COMPARISON_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["same", "different", "uncertain"] },
    existingEpisodeId: { type: ["string", "null"] },
  },
  required: ["action", "existingEpisodeId"],
  additionalProperties: false,
};

export interface CandidateEpisode {
  content: string;
  occurredAt: Date | null;
}

export interface ExistingEpisode {
  id: string;
  content: string;
  occurredAt: Date | null;
}

export type EpisodeComparison =
  | { action: "same"; existingEpisodeId: string }
  | { action: "different"; existingEpisodeId: null }
  | { action: "uncertain"; existingEpisodeId: null };

/** Decides whether a new event is one of the user's already saved episodes. */
export interface EpisodeComparator {
  compare(candidate: CandidateEpisode, existingEpisodes: ExistingEpisode[]): Promise<EpisodeComparison>;
}

/** Asks the engine's LLM whether a new event repeats one of the user's saved episodes. */
export class LlmEpisodeComparator implements EpisodeComparator {
  private llm?: { client: ChatClient; model: string };

  constructor(private readonly options: { model?: string; client?: ChatClient } = {}) {}

  /** Resolved on the first model call: with no similar episodes there is nothing to compare, so no key is needed. */
  private connect(): { client: ChatClient; model: string } {
    if (this.llm) return this.llm;
    if (this.options.client) {
      this.llm = { client: this.options.client, model: this.options.model?.trim() || DEFAULT_LLM_MODEL };
    } else {
      const settings = llmSettingsFromEnv("compare episodes");
      this.llm = { client: createChatClient(settings), model: this.options.model?.trim() || settings.model };
    }
    return this.llm;
  }

  async compare(candidate: CandidateEpisode, existingEpisodes: ExistingEpisode[]): Promise<EpisodeComparison> {
    if (existingEpisodes.length === 0) return { action: "different", existingEpisodeId: null };

    const { client, model } = this.connect();
    const completion = await client.chat.completions.create({
      model,
      temperature: 0,
      messages: [
        {
          role: "system",
          content: `${EPISODE_COMPARISON_PROMPT}\n\n${jsonReplyInstruction(COMPARISON_SCHEMA)}`,
        },
        {
          role: "user",
          content: JSON.stringify({
            candidate: { content: candidate.content, date: dateText(candidate.occurredAt) },
            existingEpisodes: existingEpisodes.map(({ id, content, occurredAt }) => ({ id, content, date: dateText(occurredAt) })),
          }),
        },
      ],
    });

    const choice = completion.choices[0];
    if (choice?.finish_reason === "length") {
      throw new Error("Episode comparison was cut off at the model's output limit before finishing");
    }
    const response = choice?.message?.content;
    if (typeof response !== "string" || !response.trim()) {
      throw new Error("The LLM returned an empty episode comparison");
    }
    return parseComparison(response, existingEpisodes);
  }
}

function dateText(date: Date | null): string {
  return date ? date.toISOString().slice(0, 10) : "unknown";
}

function parseComparison(response: string, existingEpisodes: ExistingEpisode[]): EpisodeComparison {
  let parsed: unknown;
  try {
    parsed = parseJsonReply(response);
  } catch {
    throw new Error("The LLM returned invalid JSON for episode comparison");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("The LLM returned an invalid episode comparison");
  }

  const result = parsed as { action?: unknown; existingEpisodeId?: unknown };
  if (result.action === "same") {
    if (typeof result.existingEpisodeId !== "string"
      || !existingEpisodes.some(({ id }) => id === result.existingEpisodeId)) {
      throw new Error("The comparison must reference a supplied episode for a same decision");
    }
    return { action: "same", existingEpisodeId: result.existingEpisodeId };
  }
  if (result.action !== "different" && result.action !== "uncertain") {
    throw new Error("The LLM returned an unsupported episode comparison action");
  }
  if (result.existingEpisodeId !== null) {
    throw new Error("The comparison must not reference an episode for different/uncertain decisions");
  }
  return { action: result.action, existingEpisodeId: null };
}
