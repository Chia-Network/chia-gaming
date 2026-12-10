import 'fake-indexeddb/auto';

import { SubmissionPump, type FeeOutcome } from '../session/submissionPump';
import type { ChiaGame, TransactionSubmission } from '../../types/ChiaGaming';

const WARNING =
  'Configured fee was not applied: Request expired. Please try again. The transaction will be attempted without a fee.';

const submission: TransactionSubmission = {
  id: 'fee-outcome',
  attempt_token: 'first',
  predecessor_attempt_token: null,
  relationship: 'initial',
  bundle: { spends: [] },
  fee_request: { amount: '10', target: 'ab'.repeat(32) },
};

function finalized(fields: {
  disposition: 'attached' | 'unused';
  shouldBroadcast: boolean;
  warning?: string;
}) {
  return {
    protocol_bundle: { spends: [] },
    bundle: {},
    applied_fee: fields.disposition === 'attached' ? '10' : '0',
    fee_source_disposition: fields.disposition,
    variant_fingerprint: 'variant',
    should_broadcast: fields.shouldBroadcast,
    ...(fields.warning ? { warning: fields.warning } : {}),
  };
}

async function runPump(result: ReturnType<typeof finalized>) {
  const reportFeeOutcome = jest.fn<void, [FeeOutcome]>();
  const reportWarning = jest.fn();
  const spend = jest.fn(async () => ({ status: 'acknowledged' as const }));
  const cradle = {
    finalize_submission_attempt: jest.fn(() => result),
    acknowledge_submission_attempt: jest.fn(),
    relinquish_submission_attempt: jest.fn(),
  } as unknown as ChiaGame;
  const pump = new SubmissionPump({
    getCradle: () => cradle,
    getBlockchain: () => ({ rpc: { isReadyForPlay: () => true, spend } as never }),
    getRewardPuzzleHash: () => '11'.repeat(32),
    // No wallet owner: the fee source fails without touching a wallet.
    getWalletOwner: () => null,
    getInstallationPlayerId: () => 'player',
    isRetired: () => false,
    isPublishingDisabled: () => false,
    enqueueResult: async (work) => work(),
    releaseAfterPersistence: (_key, work) => Promise.resolve().then(work),
    requestCommit: jest.fn(),
    reportWarning,
    reportFeeOutcome,
    reportLocalFailure: jest.fn(),
    reportError: jest.fn(),
    requestFreshSync: jest.fn(),
  });
  try {
    pump.providerReady(true);
    pump.submit(submission);
    for (let turn = 0; turn < 50 && !pump.isQuiescent(); turn += 1) {
      await pump.flush();
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(pump.isQuiescent()).toBe(true);
  } finally {
    pump.retireAll();
  }
  return { reportFeeOutcome, reportWarning, spend };
}

describe('submission pump fee outcomes', () => {
  it('reports a fee-less first broadcast as a fee outcome, not a generic warning', async () => {
    const { reportFeeOutcome, reportWarning, spend } = await runPump(
      finalized({ disposition: 'unused', shouldBroadcast: true, warning: WARNING }),
    );
    expect(spend).toHaveBeenCalledTimes(1);
    expect(reportFeeOutcome).toHaveBeenCalledWith({
      applied: false,
      message: WARNING,
      broadcast: true,
    });
    expect(reportWarning).not.toHaveBeenCalled();
  });

  it('reports a failed fee upgrade even though nothing is broadcast', async () => {
    const { reportFeeOutcome, spend } = await runPump(
      finalized({ disposition: 'unused', shouldBroadcast: false, warning: WARNING }),
    );
    expect(spend).not.toHaveBeenCalled();
    expect(reportFeeOutcome).toHaveBeenCalledWith({
      applied: false,
      message: WARNING,
      broadcast: false,
    });
  });

  it('reports an attached fee', async () => {
    const { reportFeeOutcome } = await runPump(
      finalized({ disposition: 'attached', shouldBroadcast: true }),
    );
    expect(reportFeeOutcome).toHaveBeenCalledWith({ applied: true });
    expect(reportFeeOutcome).toHaveBeenCalledTimes(1);
  });
});
