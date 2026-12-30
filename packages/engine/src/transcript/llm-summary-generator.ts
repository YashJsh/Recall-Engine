import { createChatClient, DEFAULT_LLM_MODEL, llmSettingsFromEnv, type ChatClient } from "../llm/chat-client.js";
import type { SummaryGenerationInput, SummaryGenerator } from "./summary-service.js";
import { SUMMARY_PROMPT } from "../prompts/summary.js";

/** Summarizes with the engine's LLM (RECALL_LLM_* settings) unless a client is injected. */
export class LlmSummaryGenerator implements SummaryGenerator {
  private readonly client: ChatClient;
  private readonly model: string;

  constructor(options: { model?: string; client?: ChatClient } = {}) {
    if (options.client) {
      this.client = options.client;
      this.model = options.model?.trim() || DEFAULT_LLM_MODEL;
      return;
    }
    const settings = llmSettingsFromEnv("generate summaries");
    this.client = createChatClient(settings);
    this.model = options.model?.trim() || settings.model;
  }

  async generate(input: SummaryGenerationInput): Promise<string> {
    const completion = await this.client.chat.completions.create({
      model: this.model,
      temperature: 0.2,
      messages: [
        { role: "system", content: SUMMARY_PROMPT },
        {
          role: "user",
          content: JSON.stringify({
            previousSummary: input.previousSummary ?? null,
            newMessages: input.messages,
          }),
        },
      ],
    });
    const choice = completion.choices[0];
    // A cut-off summary would silently drop the rest of the history it replaces.
    if (choice?.finish_reason === "length") {
      throw new Error("Summary was cut off at the model's output limit before finishing");
    }
    const summary = choice?.message?.content;
    if (typeof summary !== "string" || !summary.trim()) {
      throw new Error("The LLM returned an empty summary");
    }
    return summary.trim();
  }
}
