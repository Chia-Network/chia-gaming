import { observeWasmEvents } from './session_execution.harness';
import { expectConsoleError } from '../../../scripts/testSetup';
import type { InternalBlockchainInterface, WalletSubmitOutcome } from '../../types/ChiaGaming';
import { SessionController } from '../session/SessionController';
import { storageRepository } from '../session/storageRepository';
import { BlockchainPoller } from '../wallet/BlockchainPoller';
import { mockRpc, submissionDrain, wasmResult } from './message_protocol.harness';
import {
  bestEffortWalletRpc,
  commitRuntime,
  ControlledRuntime,
  nextAttempt,
  setup,
  submission,
} from './runtime_capability.harness';

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50 && !check(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe('submission pump delivery and lifecycle', () => {
  it('clears a visible fee wallet wait immediately when execution retires', async () => {
    let finishApproval!: () => void;
    const beginCreation = jest.fn(async () => {
      await new Promise<void>((resolve) => {
        finishApproval = resolve;
      });
      return {
        kind: 'unavailable' as const,
        reason: 'approval ended',
        mutation: 'not-started' as const,
      };
    });
    const { controller, blockchain, submit } = setup(jest.fn(), bestEffortWalletRpc(beginCreation));
    const lease = new ControlledRuntime();
    const target = '22'.repeat(32);
    const updates: Array<string | null> = [];
    const unsubscribe = controller.frontend.subscribe((event) => {
      if (event.type === 'fee-wallet-wait') updates.push(event.coinId);
    });
    try {
      commitRuntime(controller, lease);
      submit({ ...submission('fee-approval'), fee_request: { target, amount: '10' } });
      const launch = lease.launch('submission:fee-approval');
      await waitFor(() => beginCreation.mock.calls.length > 0);

      expect(controller.frontend.snapshot().feeWalletCoinId).toBe(target);
      controller.retireExecution();
      expect(controller.frontend.snapshot().feeWalletCoinId).toBeNull();
      expect(updates).toEqual([target, null]);

      controller.cleanup();
      finishApproval();
      await launch;
      expect(updates).toEqual([target, null]);
    } finally {
      unsubscribe();
      controller.cleanup();
      blockchain.detachProvider();
    }
  });

  it('acknowledges delivery when the wallet reports a pending broadcast', async () => {
    const spend = jest.fn().mockResolvedValue({ status: 'provisional', detail: 'PENDING' });
    const { blockchain, controller, cradle, submit } = setup(spend);
    const lease = new ControlledRuntime();
    const first = submission('provisional');
    const updateCoinInterest = jest.spyOn(blockchain, 'updateCoinInterest');
    try {
      commitRuntime(controller, lease);
      submit(first);
      await lease.launch('submission:provisional');
      await controller.flushTransactionSubmissions();
      expect(cradle.acknowledge_submission_attempt).toHaveBeenCalledWith(first.attempt_token);
      expect(cradle.submission_attempt_unavailable).not.toHaveBeenCalled();
      expect(cradle.reject_submission_attempt).not.toHaveBeenCalled();
      expect(updateCoinInterest).not.toHaveBeenCalledWith(controller);
      expect(spend).toHaveBeenCalledTimes(1);
    } finally {
      controller.cleanup();
      blockchain.retire();
    }
  });

  it.each(['acknowledged', 'still limited', 'retired'] as const)(
    'honors the broadcast rate limit when the submission is %s',
    async (result) => {
      jest.useFakeTimers();
      const rateLimit = {
        status: 'rejected',
        detail: 'Rate limit exceeded, please try again in 1 seconds',
      };
      const spend = jest
        .fn()
        .mockResolvedValueOnce(rateLimit)
        .mockResolvedValue(result === 'still limited' ? rateLimit : { status: 'acknowledged' });
      const { blockchain, controller, cradle, submit } = setup(spend);
      const lease = new ControlledRuntime();
      const tx = submission('rate-limited');
      try {
        commitRuntime(controller, lease);
        submit(tx);
        await lease.launch('submission:rate-limited');
        await jest.advanceTimersByTimeAsync(999);
        expect(spend).toHaveBeenCalledTimes(1);
        expect(cradle.reject_submission_attempt).not.toHaveBeenCalled();
        if (result === 'retired') {
          cradle.drain_submissions.mockReturnValueOnce(submissionDrain([], [tx.id]));
          controller.processResult(wasmResult());
        }
        await jest.advanceTimersByTimeAsync(1000);
        await controller.flushTransactionSubmissions();

        expect(spend).toHaveBeenCalledTimes(result === 'retired' ? 1 : 2);
        if (result !== 'retired') expect(spend.mock.calls[1]).toEqual(spend.mock.calls[0]);
        expect(cradle.finalize_submission_attempt).toHaveBeenCalledTimes(1);
        expect(cradle.acknowledge_submission_attempt).toHaveBeenCalledTimes(
          result === 'acknowledged' ? 1 : 0,
        );
        expect(cradle.reject_submission_attempt).toHaveBeenCalledTimes(
          result === 'still limited' ? 1 : 0,
        );
      } finally {
        controller.cleanup();
        blockchain.retire();
        jest.useRealTimers();
      }
    },
  );

  it('retries the exact transaction through a replacement wallet while the old call stays pending', async () => {
    let resolveOldSpend!: (outcome: WalletSubmitOutcome) => void;
    const oldSpend = jest.fn(
      () =>
        new Promise<WalletSubmitOutcome>((resolve) => {
          resolveOldSpend = resolve;
        }),
    );
    const { blockchain, controller, cradle, submit } = setup(oldSpend);
    const newSpend = jest.fn().mockResolvedValue({ status: 'acknowledged' });
    const replacement = new BlockchainPoller({ ...mockRpc, spend: newSpend }, 60_000);
    const lease = new ControlledRuntime();
    const first = submission('wallet-replacement');
    const replay = nextAttempt(first, 'wallet-replacement-attempt-2');
    try {
      commitRuntime(controller, lease);
      submit(first);
      await lease.launch('submission:wallet-replacement');
      await waitFor(() => oldSpend.mock.calls.length === 1);
      expect(oldSpend).toHaveBeenCalledTimes(1);

      controller.setWallet(null);
      blockchain.retire();
      controller.setWallet(replacement);
      await controller.flushTransactionSubmissions();
      expect(cradle.submission_attempt_unavailable).toHaveBeenCalledWith(first.attempt_token);

      cradle.drain_submissions.mockReturnValueOnce(submissionDrain([replay]));
      await controller.reportChainSnapshotReady(100n);
      await lease.launch('submission:wallet-replacement');
      await controller.flushTransactionSubmissions();
      expect(newSpend).toHaveBeenCalledTimes(1);
      expect(newSpend.mock.calls[0]).toEqual(oldSpend.mock.calls[0]);
      expect(cradle.acknowledge_submission_attempt).toHaveBeenCalledTimes(1);
      expect(cradle.acknowledge_submission_attempt).toHaveBeenCalledWith(replay.attempt_token);

      resolveOldSpend({ status: 'acknowledged' });
      await controller.flushTransactionSubmissions();
      expect(cradle.acknowledge_submission_attempt).toHaveBeenCalledTimes(1);
      expect(newSpend).toHaveBeenCalledTimes(1);
    } finally {
      resolveOldSpend?.({ status: 'acknowledged' });
      controller.cleanup();
      replacement.retire();
    }
  });

  it('requests one fee per distinct transaction when submissions and readiness are repeated', async () => {
    const beginCreation = jest.fn().mockImplementation((operation) => ({
      kind: 'created-reserved',
      material: { kind: 'offer', offer: `offer-${operation.purpose.operationId}` },
      tradeId: `trade-${operation.purpose.operationId}`,
    }));
    const { blockchain, controller, submit } = setup(
      jest.fn().mockResolvedValue({ status: 'acknowledged' }),
      bestEffortWalletRpc(beginCreation),
    );
    const lease = new ControlledRuntime();
    try {
      commitRuntime(controller, lease);
      for (const [id, target] of [
        ['channel-spend', '22'],
        ['unroll-spend', '33'],
      ]) {
        const tx = { ...submission(id), fee_request: { target: target.repeat(32), amount: '10' } };
        submit(tx);
        submit(tx);
        await lease.launch(`submission:${id}`);
        await controller.flushPendingWork();
      }
      blockchain.refreshProviderReadiness();
      await controller.flushPendingWork();
      expect(beginCreation).toHaveBeenCalledTimes(2);
      expect(beginCreation.mock.calls.map(([, request]) => request.concurrentSpendCoinId)).toEqual([
        '22'.repeat(32),
        '33'.repeat(32),
      ]);
    } finally {
      controller.cleanup();
      blockchain.detachProvider();
    }
  });

  it('rebroadcasts a restored fee-bearing transaction without acquiring another offer', async () => {
    const beginCreation = jest.fn();
    const spend = jest.fn().mockResolvedValue({ status: 'acknowledged' });
    const { blockchain, controller, cradle, submit } = setup(
      spend,
      bestEffortWalletRpc(beginCreation),
    );
    const selector = (
      controller as unknown as {
        walletProviderOwnerSelector(): { installationPlayerId: string; peerSessionId: string };
      }
    ).walletProviderOwnerSelector();
    storageRepository._replaceApplicationStateForTests({
      ...storageRepository.loadState(),
      walletContext: controller.getWalletProviderScope(),
      feeAttachments: [
        {
          owner: { ...selector, providerScope: controller.getWalletProviderScope() },
          submissionId: 'restored-fee-bearing',
          stage: 'retained-for-replay',
          providerReservationId: 'original-offer',
          reason: 'fee-offer-created',
        },
      ],
    });
    const lease = new ControlledRuntime();
    try {
      commitRuntime(controller, lease);
      submit(submission('restored-fee-bearing'));
      await lease.launch('submission:restored-fee-bearing');
      await controller.flushPendingWork();
      expect(beginCreation).not.toHaveBeenCalled();
      expect(cradle.finalize_submission_attempt).toHaveBeenCalledWith(
        'restored-fee-bearing-attempt-1',
        undefined,
      );
      expect(spend).toHaveBeenCalledTimes(1);
      expect(storageRepository.feeAttachments()).toEqual([
        expect.objectContaining({
          stage: 'retained-for-replay',
          providerReservationId: 'original-offer',
        }),
      ]);
    } finally {
      controller.cleanup();
      blockchain.detachProvider();
    }
  });

  it('uses a replacement wallet for fresh fee demand while retiring the old unresolved request', async () => {
    const { blockchain, controller, submit } = setup(
      jest.fn().mockResolvedValue({ status: 'acknowledged' }),
    );
    const owner = {
      installationPlayerId: 'submission-handoff',
      peerSessionId: '00'.repeat(16),
      providerScope: controller.getWalletProviderScope(),
    };
    storageRepository._replaceApplicationStateForTests({
      ...storageRepository.loadState(),
      walletContext: owner.providerScope,
      feeAttachments: [
        {
          owner,
          submissionId: 'pending-fee',
          stage: 'creating',
          disposition: 'active',
          recoveryId: 'original-recovery',
          request: {
            kind: 'fee',
            uniqueId: owner.installationPlayerId,
            fee: 10n,
            concurrentSpendCoinId: '22'.repeat(32),
          },
          reason: 'awaiting-wallet-response',
        },
      ],
    });
    controller.setWallet(null);
    blockchain.detachProvider();
    const beginCreation = jest.fn().mockResolvedValue({
      kind: 'created-reserved',
      material: { kind: 'offer', offer: 'offer-new' },
      tradeId: 'new-trade',
    });
    const cancel = jest.fn();
    const replacement = new BlockchainPoller(
      {
        ...mockRpc,
        spend: jest.fn().mockResolvedValue({ status: 'acknowledged' }),
        getWalletOfferProvider: () => ({
          capability: 'best-effort',
          scope: { provider: 'cloud', walletId: 'Wallet_other' },
          beginCreation,
          cancel,
        }),
      } as InternalBlockchainInterface,
      60_000,
    );
    try {
      replacement.refreshProviderReadiness();
      controller.setWallet(replacement);
      const lease = new ControlledRuntime();
      commitRuntime(controller, lease);
      submit({
        ...submission('pending-fee'),
        fee_request: { target: '22'.repeat(32), amount: '10' },
      });
      await lease.launch('submission:pending-fee');
      await controller.flushPendingWork();
      expect(beginCreation).toHaveBeenCalledTimes(1);
      expect(cancel).not.toHaveBeenCalled();
      expect(storageRepository.feeAttachments()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            owner,
            recoveryId: 'original-recovery',
            stage: 'creating',
            disposition: 'cancel-on-create',
          }),
          expect.objectContaining({ providerReservationId: 'new-trade' }),
        ]),
      );
    } finally {
      controller.cleanup();
      replacement.detachProvider();
    }
  });

  it('uses the new wallet for new fees while retiring old fees through their original wallet', async () => {
    const oldBegin = jest.fn().mockResolvedValue({
      kind: 'created-reserved',
      material: { kind: 'offer', offer: 'offer-old' },
      tradeId: 'old-trade',
    });
    const oldCancel = jest.fn().mockResolvedValue({ status: 'cancelled' });
    const { blockchain, controller, cradle, submit } = setup(
      jest.fn().mockResolvedValue({ status: 'acknowledged' }),
      bestEffortWalletRpc(oldBegin, oldCancel),
    );
    const lease = new ControlledRuntime();
    const scope = { provider: 'cloud' as const, walletId: 'Wallet_new' };
    const newBegin = jest.fn().mockResolvedValue({
      kind: 'created-reserved',
      material: { kind: 'offer', offer: 'offer-new' },
      tradeId: 'new-trade',
    });
    const newCancel = jest.fn();
    const replacement = new BlockchainPoller(
      {
        ...mockRpc,
        spend: jest.fn().mockResolvedValue({ status: 'acknowledged' }),
        getWalletOfferProvider: () => ({
          capability: 'best-effort',
          scope,
          beginCreation: newBegin,
          cancel: newCancel,
        }),
      } as InternalBlockchainInterface,
      60_000,
    );
    try {
      commitRuntime(controller, lease);
      submit({ ...submission('old-fee'), fee_request: { target: '22'.repeat(32), amount: '10' } });
      await lease.launch('submission:old-fee');
      await controller.flushPendingWork();
      expect(oldBegin).toHaveBeenCalledTimes(1);
      const oldOwner = storageRepository.feeAttachments()[0].owner;
      controller.setWallet(null);
      blockchain.detachProvider();
      replacement.refreshProviderReadiness();
      controller.setWallet(replacement);
      (cradle.drain_submissions as jest.Mock).mockReturnValueOnce(
        submissionDrain([], ['old-fee'], [], [{ id: 'old-fee', fee_spent: false }]),
      );
      controller.processResult(wasmResult());
      submit({ ...submission('new-fee'), fee_request: { target: '33'.repeat(32), amount: '10' } });
      await lease.launch('submission:new-fee');
      await controller.flushPendingWork();
      expect(newBegin).toHaveBeenCalledTimes(1);
      expect(newCancel).not.toHaveBeenCalled();
      expect(oldCancel).not.toHaveBeenCalled();
      expect(storageRepository.feeAttachments()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            owner: oldOwner,
            stage: 'cancel-required',
            providerReservationId: 'old-trade',
          }),
          expect.objectContaining({
            owner: { ...oldOwner, providerScope: scope },
            providerReservationId: 'new-trade',
          }),
        ]),
      );
      blockchain.refreshProviderReadiness();
      await waitFor(() => oldCancel.mock.calls.length === 1);
      expect(oldCancel).toHaveBeenCalledWith('old-trade');
      expect(newCancel).not.toHaveBeenCalled();
    } finally {
      controller.cleanup();
      blockchain.detachProvider();
      replacement.detachProvider();
    }
  });
  it('retires a delivery before persistence-gated launch', async () => {
    const spend = jest.fn().mockResolvedValue({ status: 'acknowledged' });
    const { controller, cradle, submit } = setup(spend);
    const lease = new ControlledRuntime();
    try {
      commitRuntime(controller, lease);
      submit(submission('retired-before-launch'));
      expect(lease.has('submission:retired-before-launch')).toBe(true);

      (
        controller as unknown as {
          handleRetiredSubmissionIds(ids: string[]): void;
        }
      ).handleRetiredSubmissionIds(['retired-before-launch']);
      await lease.launch('submission:retired-before-launch');
      await controller.flushPendingWork();

      expect(spend).not.toHaveBeenCalled();
      expect(cradle.finalize_submission_attempt).not.toHaveBeenCalled();
      expect(cradle.acknowledge_submission_attempt).not.toHaveBeenCalled();
      expect(cradle.reject_submission_attempt).not.toHaveBeenCalled();
    } finally {
      controller.cleanup();
    }
  });

  it.each([
    { status: 'acknowledged' as const },
    { status: 'rejected' as const, detail: 'late rejection' },
  ])('makes a late $status wallet completion harmless after retirement', async (outcome) => {
    let resolveSpend!: (value: typeof outcome) => void;
    const spend = jest.fn(
      () =>
        new Promise<typeof outcome>((resolve) => {
          resolveSpend = resolve;
        }),
    );
    const { controller, cradle, submit } = setup(spend);
    const lease = new ControlledRuntime();
    try {
      commitRuntime(controller, lease);
      submit(submission(`retired-after-${outcome.status}`));
      const launch = lease.launch(`submission:retired-after-${outcome.status}`);
      for (let i = 0; i < 20 && spend.mock.calls.length === 0; i += 1) {
        await Promise.resolve();
      }
      expect(spend).toHaveBeenCalledTimes(1);

      (
        controller as unknown as {
          handleRetiredSubmissionIds(ids: string[]): void;
        }
      ).handleRetiredSubmissionIds([`retired-after-${outcome.status}`]);
      resolveSpend(outcome);
      await launch;
      await controller.flushPendingWork();

      expect(cradle.acknowledge_submission_attempt).not.toHaveBeenCalled();
      expect(cradle.reject_submission_attempt).not.toHaveBeenCalled();
      expect(cradle.drain_submissions).not.toHaveBeenCalled();
    } finally {
      controller.cleanup();
    }
  });

  it.each([
    { status: 'acknowledged' as const },
    { status: 'rejected' as const, detail: 'old rejection' },
    { status: 'unavailable' as const, detail: 'old transport failure' },
  ])(
    'delivers a revived intent while its retired attempt unwinds with $status',
    async (outcome) => {
      let finishOld!: (value: typeof outcome) => void;
      const spend = jest
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<typeof outcome>((resolve) => {
              finishOld = resolve;
            }),
        )
        .mockResolvedValue({ status: 'acknowledged' });
      const { controller, cradle, submit } = setup(spend);
      const lease = new ControlledRuntime();
      const old = submission('revived-during-unwind');
      const revived = nextAttempt(old, 'revived-during-unwind-attempt-2');
      try {
        commitRuntime(controller, lease);
        submit(old);
        await lease.launch(`submission:${old.id}`);
        await waitFor(() => spend.mock.calls.length === 1);
        expect(spend).toHaveBeenCalledTimes(1);
        (
          controller as unknown as { handleRetiredSubmissionIds(ids: string[]): void }
        ).handleRetiredSubmissionIds([old.id]);
        submit(old);
        expect(lease.has(`submission:${old.id}`)).toBe(false);
        submit(revived);
        expect(lease.has(`submission:${old.id}`)).toBe(true);
        await lease.launch(`submission:${old.id}`);
        expect(spend).toHaveBeenCalledTimes(1);
        finishOld(outcome);
        await controller.flushPendingWork();
        expect(spend).toHaveBeenCalledTimes(2);
        expect(cradle.acknowledge_submission_attempt).toHaveBeenCalledTimes(1);
        expect(cradle.acknowledge_submission_attempt).toHaveBeenCalledWith(revived.attempt_token);
        expect(cradle.reject_submission_attempt).not.toHaveBeenCalled();
        expect(cradle.submission_attempt_unavailable).not.toHaveBeenCalled();
        expect(cradle.relinquish_submission_attempt).not.toHaveBeenCalledWith(old.attempt_token);
      } finally {
        controller.cleanup();
      }
    },
  );

  it('replaces an unlaunched bridge entry with the latest Rust attempt', async () => {
    const spend = jest.fn().mockResolvedValue({ status: 'acknowledged' });
    const { controller, cradle, submit } = setup(spend);
    const lease = new ControlledRuntime(undefined, 'submission-relinquishment:');
    const first = submission('prelaunch-successor');
    const successor = nextAttempt(first, 'prelaunch-successor-attempt-2');
    try {
      commitRuntime(controller, lease);
      submit(first);
      submit(successor);
      for (
        let pass = 0;
        pass < 20 && (cradle.relinquish_submission_attempt as jest.Mock).mock.calls.length === 0;
        pass += 1
      ) {
        await Promise.resolve();
      }
      expect(cradle.finalize_submission_attempt).not.toHaveBeenCalled();
      const relinquishmentKey =
        'submission-relinquishment:prelaunch-successor:prelaunch-successor-attempt-1';
      for (let pass = 0; pass < 20 && !lease.has(relinquishmentKey); pass += 1) {
        await Promise.resolve();
      }
      await lease.launch(relinquishmentKey);
      await controller.flushTransactionSubmissions();
      await lease.launch('submission:prelaunch-successor');
      const successorRelinquishmentKey =
        'submission-relinquishment:prelaunch-successor:prelaunch-successor-attempt-2';
      for (let pass = 0; pass < 20 && !lease.has(successorRelinquishmentKey); pass += 1) {
        await Promise.resolve();
      }
      await lease.launch(successorRelinquishmentKey);
      await controller.flushPendingWork();

      expect(cradle.finalize_submission_attempt).toHaveBeenCalledTimes(1);
      expect(cradle.finalize_submission_attempt).toHaveBeenCalledWith(
        successor.attempt_token,
        undefined,
      );
      expect(cradle.acknowledge_submission_attempt).toHaveBeenCalledWith(successor.attempt_token);
      expect(cradle.relinquish_submission_attempt).toHaveBeenCalledWith(first.attempt_token);
      expect(spend).toHaveBeenCalledTimes(1);
    } finally {
      controller.cleanup();
    }
  });

  it('retains coordinator ownership until relinquishment is checkpointed', async () => {
    const spend = jest.fn().mockResolvedValue({ status: 'acknowledged' });
    const { controller, cradle, submit } = setup(spend);
    const lease = new ControlledRuntime(undefined, 'submission-relinquishment:');
    try {
      commitRuntime(controller, lease);
      submit(submission('checkpointed-relinquishment'));
      await lease.launch('submission:checkpointed-relinquishment');
      for (
        let pass = 0;
        pass < 20 && (cradle.relinquish_submission_attempt as jest.Mock).mock.calls.length === 0;
        pass += 1
      ) {
        await Promise.resolve();
      }

      expect(cradle.relinquish_submission_attempt).toHaveBeenCalledWith(
        'checkpointed-relinquishment-attempt-1',
      );
      expect(
        (
          controller as unknown as {
            submissionPump: { isQuiescent(): boolean };
          }
        ).submissionPump.isQuiescent(),
      ).toBe(false);

      const relinquishmentKey =
        'submission-relinquishment:checkpointed-relinquishment:checkpointed-relinquishment-attempt-1';
      for (let pass = 0; pass < 20 && !lease.has(relinquishmentKey); pass += 1) {
        await Promise.resolve();
      }
      await lease.launch(relinquishmentKey);
      await controller.flushPendingWork();
      expect(
        (
          controller as unknown as {
            submissionPump: { isQuiescent(): boolean };
          }
        ).submissionPump.isQuiescent(),
      ).toBe(true);
    } finally {
      controller.cleanup();
    }
  });

  it('preserves a successor that arrives during launched-attempt relinquishment', async () => {
    const spend = jest.fn().mockResolvedValue({ status: 'acknowledged' });
    const { controller, cradle, submit } = setup(spend);
    const lease = new ControlledRuntime(undefined, 'submission-relinquishment:');
    const first = submission('successor-during-relinquishment');
    const successor = nextAttempt(first, 'successor-during-relinquishment-attempt-2');
    const firstRelinquishment =
      'submission-relinquishment:successor-during-relinquishment:successor-during-relinquishment-attempt-1';
    const successorRelinquishment =
      'submission-relinquishment:successor-during-relinquishment:successor-during-relinquishment-attempt-2';
    try {
      commitRuntime(controller, lease);
      submit(first);
      await lease.launch('submission:successor-during-relinquishment');
      for (let pass = 0; pass < 20 && !lease.has(firstRelinquishment); pass += 1) {
        await Promise.resolve();
      }

      submit(successor);
      await lease.launch(firstRelinquishment);
      for (
        let pass = 0;
        pass < 20 && !lease.has('submission:successor-during-relinquishment');
        pass += 1
      ) {
        await Promise.resolve();
      }

      expect(lease.has('submission:successor-during-relinquishment')).toBe(true);
      await lease.launch('submission:successor-during-relinquishment');
      for (let pass = 0; pass < 20 && !lease.has(successorRelinquishment); pass += 1) {
        await Promise.resolve();
      }
      await lease.launch(successorRelinquishment);
      await controller.flushPendingWork();

      expect(spend).toHaveBeenCalledTimes(2);
      expect(cradle.acknowledge_submission_attempt).toHaveBeenCalledWith(successor.attempt_token);
    } finally {
      controller.cleanup();
    }
  });

  describe('a displaced fee attempt whose offer the wallet will not cancel', () => {
    const feeRequest = { target: '22'.repeat(32), amount: '10' };
    const scope = { provider: 'simulator' as const, identity: 'submission-handoff' };
    const created = {
      kind: 'created-reserved' as const,
      material: { kind: 'offer' as const, offer: 'offer1displaced' },
      tradeId: 'Offer_displaced',
    };
    const cancellationRecord = [
      expect.objectContaining({
        stage: 'best-effort-cancellation-uncertain',
        providerReservationId: created.tradeId,
      }),
    ];

    function refusingWallet() {
      return {
        capability: 'recoverable-after-begin' as const,
        scope,
        beginCreation: jest.fn().mockResolvedValue({ kind: 'pending', recoveryId: 'sr-1' }),
        reconcileCreation: jest.fn(),
        beginCancellation: jest
          .fn()
          .mockResolvedValue({ status: 'unavailable', detail: 'feature flag missing' }),
        reconcileCancellation: jest.fn(),
      };
    }

    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((settle) => {
        resolve = settle;
      });
      return { promise, resolve };
    }

    function start(provider: ReturnType<typeof refusingWallet>) {
      const spend = jest.fn().mockResolvedValue({ status: 'acknowledged' });
      return {
        spend,
        ...setup(spend, {
          getWalletOfferProvider: () => provider,
        } as unknown as Partial<InternalBlockchainInterface>),
      };
    }

    async function launchSuccessor(lease: ControlledRuntime, id: string) {
      const relinquishment = `submission-relinquishment:${id}:${id}-attempt-1`;
      for (let pass = 0; pass < 200 && !lease.has(`submission:${id}`); pass += 1) {
        if (lease.has(relinquishment)) await lease.launch(relinquishment);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      await lease.launch(`submission:${id}`);
    }

    function expectFallback(cradle: { finalize_submission_attempt: unknown }, id: string) {
      expect((cradle.finalize_submission_attempt as jest.Mock).mock.calls).toEqual([
        [
          `${id}-attempt-2`,
          {
            kind: 'failure',
            reason: 'An earlier fee offer is still being retired',
          },
        ],
      ]);
    }

    it('keeps the first offer when the successor arrives during its install checkpoint', async () => {
      const provider = refusingWallet();
      provider.reconcileCreation.mockResolvedValue(created);
      const { blockchain, controller, cradle, submit } = start(provider);
      const lease = new ControlledRuntime();
      const first = { ...submission('fee-checkpoint'), fee_request: feeRequest };
      const realCheckpoint = storageRepository.checkpointDomainMutations.bind(storageRepository);
      const gate = deferred<void>();
      let gated = false;
      const checkpoint = jest
        .spyOn(storageRepository, 'checkpointDomainMutations')
        .mockImplementation(async () => {
          if (!gated && storageRepository.feeAttachments()[0]?.stage === 'reserved') {
            gated = true;
            await gate.promise;
          }
          return realCheckpoint();
        });
      try {
        commitRuntime(controller, lease);
        submit(first);
        await lease.launch('submission:fee-checkpoint');
        await waitFor(() => gated);
        submit({ ...nextAttempt(first, 'fee-checkpoint-attempt-2'), fee_request: feeRequest });
        gate.resolve();
        await waitFor(() => provider.beginCancellation.mock.calls.length === 1);
        await waitFor(() => storageRepository.feeAttachments()[0]?.stage !== 'cancel-required');
        expect(storageRepository.feeAttachments()).toEqual(cancellationRecord);

        await launchSuccessor(lease, 'fee-checkpoint');
        await waitFor(
          () => (cradle.finalize_submission_attempt as jest.Mock).mock.calls.length > 0,
        );

        expect(provider.beginCreation).toHaveBeenCalledTimes(1);
        expect(provider.beginCancellation).toHaveBeenCalledTimes(1);
        expectFallback(cradle, 'fee-checkpoint');
        expect(storageRepository.feeAttachments()).toEqual(cancellationRecord);
      } finally {
        checkpoint.mockRestore();
        controller.cleanup();
        blockchain.detachProvider();
      }
    });

    it('reconciles a restored offer once and cancels it when its attempt is superseded', async () => {
      const displaced = deferred<typeof created>();
      const provider = refusingWallet();
      provider.reconcileCreation.mockReturnValue(displaced.promise);
      const { blockchain, controller, cradle, submit } = start(provider);
      const selector = (
        controller as unknown as {
          walletProviderOwnerSelector(): { installationPlayerId: string; peerSessionId: string };
        }
      ).walletProviderOwnerSelector();
      const lease = new ControlledRuntime();
      const id = 'fee-restored';
      try {
        storageRepository._replaceApplicationStateForTests({
          ...storageRepository.loadState(),
          walletContext: scope,
          feeAttachments: [
            {
              owner: { ...selector, providerScope: scope },
              submissionId: id,
              stage: 'creating',
              disposition: 'active',
              recoveryId: 'sr-1',
              request: {
                kind: 'fee',
                uniqueId: selector.installationPlayerId,
                fee: 10n,
                concurrentSpendCoinId: feeRequest.target,
              },
              reason: 'fee-creation-pending',
            },
          ],
        });
        blockchain.channelFundingRuntime.providerReconnectReady(
          blockchain.rpc.getWalletOfferProvider(selector)!,
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(provider.reconcileCreation).not.toHaveBeenCalled();

        commitRuntime(controller, lease);
        const first = { ...submission(id), fee_request: feeRequest };
        submit(first);
        await lease.launch(`submission:${id}`);
        await waitFor(() => provider.reconcileCreation.mock.calls.length === 1);
        submit({ ...nextAttempt(first, `${id}-attempt-2`), fee_request: feeRequest });

        displaced.resolve(created);
        await waitFor(() => provider.beginCancellation.mock.calls.length === 1);
        await waitFor(() => storageRepository.feeAttachments()[0]?.stage !== 'cancel-required');
        expect(storageRepository.feeAttachments()).toEqual(cancellationRecord);

        await launchSuccessor(lease, id);
        await waitFor(
          () => (cradle.finalize_submission_attempt as jest.Mock).mock.calls.length > 0,
        );

        expect(provider.reconcileCreation).toHaveBeenCalledTimes(1);
        expect(provider.beginCreation).not.toHaveBeenCalled();
        expect(provider.beginCancellation).toHaveBeenCalledTimes(1);
        expectFallback(cradle, id);
        expect(storageRepository.feeAttachments()).toEqual(cancellationRecord);
      } finally {
        controller.cleanup();
        blockchain.detachProvider();
      }
    });
  });

  it('cancels a fee reservation returned after only its submission retires', async () => {
    let resolveFee!: (value: {
      kind: 'created-reserved';
      material: { kind: 'offer'; offer: string };
      tradeId: string;
    }) => void;
    const spend = jest.fn();
    const beginWalletOffer = jest.fn(
      () =>
        new Promise((resolve) => {
          resolveFee = resolve;
        }),
    );
    const beginWalletOfferCancellation = jest.fn().mockResolvedValue({ status: 'cancelled' });
    const { controller, cradle, submit } = setup(
      spend,
      bestEffortWalletRpc(beginWalletOffer, beginWalletOfferCancellation),
    );
    const lease = new ControlledRuntime();
    try {
      commitRuntime(controller, lease);
      submit({
        ...submission('retired-during-fee-create'),
        fee_request: { target: '22'.repeat(32), amount: '10' },
      });
      const launch = lease.launch('submission:retired-during-fee-create');
      await waitFor(() => beginWalletOffer.mock.calls.length === 1);

      (
        controller as unknown as {
          handleRetiredSubmissionIds(ids: string[]): void;
        }
      ).handleRetiredSubmissionIds(['retired-during-fee-create']);
      resolveFee({
        kind: 'created-reserved',
        material: { kind: 'offer', offer: 'offer-retired-during-create' },
        tradeId: 'trade-retired-during-create',
      });

      await launch;
      await controller.flushPendingWork();
      await waitFor(() => beginWalletOfferCancellation.mock.calls.length === 1);
      expect(beginWalletOfferCancellation).toHaveBeenCalledWith('trade-retired-during-create');
      expect(storageRepository.feeAttachments()).toEqual([]);
      expect(cradle.finalize_submission_attempt).not.toHaveBeenCalled();
      expect(spend).not.toHaveBeenCalled();
    } finally {
      controller.cleanup();
    }
  });

  it.each([
    ['opponent-variant', false],
    ['base-variant', false],
    ['fee-variant', true],
  ] as const)(
    'retains the fee until final retirement after %s lands',
    async (landedVariant, feeSpent) => {
      const spend = jest.fn().mockResolvedValue({ status: 'acknowledged' });
      const beginWalletOffer = jest.fn().mockResolvedValue({
        kind: 'created-reserved',
        material: { kind: 'offer', offer: 'offer-fee' },
        tradeId: `trade-${landedVariant}`,
      });
      const beginWalletOfferCancellation = jest.fn().mockResolvedValue({ status: 'cancelled' });
      const { controller, cradle, submit } = setup(
        spend,
        bestEffortWalletRpc(beginWalletOffer, beginWalletOfferCancellation),
      );
      const lease = new ControlledRuntime();
      try {
        commitRuntime(controller, lease);
        submit({
          ...submission(`retired-${landedVariant}`),
          fee_request: { target: '22'.repeat(32), amount: '10' },
        });
        await lease.launch(`submission:retired-${landedVariant}`);
        await controller.flushPendingWork();
        (cradle.drain_submissions as jest.Mock).mockReturnValueOnce(
          submissionDrain([], [`retired-${landedVariant}`]),
        );
        controller.processResult(wasmResult());
        (cradle.drain_submissions as jest.Mock).mockReturnValueOnce(submissionDrain());
        controller.processResult(wasmResult());
        expect(beginWalletOfferCancellation).not.toHaveBeenCalled();
        expect(storageRepository.feeAttachments()[0]?.stage).toBe('retained-for-replay');
        (cradle.drain_submissions as jest.Mock).mockReturnValueOnce(
          submissionDrain([], [], [], [{ id: `retired-${landedVariant}`, fee_spent: feeSpent }]),
        );
        controller.processResult(wasmResult());
        if (feeSpent) {
          expect(beginWalletOfferCancellation).not.toHaveBeenCalled();
          expect(storageRepository.feeAttachments()).toEqual([]);
        } else {
          await waitFor(() => beginWalletOfferCancellation.mock.calls.length === 1);
          expect(beginWalletOfferCancellation).toHaveBeenCalledWith(`trade-${landedVariant}`);
        }
      } finally {
        controller.cleanup();
      }
    },
  );

  it('retries pending fee cancellation only after provider reconnect readiness', async () => {
    const spend = jest.fn().mockResolvedValue({ status: 'acknowledged' });
    const beginWalletOffer = jest.fn().mockResolvedValue({
      kind: 'created-reserved',
      material: { kind: 'offer', offer: 'offer-fee' },
      tradeId: 'trade-reconnect-cancel',
    });
    const beginWalletOfferCancellation = jest
      .fn()
      .mockResolvedValueOnce({ status: 'unavailable', detail: 'wallet offline' })
      .mockResolvedValueOnce({ status: 'cancelled' });
    const { blockchain, controller, cradle, submit } = setup(
      spend,
      bestEffortWalletRpc(beginWalletOffer, beginWalletOfferCancellation),
    );
    const lease = new ControlledRuntime();
    try {
      commitRuntime(controller, lease);
      submit({
        ...submission('reconnect-cancel'),
        fee_request: { target: '22'.repeat(32), amount: '10' },
      });
      await lease.launch('submission:reconnect-cancel');
      await controller.flushPendingWork();
      (cradle.drain_submissions as jest.Mock).mockReturnValueOnce(
        submissionDrain(
          [],
          ['reconnect-cancel'],
          [],
          [{ id: 'reconnect-cancel', fee_spent: false }],
        ),
      );
      controller.processResult(wasmResult());
      await waitFor(() => beginWalletOfferCancellation.mock.calls.length === 1);
      await Promise.resolve();
      expect(beginWalletOfferCancellation).toHaveBeenCalledTimes(1);

      const provider = blockchain.rpc.getWalletOfferProvider({
        installationPlayerId: 'submission-handoff',
        peerSessionId: '00'.repeat(16),
      });
      expect(provider).not.toBeNull();
      blockchain.channelFundingRuntime.providerReconnectReady(provider!);
      await waitFor(() => beginWalletOfferCancellation.mock.calls.length === 2);
      await waitFor(() => storageRepository.feeAttachments().length === 0);
    } finally {
      controller.cleanup();
    }
  });

  it('does not block terminal finalization on an in-flight fee cancellation', async () => {
    const spend = jest.fn().mockResolvedValue({ status: 'acknowledged' });
    const beginWalletOffer = jest.fn().mockResolvedValue({
      kind: 'created-reserved',
      material: { kind: 'offer', offer: 'offer-fee' },
      tradeId: 'trade-terminal-nonblocking',
    });
    const beginWalletOfferCancellation = jest.fn(
      () => new Promise<{ status: 'cancelled' }>(() => {}),
    );
    const { controller, cradle, submit } = setup(
      spend,
      bestEffortWalletRpc(beginWalletOffer, beginWalletOfferCancellation),
    );
    const lease = new ControlledRuntime();
    try {
      commitRuntime(controller, lease);
      submit({
        ...submission('terminal-nonblocking'),
        fee_request: { target: '22'.repeat(32), amount: '10' },
      });
      await lease.launch('submission:terminal-nonblocking');
      await waitFor(() =>
        storageRepository.feeAttachments().some((entry) => entry.stage === 'retained-for-replay'),
      );
      (cradle.drain_submissions as jest.Mock).mockReturnValueOnce(
        submissionDrain(
          [],
          ['terminal-nonblocking'],
          [],
          [{ id: 'terminal-nonblocking', fee_spent: false }],
        ),
      );
      controller.processResult(wasmResult());
      await waitFor(() => beginWalletOfferCancellation.mock.calls.length === 1);

      await expect(controller.quiesceAndSealForTerminalFinalization()).resolves.toMatchObject({
        coinsOfInterest: [],
      });
      expect(storageRepository.feeAttachments()).toEqual([]);
    } finally {
      controller.cleanup();
    }
  });

  it.each([
    [
      'block-height observation',
      (controller: SessionController) => controller.reportNewBlock(7n),
      'report_height',
      [7n],
    ],
    [
      'coin-snapshot observation',
      (controller: SessionController) =>
        controller.reportCoinStates(8n, [
          { coin: 'coin-state', created_height: 8n, spent_height: null },
        ]),
      'report_coin_states',
      [8n, [{ coin: 'coin-state', created_height: 8n, spent_height: null }]],
    ],
  ] as const)(
    'queues a %s until a committed runtime exists',
    async (_label, deliver, cradleMethod, expectedArguments) => {
      const { controller, cradle } = setup(jest.fn());
      const lease = new ControlledRuntime();
      try {
        await deliver(controller);
        const callback = cradle[cradleMethod] as jest.Mock;
        expect(callback).not.toHaveBeenCalled();

        commitRuntime(controller, lease);
        await controller.flushPendingWork();

        expect(callback).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith(...expectedArguments);
      } finally {
        controller.cleanup();
      }
    },
  );

  it.each([
    [
      'block-height',
      'report_height',
      (controller: SessionController) => controller.reportNewBlock(9n),
    ],
    [
      'coin-snapshot',
      'report_coin_states',
      (controller: SessionController) => controller.reportCoinStates(9n, []),
    ],
  ] as const)(
    'propagates and reports a non-retirement %s callback failure',
    async (_label, cradleMethod, deliver) => {
      expectConsoleError('authoritative callback failed');
      const { controller, cradle } = setup(jest.fn());
      const lease = new ControlledRuntime();
      const errors: string[] = [];
      const subscription = observeWasmEvents(controller).subscribe((event) => {
        if (event.type === 'error') errors.push(event.error);
      });
      (cradle[cradleMethod] as jest.Mock).mockImplementation(() => {
        throw new Error('authoritative callback failed');
      });
      try {
        commitRuntime(controller, lease);
        await expect(deliver(controller)).rejects.toThrow('authoritative callback failed');
        expect(errors).toEqual(['authoritative callback failed']);
      } finally {
        subscription.unsubscribe();
        controller.cleanup();
      }
    },
  );

  it('does not duplicate scheduling when the same runtime commits repeatedly', async () => {
    const spend = jest.fn().mockResolvedValue({ status: 'acknowledged' });
    const { controller, submit } = setup(spend);
    const lease = new ControlledRuntime();
    try {
      commitRuntime(controller, lease);
      submit(submission('repeated-attach'));
      commitRuntime(controller, lease);
      commitRuntime(controller, lease);

      expect(lease.count('submission:repeated-attach')).toBe(1);
      await lease.launch('submission:repeated-attach');
      await controller.flushPendingWork();
      expect(spend).toHaveBeenCalledTimes(1);
    } finally {
      controller.cleanup();
    }
  });

  it('accepts and orders a variant upgrade under the same durable intent', async () => {
    let resolveFirstSpend!: (value: { status: 'acknowledged' }) => void;
    const spend = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ status: 'acknowledged' }>((resolve) => {
            resolveFirstSpend = resolve;
          }),
      )
      .mockResolvedValue({ status: 'acknowledged' });
    const { controller, cradle, submit } = setup(spend);
    const lease = new ControlledRuntime();
    const first = submission('variant-upgrade');
    const upgrade = nextAttempt(first, 'variant-upgrade-attempt-2');
    try {
      commitRuntime(controller, lease);
      submit(first);
      await lease.launch('submission:variant-upgrade');
      for (let pass = 0; pass < 20 && spend.mock.calls.length === 0; pass += 1) {
        await Promise.resolve();
      }
      expect(spend).toHaveBeenCalledTimes(1);

      submit(upgrade);
      resolveFirstSpend({ status: 'acknowledged' });
      for (let pass = 0; pass < 20 && !lease.has('submission:variant-upgrade'); pass += 1) {
        await Promise.resolve();
      }
      expect(lease.has('submission:variant-upgrade')).toBe(true);
      await lease.launch('submission:variant-upgrade');
      await controller.flushPendingWork();

      expect(spend).toHaveBeenCalledTimes(2);
      expect(
        (cradle.finalize_submission_attempt as jest.Mock).mock.calls.map((call) => call[0]),
      ).toEqual(['variant-upgrade-attempt-1', 'variant-upgrade-attempt-2']);
    } finally {
      controller.cleanup();
    }
  });

  it('schedules a successor without reporting a superseded in-flight wallet result', async () => {
    let resolveFirstSpend!: (value: { status: 'acknowledged' }) => void;
    const spend = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ status: 'acknowledged' }>((resolve) => {
            resolveFirstSpend = resolve;
          }),
      )
      .mockResolvedValue({ status: 'acknowledged' });
    const { controller, cradle, submit } = setup(spend);
    const lease = new ControlledRuntime();
    const first = submission('superseded-wallet-result');
    const intermediate = nextAttempt(first, 'superseded-wallet-result-attempt-2');
    const successor = nextAttempt(intermediate, 'superseded-wallet-result-attempt-3');
    try {
      commitRuntime(controller, lease);
      submit(first);
      const firstLaunch = lease.launch('submission:superseded-wallet-result');
      for (let pass = 0; pass < 20 && spend.mock.calls.length === 0; pass += 1) {
        await Promise.resolve();
      }

      submit(intermediate);
      submit(successor);
      resolveFirstSpend({ status: 'acknowledged' });
      await firstLaunch;
      await controller.flushTransactionSubmissions();

      expect(cradle.acknowledge_submission_attempt).not.toHaveBeenCalledWith(first.attempt_token);
      expect(cradle.submission_attempt_unavailable).not.toHaveBeenCalledWith(first.attempt_token);
      expect(cradle.relinquish_submission_attempt).not.toHaveBeenCalledWith(first.attempt_token);
      expect(cradle.relinquish_submission_attempt).toHaveBeenCalledWith(intermediate.attempt_token);
      expect(lease.has('submission:superseded-wallet-result')).toBe(true);

      await lease.launch('submission:superseded-wallet-result');
      await controller.flushPendingWork();
      expect(cradle.acknowledge_submission_attempt).toHaveBeenCalledWith(successor.attempt_token);
    } finally {
      controller.cleanup();
    }
  });

  it('gates an exact successor after an unavailable attempted variant until snapshot ready', async () => {
    let resolveSpend!: (value: { status: 'unavailable'; detail: string }) => void;
    const spend = jest.fn(
      () =>
        new Promise<{ status: 'unavailable'; detail: string }>((resolve) => {
          resolveSpend = resolve;
        }),
    );
    const { controller, submit } = setup(spend);
    const firstLease = new ControlledRuntime();
    const first = submission('exact-successor');
    const successor = nextAttempt(first, 'exact-successor-attempt-2');
    try {
      commitRuntime(controller, firstLease);
      submit(first);
      const launch = firstLease.launch('submission:exact-successor');
      for (let pass = 0; pass < 20 && spend.mock.calls.length === 0; pass += 1) {
        await Promise.resolve();
      }
      submit(successor);
      resolveSpend({ status: 'unavailable', detail: 'wallet syncing' });
      await launch;
      await controller.flushTransactionSubmissions();

      expect(firstLease.has('submission:exact-successor')).toBe(false);

      expect(controller.initializeExecution(false)).toBe(controller.frontend);
      await controller.reportChainSnapshotReady(2n);
      expect(firstLease.has('submission:exact-successor')).toBe(true);
    } finally {
      controller.cleanup();
    }
  });

  it('parks a coherent snapshot while the provider is not ready and launches on readiness', async () => {
    let readinessChanged: ((ready: boolean) => void) | undefined;
    let providerReady = false;
    const spend = jest.fn().mockResolvedValue({ status: 'acknowledged' });
    const { blockchain, controller, cradle, submit } = setup(spend, {
      isReadyForPlay: () => providerReady,
      onPlayReadinessChange: (listener) => {
        readinessChanged = listener;
        return () => {};
      },
    });
    const lease = new ControlledRuntime();
    try {
      controller.setWallet(blockchain);
      commitRuntime(controller, lease);
      submit(submission('provider-gated'));

      await controller.reportChainSnapshotReady(3n);
      expect(cradle.chain_snapshot_ready).toHaveBeenCalledTimes(1);
      expect(lease.has('submission:provider-gated')).toBe(false);
      expect(spend).not.toHaveBeenCalled();
      expect(cradle.submission_attempt_unavailable).not.toHaveBeenCalled();

      providerReady = true;
      readinessChanged?.(true);
      expect(lease.has('submission:provider-gated')).toBe(true);
      await lease.launch('submission:provider-gated');
      await controller.flushPendingWork();

      expect(cradle.chain_snapshot_ready).toHaveBeenCalledTimes(1);
      expect(spend).toHaveBeenCalledTimes(1);
    } finally {
      controller.cleanup();
    }
  });

  it('launches a Rust-issued newer fee-bearing successor without fresh sync', async () => {
    let resolveSpend!: (value: { status: 'unavailable'; detail: string }) => void;
    const spend = jest.fn(
      () =>
        new Promise<{ status: 'unavailable'; detail: string }>((resolve) => {
          resolveSpend = resolve;
        }),
    );
    const { controller, cradle, submit } = setup(spend);
    const lease = new ControlledRuntime();
    const first = submission('fee-successor');
    const successor = {
      ...nextAttempt(first, 'fee-successor-attempt-2', 'newer-fee-bearing'),
      fee_request: { target: '22'.repeat(32), amount: '10' },
    };
    try {
      commitRuntime(controller, lease);
      submit(first);
      const launch = lease.launch('submission:fee-successor');
      for (let pass = 0; pass < 20 && spend.mock.calls.length === 0; pass += 1) {
        await Promise.resolve();
      }
      submit(successor);
      resolveSpend({ status: 'unavailable', detail: 'wallet syncing' });
      await launch;
      await controller.flushTransactionSubmissions();

      expect(lease.has('submission:fee-successor')).toBe(true);
      expect(cradle.chain_snapshot_ready).not.toHaveBeenCalled();
    } finally {
      controller.cleanup();
    }
  });

  it('does not gate an unrelated submission behind an exact successor fresh-sync wait', async () => {
    let resolveFirst!: (value: { status: 'unavailable'; detail: string }) => void;
    const spend = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ status: 'unavailable'; detail: string }>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValue({ status: 'acknowledged' });
    const { controller, submit } = setup(spend);
    const lease = new ControlledRuntime();
    const first = submission('snapshot-gated');
    const successor = nextAttempt(first, 'snapshot-gated-attempt-2');
    const unrelated = submission('unrelated-urgent');
    try {
      commitRuntime(controller, lease);
      submit(first);
      const launch = lease.launch('submission:snapshot-gated');
      for (let pass = 0; pass < 20 && spend.mock.calls.length === 0; pass += 1) {
        await Promise.resolve();
      }
      submit(successor);
      resolveFirst({ status: 'unavailable', detail: 'wallet syncing' });
      await launch;
      await controller.flushTransactionSubmissions();

      submit(unrelated);
      expect(lease.has('submission:snapshot-gated')).toBe(false);
      expect(lease.has('submission:unrelated-urgent')).toBe(true);
      await lease.launch('submission:unrelated-urgent');
      await controller.flushTransactionSubmissions();
      expect(spend).toHaveBeenCalledTimes(2);
    } finally {
      controller.cleanup();
    }
  });

  it('fails a duplicate stable id with invalid Rust lineage before wallet side effects', () => {
    const spend = jest.fn().mockResolvedValue({ status: 'acknowledged' });
    const { controller, cradle, submit } = setup(spend);
    const lease = new ControlledRuntime();
    try {
      commitRuntime(controller, lease);
      submit(submission('intent-mismatch'));

      expect(() =>
        submit({
          ...submission('intent-mismatch'),
          attempt_token: 'intent-mismatch-attempt-2',
          predecessor_attempt_token: 'unrelated-attempt',
          relationship: 'exact',
        }),
      ).toThrow('does not name active predecessor');
      expect(spend).not.toHaveBeenCalled();
      expect(cradle.finalize_submission_attempt).not.toHaveBeenCalled();
    } finally {
      controller.cleanup();
    }
  });

  it('records an unexpected release failure once and retires the delivery', async () => {
    expectConsoleError('release exploded');
    const spend = jest.fn().mockResolvedValue({ status: 'acknowledged' });
    const { controller, submit } = setup(spend);
    const lease = new ControlledRuntime();
    const errors: string[] = [];
    const subscription = observeWasmEvents(controller).subscribe((event) => {
      if (event.type === 'error') errors.push(event.error);
    });
    try {
      commitRuntime(controller, lease);
      submit(submission('release-failure'));
      lease.reject('submission:release-failure', new Error('release exploded'));
      for (let i = 0; i < 10 && errors.length === 0; i += 1) {
        await Promise.resolve();
      }

      expect(spend).not.toHaveBeenCalled();
      expect(errors).toEqual([
        expect.stringMatching(/release-failure.*retained for retry.*release exploded/i),
      ]);
    } finally {
      subscription.unsubscribe();
      controller.cleanup();
    }
  });

  it('preserves a successor that arrives during release-failure relinquishment', async () => {
    expectConsoleError('release exploded');
    const spend = jest.fn().mockResolvedValue({ status: 'acknowledged' });
    const { controller, cradle, submit } = setup(spend);
    const lease = new ControlledRuntime(undefined, 'submission-relinquishment:');
    const first = submission('release-failure-successor');
    const successor = nextAttempt(first, 'release-failure-successor-attempt-2');
    const firstRelinquishment =
      'submission-relinquishment:release-failure-successor:release-failure-successor-attempt-1';
    const successorRelinquishment =
      'submission-relinquishment:release-failure-successor:release-failure-successor-attempt-2';
    try {
      commitRuntime(controller, lease);
      submit(first);
      lease.reject('submission:release-failure-successor', new Error('release exploded'));
      for (let pass = 0; pass < 20 && !lease.has(firstRelinquishment); pass += 1) {
        await Promise.resolve();
      }

      submit(successor);
      await lease.launch(firstRelinquishment);
      for (
        let pass = 0;
        pass < 20 && !lease.has('submission:release-failure-successor');
        pass += 1
      ) {
        await Promise.resolve();
      }
      expect(lease.has('submission:release-failure-successor')).toBe(true);

      for (let pass = 0; pass < 20; pass += 1) {
        if (lease.has(firstRelinquishment)) await lease.launch(firstRelinquishment);
        await Promise.resolve();
      }
      await lease.launch('submission:release-failure-successor');
      for (let pass = 0; pass < 20 && !lease.has(successorRelinquishment); pass += 1) {
        await Promise.resolve();
      }
      await lease.launch(successorRelinquishment);
      await controller.flushPendingWork();

      expect(spend).toHaveBeenCalledTimes(1);
      expect(cradle.acknowledge_submission_attempt).toHaveBeenCalledWith(successor.attempt_token);
    } finally {
      controller.cleanup();
    }
  });

  it('keeps network rejection authoritative when durable fee cleanup fails', async () => {
    const spend = jest.fn().mockResolvedValue({ status: 'rejected', detail: 'invalid spend' });
    const beginWalletOffer = jest.fn().mockResolvedValue({
      kind: 'created-reserved',
      material: { kind: 'offer', offer: 'offer-fee' },
      tradeId: 'trade-cleanup-fails',
    });
    const beginWalletOfferCancellation = jest
      .fn()
      .mockResolvedValue({ status: 'rejected', detail: 'wallet cleanup failed' });
    const { controller, cradle, submit } = setup(
      spend,
      bestEffortWalletRpc(beginWalletOffer, beginWalletOfferCancellation),
    );
    const lease = new ControlledRuntime();
    try {
      commitRuntime(controller, lease);
      (cradle.drain_submissions as jest.Mock).mockReturnValueOnce(
        submissionDrain(
          [],
          ['network-rejected-cleanup-fails'],
          [],
          [{ id: 'network-rejected-cleanup-fails', fee_spent: false }],
        ),
      );
      submit({
        ...submission('network-rejected-cleanup-fails'),
        fee_request: { target: '22'.repeat(32), amount: '10' },
      });
      await lease.launch('submission:network-rejected-cleanup-fails');
      await controller.flushTransactionSubmissions();
      controller.processResult(wasmResult());
      await controller.flushPendingWork();
      await waitFor(() => beginWalletOfferCancellation.mock.calls.length === 1);

      expect(cradle.reject_submission_attempt).toHaveBeenCalledWith(
        'network-rejected-cleanup-fails-attempt-1',
      );
      expect(cradle.acknowledge_submission_attempt).not.toHaveBeenCalled();
      expect(beginWalletOfferCancellation).toHaveBeenCalledTimes(1);
      await waitFor(() => storageRepository.feeAttachments().length === 0);
      expect(storageRepository.feeAttachments()).toEqual([]);
    } finally {
      controller.cleanup();
    }
  });

  it('checkpoints fee cleanup before calling the provider', async () => {
    expectConsoleError('fee source rejected by Rust');
    const spend = jest.fn();
    const beginWalletOffer = jest.fn().mockResolvedValue({
      kind: 'created-reserved',
      material: { kind: 'offer', offer: 'offer-fee' },
      tradeId: 'trade-finalize-rejected',
    });
    const beginWalletOfferCancellation = jest.fn().mockResolvedValue({ status: 'cancelled' });
    const { controller, cradle, submit } = setup(
      spend,
      bestEffortWalletRpc(beginWalletOffer, beginWalletOfferCancellation),
    );
    (cradle.finalize_submission_attempt as jest.Mock).mockImplementation(() => {
      throw new Error('fee source rejected by Rust');
    });
    const lease = new ControlledRuntime();
    try {
      commitRuntime(controller, lease);
      submit({
        ...submission('finalize-rejected'),
        fee_request: { target: '22'.repeat(32), amount: '10' },
      });
      await lease.launch('submission:finalize-rejected');
      await waitFor(() => beginWalletOfferCancellation.mock.calls.length === 1);
      await controller.flushPendingWork();

      expect(spend).not.toHaveBeenCalled();
      expect(beginWalletOfferCancellation).toHaveBeenCalledWith('trade-finalize-rejected');
      expect(storageRepository.feeAttachments()).toEqual([]);
    } finally {
      controller.cleanup();
    }
  });
});
