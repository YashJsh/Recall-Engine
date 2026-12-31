import { countTokens } from "gpt-tokenizer/model/gpt-oss-120b";
import type { ConversationScope, Transcript } from "./transcript.js";

export type PromptRole = "system" | "user" | "assistant" | "tool";

export interface PromptMessage {
  role: PromptRole;
  content: string;
}

export interface ContextTokenCounter {
  count(messages: PromptMessage[]): number;
}

export interface PromptHistoryOptions {
  /** Maximum tokens for the assembled input prompt, excluding the model's response. */
  inputTokenBudget: number;
}

export interface PromptHistoryResult {
  messages: PromptMessage[];
  tokenCount: number;
  inputTokenBudget: number;
}

export class ContextBudgetExceededError extends Error {
  constructor(readonly tokenCount: number, readonly inputTokenBudget: number) {
    super(`The assembled prompt uses ${tokenCount} tokens, exceeding the ${inputTokenBudget}-token context budget`);
    this.name = "ContextBudgetExceededError";
  }
}

export class GptOssTokenCounter implements ContextTokenCounter {
  count(messages: PromptMessage[]): number {
    return countTokens(messages.map(({ role, content }) => ({ role, content })));
  }
}

const MESSAGE_PAGE_SIZE = 200;

/** Builds a prompt from the system instructions and the newest messages that fit the token budget. */
export class PromptHistory {
  constructor(
    private readonly transcript: Transcript,
    private readonly options: PromptHistoryOptions,
    private readonly tokenCounter: ContextTokenCounter = new GptOssTokenCounter(),
  ) {
    if (!Number.isInteger(options.inputTokenBudget) || options.inputTokenBudget < 1) {
      throw new Error("inputTokenBudget must be a positive integer");
    }
  }

  /**
   * Older messages that don't fit are left out of the prompt; they stay in the transcript. Throws
   * ContextBudgetExceededError when the system prompt and newest message alone are over the budget.
   */
  async build(
    scope: ConversationScope,
    conversationId: string,
    systemPrompt: string,
  ): Promise<PromptHistoryResult> {
    if (!systemPrompt.trim()) throw new Error("systemPrompt must not be empty");

    const { inputTokenBudget } = this.options;
    const system: PromptMessage = { role: "system", content: systemPrompt };
    const history: PromptMessage[] = [];
    let beforeSequenceNo: number | undefined;

    // Load newest first, stopping once there is more than enough to fill the budget.
    while (true) {
      const page = await this.transcript.listNewestMessages(scope, conversationId, {
        beforeSequenceNo,
        limit: MESSAGE_PAGE_SIZE,
      });
      history.unshift(...page.map(({ role, content }) => ({ role, content })));
      const messages = [system, ...history];
      const tokenCount = this.tokenCounter.count(messages);
      if (tokenCount > inputTokenBudget) break;
      if (page.length < MESSAGE_PAGE_SIZE) return { messages, tokenCount, inputTokenBudget };
      beforeSequenceNo = page[0]!.sequenceNo;
    }

    // Over budget: binary search for the most newest messages that fit, always keeping at least one.
    const newest = (count: number) => [system, ...history.slice(Math.max(0, history.length - count))];
    let messages = newest(1);
    let tokenCount = this.tokenCounter.count(messages);
    if (tokenCount > inputTokenBudget) throw new ContextBudgetExceededError(tokenCount, inputTokenBudget);
    let fits = 1;
    let tooMany = history.length;
    while (tooMany - fits > 1) {
      const middle = Math.floor((fits + tooMany) / 2);
      const candidate = newest(middle);
      const candidateTokens = this.tokenCounter.count(candidate);
      if (candidateTokens <= inputTokenBudget) {
        fits = middle;
        messages = candidate;
        tokenCount = candidateTokens;
      } else {
        tooMany = middle;
      }
    }
    return { messages, tokenCount, inputTokenBudget };
  }
}
