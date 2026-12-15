import type { RecallEngine, RecallSemanticMemoryScope } from "@recall/engine";

/**
 * Runs pending extraction in the background, one run at a time. A start while a run is going
 * schedules exactly one more run, so messages saved mid-run are not missed and bursts don't pile up.
 * A failed run is logged, never thrown: the messages stay pending for the next run.
 */
export class BackgroundExtraction {
  private running: Promise<void> | undefined;
  private rerun = false;
  private closed = false;

  constructor(
    private readonly engine: RecallEngine,
    private readonly scope: RecallSemanticMemoryScope,
    private readonly log: (message: string) => void,
  ) {}

  /** Starts a run (or schedules one after the current run) and returns at once. */
  start(): void {
    if (this.closed) return;
    if (this.running) {
      this.rerun = true;
      return;
    }
    this.running = this.loop().finally(() => {
      this.running = undefined;
    });
  }

  /** Resolves when no run is going or scheduled. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  /**
   * Stops new runs and waits for the current one, up to `timeoutMs`. Returns false on timeout;
   * whatever didn't finish stays pending for the next process's catch-up.
   */
  async close(timeoutMs: number): Promise<boolean> {
    this.closed = true;
    this.rerun = false;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([this.idle().then(() => true), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async runOnce(): Promise<void> {
    const { processed, failed } = await this.engine.semanticMemory.processPendingExtractions(this.scope);
    const extracted = countMessages(processed);
    if (extracted > 0) {
      this.log(`extracted memories from ${extracted} message${extracted === 1 ? "" : "s"}`);
    }
    const leftPending = countMessages(failed);
    if (leftPending > 0) {
      this.log(`extraction failed for ${leftPending} message${leftPending === 1 ? "" : "s"}, `
        + `left pending: ${failed[0]?.error}`);
    }
  }

  private async loop(): Promise<void> {
    do {
      this.rerun = false;
      try {
        await this.runOnce();
      } catch (error) {
        this.log(`background extraction failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    } while (this.rerun && !this.closed);
  }
}

function countMessages(batches: Array<{ messageIds: string[] }>): number {
  return batches.reduce((count, batch) => count + batch.messageIds.length, 0);
}
