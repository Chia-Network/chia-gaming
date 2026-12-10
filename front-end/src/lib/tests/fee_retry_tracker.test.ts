import { FeeRetryTracker } from '../session/feeRetryTracker';

const miss = (submissionId: string, broadcast: boolean) =>
  ({ submissionId, applied: false, message: 'Configured fee was not applied', broadcast }) as const;
const applied = (submissionId: string) => ({ submissionId, applied: true }) as const;

describe('FeeRetryTracker', () => {
  it('always notifies a fee-less first broadcast', () => {
    const tracker = new FeeRetryTracker();
    expect(tracker.record(miss('a', true))).toBe(true);
  });

  it('keeps automatic upgrade failures quiet until the player retries', () => {
    const tracker = new FeeRetryTracker();
    tracker.record(miss('a', true));
    expect(tracker.record(miss('a', false))).toBe(false);

    tracker.retryAll();
    expect(tracker.record(miss('a', false))).toBe(true);
    // One notice per Try Again: a later automatic failure is quiet again.
    expect(tracker.record(miss('a', false))).toBe(false);
  });

  it('reports every submission one Try Again retried, not just the first', () => {
    const tracker = new FeeRetryTracker();
    tracker.record(miss('a', true));
    tracker.record(miss('b', true));
    tracker.retryAll();

    expect(tracker.record(applied('a'))).toBe(false);
    expect(tracker.record(miss('b', false))).toBe(true);
  });

  it('stops retrying a submission once its fee is applied', () => {
    const tracker = new FeeRetryTracker();
    tracker.record(miss('a', true));
    tracker.record(applied('a'));
    tracker.retryAll();
    expect(tracker.record(miss('a', false))).toBe(false);
  });
});
