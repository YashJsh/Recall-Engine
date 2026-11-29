import type { WorkingMemoryOptions } from "../working-memory/working-memory.js";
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

export interface ResolvedRecallEngineOptions {
  contextInputTokenBudget: number;
  workingMemory: WorkingMemoryOptions;
  semanticRetrieval: { limit: number; scoreThreshold: number };
  semanticDurabilityThreshold: number;
  eventDurabilityThreshold: number;
  episodeRetrieval: { limit: number; scoreThreshold: number };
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
    semanticRetrieval: {
      limit: positiveIntegerOption(
        options.semanticMemoryTopK,
        "RECALL_SEMANTIC_MEMORY_TOP_K",
        DEFAULT_SEMANTIC_MEMORY_TOP_K,
      ),
      scoreThreshold: scoreOption(
        options.semanticMemoryScoreThreshold,
        "RECALL_SEMANTIC_MEMORY_SCORE_THRESHOLD",
        DEFAULT_SEMANTIC_MEMORY_SCORE_THRESHOLD,
      ),
    },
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
    episodeRetrieval: {
      limit: positiveIntegerOption(
        options.episodicMemoryTopK,
        "RECALL_EPISODIC_MEMORY_TOP_K",
        DEFAULT_EPISODIC_MEMORY_TOP_K,
      ),
      scoreThreshold: scoreOption(
        options.episodicMemoryScoreThreshold,
        "RECALL_EPISODIC_MEMORY_SCORE_THRESHOLD",
        DEFAULT_EPISODIC_MEMORY_SCORE_THRESHOLD,
      ),
    },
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
