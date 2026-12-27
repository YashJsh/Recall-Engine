import type { WorkingMemoryOptions } from "../working-memory/working-memory.js";
import { DEFAULT_EXTRACTION_RETRY_DELAYS_MS } from "../transcript/transcript.js";
import type { RecallEngineOptions } from "./types.js";

const DEFAULT_CONTEXT_INPUT_TOKEN_BUDGET = 12_000;
const DEFAULT_WORKING_MEMORY_TOKEN_BUDGET = 4_000;
const DEFAULT_WORKING_MEMORY_SESSION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_SEMANTIC_MEMORY_TOP_K = 5;
const DEFAULT_SEMANTIC_MEMORY_SCORE_THRESHOLD = 0.5;
const DEFAULT_SEMANTIC_MEMORY_DURABILITY_THRESHOLD = 0.7;
const DEFAULT_EPISODIC_MEMORY_EVENT_DURABILITY_THRESHOLD = 0.3;
const DEFAULT_EPISODIC_MEMORY_TOP_K = 3;
const DEFAULT_EPISODIC_MEMORY_SCORE_THRESHOLD = 0.6;
const MAX_EXTRACTION_RETRY_DELAY_MS = 365 * 24 * 60 * 60 * 1000;

/** How many memories to retrieve and how relevant they must be. */
export interface RetrievalSettings {
  limit: number;
  scoreThreshold: number;
}

export interface ResolvedRecallEngineOptions {
  contextInputTokenBudget: number;
  workingMemory: WorkingMemoryOptions;
  semanticRetrieval: RetrievalSettings;
  semanticDurabilityThreshold: number;
  eventDurabilityThreshold: number;
  episodeRetrieval: RetrievalSettings;
  extractionRetryDelaysMs: readonly number[];
}

/** Resolves each option from the explicit value, then its environment variable, then the default. */
export function readOptions(options: RecallEngineOptions): ResolvedRecallEngineOptions {
  return {
    contextInputTokenBudget: positiveIntegerOption(
      options.contextInputTokenBudget,
      "RECALL_CONTEXT_INPUT_TOKEN_BUDGET",
      DEFAULT_CONTEXT_INPUT_TOKEN_BUDGET,
    ),
    workingMemory: {
      tokenBudget: positiveIntegerOption(
        options.workingMemoryTokenBudget,
        "RECALL_WORKING_MEMORY_TOKEN_BUDGET",
        DEFAULT_WORKING_MEMORY_TOKEN_BUDGET,
      ),
      sessionTtlMs: positiveIntegerOption(
        options.workingMemorySessionTtlMs,
        "RECALL_WORKING_MEMORY_SESSION_TTL_MS",
        DEFAULT_WORKING_MEMORY_SESSION_TTL_MS,
      ),
    },
    semanticRetrieval: retrievalSettings(
      { topK: options.semanticMemoryTopK, scoreThreshold: options.semanticMemoryScoreThreshold },
      "RECALL_SEMANTIC_MEMORY",
      { limit: DEFAULT_SEMANTIC_MEMORY_TOP_K, scoreThreshold: DEFAULT_SEMANTIC_MEMORY_SCORE_THRESHOLD },
    ),
    semanticDurabilityThreshold: scoreOption(
      options.semanticMemoryDurabilityThreshold,
      "RECALL_SEMANTIC_MEMORY_DURABILITY_THRESHOLD",
      DEFAULT_SEMANTIC_MEMORY_DURABILITY_THRESHOLD,
    ),
    eventDurabilityThreshold: scoreOption(
      options.episodicMemoryEventDurabilityThreshold,
      "RECALL_EPISODIC_MEMORY_EVENT_DURABILITY_THRESHOLD",
      DEFAULT_EPISODIC_MEMORY_EVENT_DURABILITY_THRESHOLD,
    ),
    episodeRetrieval: retrievalSettings(
      { topK: options.episodicMemoryTopK, scoreThreshold: options.episodicMemoryScoreThreshold },
      "RECALL_EPISODIC_MEMORY",
      { limit: DEFAULT_EPISODIC_MEMORY_TOP_K, scoreThreshold: DEFAULT_EPISODIC_MEMORY_SCORE_THRESHOLD },
    ),
    extractionRetryDelaysMs: retryDelays(options.extractionRetryDelaysMs ?? DEFAULT_EXTRACTION_RETRY_DELAYS_MS),
  };
}

function retryDelays(delays: readonly number[]): readonly number[] {
  if (!delays.every((delay) => Number.isFinite(delay) && delay >= 0 && delay <= MAX_EXTRACTION_RETRY_DELAY_MS)) {
    throw new Error("extractionRetryDelaysMs must be waits in milliseconds, from 0 to one year");
  }
  return [...delays];
}

/** Resolves a top-k and score threshold pair from `<envPrefix>_TOP_K` and `<envPrefix>_SCORE_THRESHOLD`. */
function retrievalSettings(
  explicit: { topK: number | undefined; scoreThreshold: number | undefined },
  envPrefix: string,
  defaults: RetrievalSettings,
): RetrievalSettings {
  return {
    limit: positiveIntegerOption(explicit.topK, `${envPrefix}_TOP_K`, defaults.limit),
    scoreThreshold: scoreOption(explicit.scoreThreshold, `${envPrefix}_SCORE_THRESHOLD`, defaults.scoreThreshold),
  };
}

function scoreOption(value: number | undefined, environmentName: string, fallback: number): number {
  const configured = process.env[environmentName];
  const resolved = value ?? (configured === undefined || configured === "" ? fallback : Number(configured));
  if (!Number.isFinite(resolved) || resolved < 0 || resolved > 1) {
    throw new Error(`${environmentName} must be a number between 0 and 1`);
  }
  return resolved;
}

function positiveIntegerOption(value: number | undefined, environmentName: string, fallback: number): number {
  if (value !== undefined) {
    if (!Number.isInteger(value) || value < 1) throw new Error(`${environmentName} must be a positive integer`);
    return value;
  }
  const configured = process.env[environmentName];
  if (configured === undefined || configured.trim() === "") return fallback;
  const parsed = Number(configured);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${environmentName} must be a positive integer`);
  return parsed;
}
