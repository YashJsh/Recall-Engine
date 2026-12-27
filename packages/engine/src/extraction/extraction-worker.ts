import { setTimeout as sleep } from "node:timers/promises";
import type { MemoryScope } from "../memory-index/memory-scope.js";
import type { PendingExtractionResult } from "./pending-extractions.js";

export const DEFAULT_EXTRACTION_POLL_MS = 5_000;
/** Longer waits overflow Node's timers, which then fire at once. */
const MAX_EXTRACTION_POLL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_WORKER_STOP_TIMEOUT_MS = 10_000;

export interface ExtractionWorkerOptions {
  /** Wait after each run finishes, so runs never overlap. */
  pollMs?: number;
  log?: (message: string) => void;
}

/** What the worker polls. */
export interface ExtractionSource {
  /** Users to process in this run. */
  listUsers(): Promise<MemoryScope[]>;
  /** Extracts the user's due messages. Takes no new batch once `signal` aborts. */
  process(scope: MemoryScope, signal: AbortSignal): Promise<PendingExtractionResult>;
}

/**
 * Extracts due pending messages in the background: a run at once, then another `pollMs` after each
 * one finishes, until stopped. Users are processed one after another. A failed run is logged, never
 * thrown: its messages stay pending for a later run.
 */
export class ExtractionWorker {
  private readonly stopping = new AbortController();
  private readonly pollMs: number;
  private readonly log: (message: string) => void;
  private readonly finished: Promise<void>;

  constructor(private readonly source: ExtractionSource, options: ExtractionWorkerOptions = {}) {
    this.pollMs = options.pollMs ?? DEFAULT_EXTRACTION_POLL_MS;
    if (!(this.pollMs >= 1 && this.pollMs <= MAX_EXTRACTION_POLL_MS)) {
      throw new Error("pollMs must be a wait in milliseconds, from 1 to one day");
    }
    this.log = options.log ?? ((message) => console.error(`recall-engine: ${message}`));
    this.finished = this.poll();
  }

  /**
   * Starts no new batch and waits for the current one, up to `timeoutMs`. False on timeout. Whatever
   * didn't finish stays pending.
   */
  async stop(timeoutMs = DEFAULT_WORKER_STOP_TIMEOUT_MS): Promise<boolean> {
    this.stopping.abort();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([this.finished.then(() => true), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async poll(): Promise<void> {
    const { signal } = this.stopping;
    while (!signal.aborted) {
      await this.runOnce(signal);
      // Rejects only when stopped mid-wait.
      await sleep(this.pollMs, undefined, { signal }).catch(() => undefined);
    }
  }

  private async runOnce(signal: AbortSignal): Promise<void> {
    let users: MemoryScope[];
    try {
      users = await this.source.listUsers();
    } catch (error) {
      this.log(`extraction poll failed: ${errorMessage(error)}`);
      return;
    }
    for (const user of users) {
      if (signal.aborted) return;
      try {
        this.report(user, await this.source.process(user, signal));
      } catch (error) {
        // One user's failure doesn't hold back the others.
        this.log(`extraction poll failed for user ${user.userId}: ${errorMessage(error)}`);
      }
    }
  }

  private report(user: MemoryScope, { processed, failed }: PendingExtractionResult): void {
    const extracted = countMessages(processed);
    if (extracted > 0) this.log(`extracted memories from ${messageCount(extracted)} of user ${user.userId}`);
    const leftPending = countMessages(failed);
    if (leftPending > 0) {
      this.log(`extraction failed for ${messageCount(leftPending)} of user ${user.userId}, `
        + `left pending: ${failed[0]?.error}`);
    }
  }
}

function countMessages(batches: Array<{ messageIds: string[] }>): number {
  return batches.reduce((count, batch) => count + batch.messageIds.length, 0);
}

function messageCount(count: number): string {
  return `${count} message${count === 1 ? "" : "s"}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
