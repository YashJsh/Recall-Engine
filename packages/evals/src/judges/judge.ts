import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseRetryAfter, RateLimitError, withRateLimitRetry, type RetryOptions } from "../harness/retry.js";

export type Verdict = "CORRECT" | "WRONG";

export interface JudgeResult {
  verdict: Verdict;
  /** The model's reply, unmodified. */
  raw: string;
  /** True when the verdict came from the on-disk cache, with no model call. */
  cached: boolean;
}

/** Grades an answer against the expected one. Throws JudgeError when the reply isn't a verdict. */
export interface Judge {
  readonly baseUrl: string;
  readonly model: string;
  judge(question: string, expected: string, actual: string): Promise<JudgeResult>;
}

/** The judge failed to give a verdict (bad reply, HTTP error). Never counted as WRONG. */
export class JudgeError extends Error {
  constructor(message: string, readonly raw?: string) {
    super(message);
    this.name = "JudgeError";
  }
}

/**
 * Mistral Large 3 on Amazon Bedrock's OpenAI-compatible endpoint: made by a different company than
 * the extractor (gpt-oss), and 34/34 on the judge-check set (DeepSeek V3.2 got 33/34; see #38).
 */
export const DEFAULT_JUDGE_BASE_URL = "https://bedrock-mantle.us-east-1.api.aws/v1";
export const DEFAULT_JUDGE_MODEL = "mistral.mistral-large-3-675b-instruct";
const GROQ_HOST = "api.groq.com";

/**
 * Bump when the prompt changes, so cached verdicts from the old prompt are not reused.
 * (The prompt text is part of the cache key too; this is for changes outside it, e.g. parsing.)
 */
const PROMPT_VERSION = 1;

const SYSTEM_PROMPT = [
  "You grade answers from a memory system.",
  "Compare the actual answer with the expected answer for the question.",
  "The wording may differ; judge whether the actual answer states the same information.",
  "Reply with exactly one word: CORRECT or WRONG.",
].join("\n");

function userPrompt(question: string, expected: string, actual: string): string {
  return `Question: ${question}\nExpected answer: ${expected}\nActual answer: ${actual}`;
}

export interface OpenAICompatibleJudgeOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Folder for cached verdicts. */
  cacheDir: string;
  /**
   * Sent as `reasoning_effort` when set (e.g. "none" turns off Qwen3 thinking on Groq). Not sent by
   * default, since other providers may reject it; `<think>` blocks are stripped from replies either way.
   */
  reasoningEffort?: string | null;
  fetch?: typeof fetch;
  retry?: RetryOptions;
}

/** A judge for any OpenAI-compatible chat completions API, with verdicts cached on disk. */
export function createOpenAICompatibleJudge(options: OpenAICompatibleJudgeOptions): Judge {
  if (!options.apiKey) throw new JudgeError("The judge needs an API key: set EVAL_JUDGE_API_KEY (for Groq, GROQ_API_KEY also works)");
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? fetch;
  const reasoningEffort = options.reasoningEffort ?? null;

  async function callModel(question: string, expected: string, actual: string): Promise<string> {
    const response = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
      body: JSON.stringify({
        model: options.model,
        temperature: 0,
        max_tokens: 256,
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userPrompt(question, expected, actual) },
        ],
      }),
    });
    if (response.status === 429) {
      throw new RateLimitError("Judge rate limited (429)", parseRetryAfter(response.headers.get("retry-after")));
    }
    if (!response.ok) {
      throw new JudgeError(`Judge request failed with HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }
    const body = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new JudgeError("Judge reply has no message content");
    return content;
  }

  return {
    baseUrl,
    model: options.model,
    async judge(question, expected, actual) {
      const key = cacheKey(options.model, question, expected, actual);
      const path = join(options.cacheDir, `${key}.json`);
      const hit = await readCache(path);
      if (hit) return { verdict: hit.verdict, raw: hit.raw, cached: true };

      const raw = await withRateLimitRetry(() => callModel(question, expected, actual), options.retry);
      const verdict = parseVerdict(raw);
      await writeCache(options.cacheDir, path, { verdict, raw });
      return { verdict, raw, cached: false };
    },
  };
}

/**
 * Builds the judge from EVAL_JUDGE_* settings, defaulting to Mistral Large 3 on Bedrock. GROQ_API_KEY is
 * used only for a Groq URL, so the Groq key is never sent to another provider.
 */
export function createJudgeFromEnv(cacheDir: string, env: NodeJS.ProcessEnv = process.env): Judge {
  const baseUrl = env.EVAL_JUDGE_BASE_URL || DEFAULT_JUDGE_BASE_URL;
  return createOpenAICompatibleJudge({
    baseUrl,
    apiKey: env.EVAL_JUDGE_API_KEY || (isGroqUrl(baseUrl) ? env.GROQ_API_KEY ?? "" : ""),
    model: env.EVAL_JUDGE_MODEL || DEFAULT_JUDGE_MODEL,
    cacheDir,
    reasoningEffort: env.EVAL_JUDGE_REASONING_EFFORT || null,
  });
}

function isGroqUrl(url: string): boolean {
  try {
    return new URL(url).hostname === GROQ_HOST;
  } catch {
    return false;
  }
}

/**
 * Strips any `<think>…</think>` block, then requires exactly CORRECT or WRONG. Anything else
 * (including an unclosed think block from a cut-off reply) is a judge error, not a verdict.
 */
export function parseVerdict(raw: string): Verdict {
  const answer = raw.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  if (answer === "CORRECT" || answer === "WRONG") return answer;
  throw new JudgeError(`Judge reply is not exactly CORRECT or WRONG: ${JSON.stringify(raw.slice(0, 200))}`, raw);
}

/** Hash of everything that decides the verdict: model, prompt, and the three inputs. */
export function cacheKey(model: string, question: string, expected: string, actual: string): string {
  return createHash("sha256")
    .update(JSON.stringify({ promptVersion: PROMPT_VERSION, model, system: SYSTEM_PROMPT, user: userPrompt(question, expected, actual) }))
    .digest("hex");
}

async function readCache(path: string): Promise<{ verdict: Verdict; raw: string } | null> {
  try {
    const entry = JSON.parse(await readFile(path, "utf8")) as { verdict?: unknown; raw?: unknown };
    if ((entry.verdict === "CORRECT" || entry.verdict === "WRONG") && typeof entry.raw === "string") {
      return { verdict: entry.verdict, raw: entry.raw };
    }
    return null;
  } catch {
    return null;
  }
}

async function writeCache(dir: string, path: string, entry: { verdict: Verdict; raw: string }): Promise<void> {
  await mkdir(dir, { recursive: true });
  // Write then rename, so a crash mid-write never leaves a half-written entry.
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(entry));
  await rename(temporary, path);
}
