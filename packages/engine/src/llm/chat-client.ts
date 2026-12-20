/**
 * The one chat-completions client behind the engine's own LLM calls (extraction, fact comparison,
 * summaries). It speaks the OpenAI-compatible API, so any such provider works: Amazon Bedrock by
 * default, or Groq by pointing RECALL_LLM_BASE_URL at https://api.groq.com/openai/v1.
 */

export const DEFAULT_LLM_BASE_URL = "https://bedrock-mantle.us-east-1.api.aws/v1";
export const DEFAULT_LLM_MODEL = "openai.gpt-oss-120b";

export interface ChatCompletionRequest {
  model: string;
  temperature?: number;
  max_completion_tokens?: number;
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
}

export interface ChatCompletionResponse {
  choices: Array<{ message: { content: string | null }; finish_reason?: string | null }>;
}

/** The slice of an OpenAI-style SDK the engine uses; tests inject a fake. */
export interface ChatClient {
  chat: { completions: { create(request: ChatCompletionRequest): Promise<ChatCompletionResponse> } };
}

/**
 * A failed LLM request. `status` is the HTTP status, so callers that retry rate limits (status 429,
 * like the eval harness) treat it the same as an SDK error.
 */
export class LlmRequestError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs?: number) {
    super(message);
    this.name = "LlmRequestError";
  }
}

export interface LlmSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
}

/**
 * Reads RECALL_LLM_BASE_URL, RECALL_LLM_API_KEY and RECALL_LLM_MODEL. `purpose` finishes the error
 * shown when the key is missing ("… must be set to <purpose>").
 */
export function llmSettingsFromEnv(purpose: string, env: NodeJS.ProcessEnv = process.env): LlmSettings {
  const apiKey = env.RECALL_LLM_API_KEY?.trim();
  if (!apiKey) throw new Error(`RECALL_LLM_API_KEY must be set to ${purpose}`);
  return {
    baseUrl: env.RECALL_LLM_BASE_URL?.trim() || DEFAULT_LLM_BASE_URL,
    apiKey,
    model: env.RECALL_LLM_MODEL?.trim() || DEFAULT_LLM_MODEL,
  };
}

export function createChatClient(options: { baseUrl: string; apiKey: string; fetch?: typeof fetch }): ChatClient {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const fetchImpl = options.fetch ?? fetch;
  return {
    chat: {
      completions: {
        async create(request) {
          const response = await fetchImpl(url, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
            body: JSON.stringify(request),
          });
          if (!response.ok) {
            const detail = (await response.text()).slice(0, 500);
            throw new LlmRequestError(
              `LLM request failed with HTTP ${response.status}: ${detail}`,
              response.status,
              parseRetryAfter(response.headers.get("retry-after")),
            );
          }
          const body = await response.json() as Partial<ChatCompletionResponse>;
          if (!Array.isArray(body.choices)) throw new LlmRequestError("LLM response has no choices", response.status);
          return { choices: body.choices };
        },
      },
    },
  };
}

/**
 * The end of a system prompt that asks for JSON. The schema goes in the prompt instead of
 * `response_format`: with `response_format` set, Bedrock's gpt-oss-120b broke the JSON on every try
 * (a stray leading "{", or the object quoted as a string), while schema-in-prompt replies all
 * validated. Replies are still checked field by field, so a bad one fails rather than saving junk.
 */
export function jsonReplyInstruction(schema: Record<string, unknown>): string {
  return `Reply with only a JSON object, with no code block and no other text, matching this JSON Schema:\n${JSON.stringify(schema)}`;
}

/**
 * Parses a JSON reply. Some providers (Bedrock's gpt-oss-120b) wrap structured output in a
 * ```json … ``` code block even when asked not to, so a single wrapping block is removed first.
 * Throws SyntaxError when the reply still isn't JSON.
 */
export function parseJsonReply(reply: string): unknown {
  const fenced = /^```[a-zA-Z]*\s*\n?([\s\S]*?)\n?\s*```$/.exec(reply.trim());
  return JSON.parse(fenced ? fenced[1]! : reply);
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}
