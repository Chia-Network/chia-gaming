import type { FeeOutcome } from './submissionPump';

/**
 * Decides which fee-not-applied outcomes get a Try Again notice. A fee-less
 * first broadcast always does. A failed fee upgrade (nothing broadcast) does
 * only for a submission the player asked to retry, so automatic upgrades after
 * a wallet reconnect stay quiet. Submissions are tracked separately because
 * one Try Again retries every submission still missing its fee.
 */
export class FeeRetryTracker {
  /** Submissions whose configured fee is still missing. */
  private readonly missing = new Set<string>();
  /** Of those, the ones the player asked to retry. */
  private readonly retrying = new Set<string>();

  /** Record an outcome; returns whether it should raise a Try Again notice. */
  record(outcome: FeeOutcome): boolean {
    const id = outcome.submissionId;
    if (outcome.applied) {
      this.missing.delete(id);
      this.retrying.delete(id);
      return false;
    }
    this.missing.add(id);
    const retried = this.retrying.delete(id);
    return outcome.broadcast || retried;
  }

  /** The player pressed Try Again: every missing fee is now being retried. */
  retryAll(): void {
    for (const id of this.missing) this.retrying.add(id);
  }
}
