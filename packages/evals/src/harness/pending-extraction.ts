import type { RecallAutomaticSemanticMemoryResult, RecallPendingExtractionResult } from "@recall/engine";

const EXTRACTION_ATTEMPTS = 8;
/**
 * Engine retry waits for eval runs: none, because `extractAllPending` does the waiting. With the
 * engine's own waits a failed message would look like nothing is left, and the run would finish
 * with its memories missing.
 */
export const EVAL_EXTRACTION_RETRY_DELAYS_MS: readonly number[] = Array.from({ length: EXTRACTION_ATTEMPTS - 1 }, () => 0);
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60_000;
/** Groq's per-day quota message ("requests per day (RPD)", "tokens per day (TPD)"). */
const DAILY_LIMIT_PATTERN = /per day \((RPD|TPD)\)/;

/**
 * Runs pending extraction until nothing is left. A failed batch (usually a rate limit, HTTP 429) stays pending,
 * so it is simply run again after a wait; results from every attempt are kept.
 */
export async function extractAllPending(
  runPending: () => Promise<RecallPendingExtractionResult>,
  log: (line: string) => void,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<RecallAutomaticSemanticMemoryResult[]> {
  const results: RecallAutomaticSemanticMemoryResult[] = [];
  for (let attempt = 1; ; attempt += 1) {
    const outcome = await runPending();
    results.push(...outcome.processed.map((batch) => batch.result));
    if (outcome.failed.length === 0) return results;
    const error = outcome.failed[0]!.error;
    // A daily quota won't recover by waiting minutes: stop now instead of burning the retries.
    if (DAILY_LIMIT_PATTERN.test(error)) throw new Error(`extractor hit its daily request limit: ${error.slice(0, 300)}`);
    if (attempt >= EXTRACTION_ATTEMPTS) throw new Error(`extraction kept failing after ${attempt} attempts: ${error}`);
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
    log(`  extraction failed (${error.slice(0, 120)}), retrying in ${Math.round(delay / 1000)}s`);
    await sleep(delay);
  }
}
