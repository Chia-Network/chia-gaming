import type { WalletFeeSource } from '../../../../wasm/contract';
import { log } from '../../services/log';
import type {
  ChiaGame,
  FinalizedSubmission,
  InternalBlockchainInterface,
  TransactionSubmission,
  WalletSubmitOutcome,
} from '../../types/ChiaGaming';
import { spend_bundle_to_clvm } from '../../util';
import { isPastDeadlineRejection, rateLimitedSubmissionDelayMs } from '../../util/walletSubmit';
import { FeeAttachmentRuntime } from './feeAttachmentRuntime';
import type { ProviderOwner } from './providerKeys';
import { SessionRuntimeRetiredError } from './sessionMachineTypes';

const MAX_BROADCAST_RETRY_DELAY_MS = 10_000;

type SubmissionOutcome = WalletSubmitOutcome['status'] | 'local-failure' | 'skipped';

interface SubmissionCompletion {
  readonly outcome: SubmissionOutcome;
  readonly requiresFreshSync: boolean;
}

type PumpEntryState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'scheduled';
      readonly release: Promise<void>;
    }
  | { readonly kind: 'launched'; readonly attemptToken: string }
  | { readonly kind: 'settling'; readonly completion: Promise<void> };

interface PumpEntry {
  submission: TransactionSubmission;
  awaitingFreshSync: boolean;
  retired: boolean;
  state: PumpEntryState;
}

export type FeeOutcome =
  | { submissionId: string; applied: true }
  | { submissionId: string; applied: false; message: string; broadcast: boolean };

export interface SubmissionPumpPorts {
  getCradle(): ChiaGame | undefined;
  getBlockchain(): { rpc: Pick<InternalBlockchainInterface, 'isReadyForPlay' | 'spend'> } | null;
  getRewardPuzzleHash(): string | null;
  getWalletOwner(): ProviderOwner | null;
  getInstallationPlayerId(): string;
  isRetired(): boolean;
  isPublishingDisabled(): boolean;
  enqueueResult<T>(work: () => T): Promise<T>;
  releaseAfterPersistence(key: string, launcher: () => Promise<void>): Promise<void>;
  requestCommit(): void;
  reportWarning(message: string): void;
  /**
   * The outcome of attaching a configured fee. `broadcast` says whether the
   * fee-less transaction went out with this failure (a first delivery) or
   * nothing was sent (a fee upgrade of an already-delivered transaction).
   */
  reportFeeOutcome(outcome: FeeOutcome): void;
  reportLocalFailure(submission: TransactionSubmission, error: unknown): void;
  reportError(error: unknown): void;
  requestFreshSync(): void;
  onFeeWalletWait?(coinId: string | null): void;
}

/** The fee-not-applied warning, when this attempt's configured fee was dropped. */
function feeMissMessage(
  submission: TransactionSubmission,
  finalized: FinalizedSubmission,
): string | null {
  if (!submission.fee_request || finalized.fee_source_disposition === 'attached') return null;
  return finalized.warning ?? null;
}

export class SubmissionPump {
  private readonly entries = new Map<string, PumpEntry>();
  private tail: Promise<void> = Promise.resolve();
  private providerIsReady = false;
  private retired = false;
  private readonly feeAttachments: FeeAttachmentRuntime;

  constructor(private readonly ports: SubmissionPumpPorts) {
    this.feeAttachments = new FeeAttachmentRuntime({
      isRetired: () => this.retired || this.ports.isRetired(),
      getOwner: () => this.ports.getWalletOwner(),
      requestCommit: () => this.ports.requestCommit(),
      reportWarning: (message) => this.ports.reportWarning(message),
    });
  }

  submit(submission: TransactionSubmission): void {
    if (this.retired) return;
    const existing = this.entries.get(submission.id);
    if (existing) {
      if (existing.submission.attempt_token === submission.attempt_token) return;
      if (submission.predecessor_attempt_token !== existing.submission.attempt_token) {
        throw new Error(
          `Submission ${submission.id} successor ${submission.attempt_token} does not name active predecessor ${existing.submission.attempt_token}`,
        );
      }
    }
    // Retirement belongs to the old delivery attempt. A Rust-issued revival
    // needs its own entry so late completion cannot retire or gate new work.
    if (!existing || existing.retired) {
      this.entries.set(submission.id, {
        submission,
        awaitingFreshSync: false,
        retired: false,
        state: { kind: 'idle' },
      });
      this.schedule(submission.id);
      return;
    }

    const displaced = existing.submission;
    existing.submission = submission;
    this.feeAttachments.notifySubmissionChange();
    if (existing.state.kind === 'launched') {
      if (existing.state.attemptToken !== displaced.attempt_token) {
        this.queueRelinquishment(displaced);
      }
      return;
    }
    if (existing.state.kind === 'settling') {
      this.queueRelinquishment(displaced);
      return;
    }
    const completion = this.tail.then(async () => {
      await this.relinquish(displaced);
      if (this.entries.get(submission.id) !== existing || existing.retired || this.retired) return;
      existing.state = { kind: 'idle' };
      this.schedule(submission.id);
    });
    existing.state = { kind: 'settling', completion };
    this.tail = completion.catch((error) => this.reportSettlementError(error));
  }

  chainReady(): void {
    for (const entry of this.entries.values()) entry.awaitingFreshSync = false;
    this.scheduleAll();
  }

  providerReady(ready: boolean): void {
    this.providerIsReady = ready;
    if (ready) this.scheduleAll();
  }

  retire(id: string): void {
    const entry = this.entries.get(id);
    if (entry) {
      entry.retired = true;
      if (entry.state.kind !== 'launched') this.entries.delete(id);
    }
    this.feeAttachments.stopSubmission(id);
  }

  retireFee(id: string, feeSpent: boolean): void {
    if (feeSpent) this.feeAttachments.forgetSpentSubmission(id);
    else this.feeAttachments.retireSubmission(id);
  }

  retireAll(): void {
    if (this.retired) return;
    this.retired = true;
    for (const entry of this.entries.values()) entry.retired = true;
    this.entries.clear();
    this.tail = Promise.resolve();
    this.feeAttachments.detach();
  }

  isQuiescent(): boolean {
    return this.entries.size === 0;
  }

  async flush(): Promise<void> {
    const pending = [...this.entries.values()]
      .map((entry) => {
        if (entry.state.kind === 'scheduled') return entry.state.release;
        if (entry.state.kind === 'settling') return entry.state.completion;
        return null;
      })
      .filter((promise): promise is Promise<void> => promise !== null);
    await Promise.allSettled(pending);
    await this.tail;
  }

  private scheduleAll(): void {
    for (const id of this.entries.keys()) this.schedule(id);
  }

  private canLaunch(entry: PumpEntry): boolean {
    return (
      this.providerIsReady &&
      Boolean(this.ports.getBlockchain()) &&
      !entry.awaitingFreshSync &&
      !entry.retired
    );
  }

  private schedule(id: string): void {
    const entry = this.entries.get(id);
    if (
      !entry ||
      !this.canLaunch(entry) ||
      entry.state.kind === 'launched' ||
      entry.state.kind === 'settling' ||
      entry.state.kind === 'scheduled'
    ) {
      return;
    }

    const release = this.ports.releaseAfterPersistence(`submission:${id}`, () => {
      const current = this.entries.get(id);
      if (current !== entry || current.state.kind !== 'scheduled') {
        return Promise.resolve();
      }
      const launched = entry.submission;
      entry.state = { kind: 'launched', attemptToken: launched.attempt_token };
      const run = this.tail.then(() => this.execute(launched));
      const completed = run.then(
        (completion) => this.complete(entry, launched, completion),
        (error) => this.complete(entry, launched, undefined, error),
      );
      this.tail = completed.catch(() => {});
      return Promise.resolve();
    });
    entry.state = { kind: 'scheduled', release };
    void release.catch((error) => this.handleReleaseFailure(entry, error));
  }

  private handleReleaseFailure(entry: PumpEntry, error: unknown): void {
    const current = this.entries.get(entry.submission.id);
    if (current !== entry || entry.state.kind !== 'scheduled') return;
    if (error instanceof SessionRuntimeRetiredError && this.ports.isRetired()) return;
    const failed = entry.submission;
    const completion = this.ports
      .enqueueResult(() => this.ports.reportLocalFailure(failed, error))
      .finally(async () => {
        if (this.entries.get(failed.id) !== entry) return;
        if (!entry.retired) await this.relinquish(failed);
        this.finishAttempt(entry, failed, false);
      });
    entry.state = { kind: 'settling', completion };
    this.tail = completion.catch((recordingError) => this.reportSettlementError(recordingError));
  }

  private async complete(
    entry: PumpEntry,
    launched: TransactionSubmission,
    completion?: SubmissionCompletion,
    error?: unknown,
  ): Promise<void> {
    if (this.entries.get(launched.id) !== entry) return;
    if (
      error !== undefined &&
      !entry.retired &&
      entry.submission.attempt_token === launched.attempt_token &&
      !(this.ports.isRetired() && error instanceof SessionRuntimeRetiredError)
    ) {
      try {
        await this.ports.enqueueResult(() => this.ports.reportLocalFailure(launched, error));
      } catch (recordingError) {
        if (!this.ports.isRetired()) this.ports.reportError(recordingError);
      }
    }
    if (completion?.requiresFreshSync && !entry.retired) this.ports.requestFreshSync();

    if (entry.submission.attempt_token !== launched.attempt_token) {
      this.finishAttempt(entry, launched, completion?.requiresFreshSync === true);
      return;
    }
    if (!entry.retired) await this.relinquish(launched);
    this.finishAttempt(entry, launched, completion?.requiresFreshSync === true);
  }

  private finishAttempt(
    entry: PumpEntry,
    completed: TransactionSubmission,
    requiresFreshSync: boolean,
  ): void {
    if (this.entries.get(completed.id) !== entry) return;
    if (
      entry.submission.attempt_token !== completed.attempt_token &&
      !entry.retired &&
      !this.retired
    ) {
      entry.awaitingFreshSync =
        requiresFreshSync && entry.submission.relationship !== 'newer-fee-bearing';
      entry.state = { kind: 'idle' };
      this.schedule(completed.id);
      return;
    }
    this.entries.delete(completed.id);
  }

  private async execute(submission: TransactionSubmission): Promise<SubmissionCompletion> {
    if (this.isInactive(submission)) return this.completion('skipped', false);
    const blockchain = this.ports.getBlockchain();
    if (!blockchain || blockchain.rpc.isReadyForPlay?.() === false) {
      return this.completion('unavailable', true);
    }

    let feeOwner: ProviderOwner | undefined;
    let feeOfferCreated = false;
    let walletFeeSource: WalletFeeSource | undefined;
    let finalizedDisposition: FinalizedSubmission['fee_source_disposition'] | undefined;
    let outcome: WalletSubmitOutcome | undefined;
    let abandoned = false;
    try {
      if (!this.ports.getRewardPuzzleHash()) {
        throw new Error('Submission execution requires a reward puzzle hash');
      }
      if (submission.fee_request) {
        const owner = this.ports.getWalletOwner();
        if (!owner) {
          walletFeeSource = {
            kind: 'failure',
            reason: 'wallet fee provider is unavailable',
          };
        } else {
          feeOwner = owner;
          const request = {
            kind: 'fee',
            uniqueId: this.ports.getInstallationPlayerId(),
            fee: BigInt(submission.fee_request.amount),
            concurrentSpendCoinId: submission.fee_request.target,
          } as const;
          if (!/^[0-9a-f]{64}$/.test(request.concurrentSpendCoinId)) {
            throw new Error('Fee target coin id must be lowercase 64-hex');
          }
          this.ports.onFeeWalletWait?.(request.concurrentSpendCoinId);
          const feeSource = await this.feeAttachments
            .reserve(owner, submission.id, request, () => this.isInactive(submission))
            .finally(() => this.ports.onFeeWalletWait?.(null));
          if (feeSource.kind === 'created-reserved') {
            if (feeSource.warning) this.ports.reportWarning(feeSource.warning);
            feeOfferCreated = true;
            if (this.isInactive(submission)) {
              this.feeAttachments.cancel(feeOwner, submission.id, 'fee-submission-retired');
              if (!this.ports.isRetired()) {
                await this.ports.enqueueResult(() => {
                  this.ports.requestCommit();
                });
              }
              return this.completion('skipped', false);
            }
            walletFeeSource = feeSource.material;
          } else if (feeSource.kind === 'failure' || feeSource.kind === 'unavailable') {
            walletFeeSource = { kind: 'failure', reason: feeSource.reason };
          } else {
            throw new Error('Reserving fee provider returned ephemeral wallet material');
          }
        }
      }

      const execution = await this.ports.enqueueResult(() => {
        if (this.isInactive(submission)) {
          if (feeOfferCreated && feeOwner) {
            this.feeAttachments.cancel(feeOwner, submission.id, 'fee-submission-retired');
          }
          this.ports.requestCommit();
          return { finalized: null, broadcast: Promise.resolve() };
        }
        const cradle = this.ports.getCradle();
        if (!cradle) throw new Error('WASM cradle became unavailable before finalization');
        const result = cradle.finalize_submission_attempt(
          submission.attempt_token,
          walletFeeSource,
        );
        if ('status' in result && result.status === 'stale') {
          if (feeOfferCreated && feeOwner) {
            this.feeAttachments.cancel(feeOwner, submission.id, 'fee-submission-superseded');
          }
          this.ports.requestCommit();
          return { finalized: null, broadcast: Promise.resolve() };
        }
        const finalized = result as FinalizedSubmission;
        finalizedDisposition = finalized.fee_source_disposition;
        if (submission.fee_request && finalized.fee_source_disposition === 'attached') {
          this.ports.reportFeeOutcome({ submissionId: submission.id, applied: true });
        }
        if (feeOfferCreated && feeOwner) {
          if (finalized.fee_source_disposition === 'attached') {
            this.feeAttachments.retain(feeOwner, submission.id);
            this.ports.requestFreshSync();
          } else {
            this.feeAttachments.cancel(
              feeOwner,
              submission.id,
              'fee-source-unused-at-finalization',
            );
          }
        }
        this.ports.requestCommit();
        if (!finalized.should_broadcast) {
          return { finalized, broadcast: Promise.resolve() };
        }
        const broadcast = this.ports.releaseAfterPersistence(
          `broadcast:${submission.id}:${finalized.variant_fingerprint}`,
          async () => {
            if (this.isInactive(submission)) return;
            const activeBlockchain = this.ports.getBlockchain();
            const rewardPuzzleHash = this.ports.getRewardPuzzleHash();
            if (!activeBlockchain || !rewardPuzzleHash) {
              throw new Error('Blockchain became unavailable before finalized broadcast');
            }
            const blob = spend_bundle_to_clvm(finalized.protocol_bundle);
            const appliedFee = BigInt(finalized.applied_fee);
            const inputs = finalized.protocol_bundle.spends.map(({ coin }) => coin).join(',');
            log(
              `[wasm] submitTransaction id=${submission.id} inputs=[${inputs}] blobLen=${blob.length}`,
            );
            const feeMiss = feeMissMessage(submission, finalized);
            if (finalized.warning && feeMiss === null) {
              this.ports.reportWarning(finalized.warning);
            }
            const send = () =>
              activeBlockchain.rpc.spend(
                blob,
                finalized.bundle,
                rewardPuzzleHash,
                'submitTransaction',
                appliedFee || undefined,
              );
            outcome = await send();
            const retryDelay =
              outcome.status === 'rejected' ? rateLimitedSubmissionDelayMs(outcome.detail) : null;
            if (retryDelay !== null && retryDelay <= MAX_BROADCAST_RETRY_DELAY_MS) {
              await new Promise<void>((resolve) => setTimeout(resolve, retryDelay));
              if (this.isInactive(submission)) return;
              if (
                this.ports.getBlockchain() === activeBlockchain &&
                activeBlockchain.rpc.isReadyForPlay?.() !== false
              ) {
                outcome = await send();
              } else {
                outcome = {
                  status: 'unavailable',
                  detail: 'Wallet became unavailable before the broadcast retry',
                };
              }
            }
            await this.ports.enqueueResult(() => {
              if (this.isInactive(submission)) return;
              const activeCradle = this.ports.getCradle();
              if (!activeCradle) {
                throw new Error('WASM cradle became unavailable before recording wallet outcome');
              }
              const reported = outcome!;
              if (reported.status === 'acknowledged' || reported.status === 'provisional') {
                // PENDING acknowledges delivery. Coin observations still decide whether it landed.
                activeCradle.acknowledge_submission_attempt(submission.attempt_token);
              } else if (reported.status === 'unavailable') {
                activeCradle.submission_attempt_unavailable(submission.attempt_token);
              } else if (isPastDeadlineRejection(reported.detail)) {
                activeCradle.abandon_submission_attempt(submission.attempt_token);
                this.ports.reportWarning(
                  `Wallet rejected transaction ${submission.id}: ${reported.detail}`,
                );
                abandoned = true;
              } else {
                activeCradle.reject_submission_attempt(submission.attempt_token);
              }
              this.ports.requestCommit();
              // Only an accepted broadcast sent the transaction without its
              // fee. Unavailable or rejected results leave the fee unresolved,
              // so the next delivery asks the wallet again. Rust has closed
              // the attempt by now, so a Try Again fee upgrade is not ignored.
              const delivered =
                reported.status === 'acknowledged' || reported.status === 'provisional';
              if (feeMiss !== null && delivered) {
                this.ports.reportFeeOutcome({
                  submissionId: submission.id,
                  applied: false,
                  message: feeMiss,
                  broadcast: true,
                });
              }
            });
          },
        );
        return { finalized, broadcast };
      });

      if (!execution.finalized) return this.completion('skipped', false);
      if (!execution.finalized.should_broadcast) {
        const finalized = execution.finalized;
        await this.ports.enqueueResult(() => {
          if (!this.isInactive(submission)) {
            this.ports.getCradle()?.acknowledge_submission_attempt(submission.attempt_token);
            this.ports.requestCommit();
            const feeMiss = feeMissMessage(submission, finalized);
            if (feeMiss !== null) {
              this.ports.reportFeeOutcome({
                submissionId: submission.id,
                applied: false,
                message: feeMiss,
                broadcast: false,
              });
            }
          }
        });
        return this.completion('acknowledged', false);
      }
      await execution.broadcast;
      if (!outcome) return this.completion('skipped', false);
      if (!abandoned && !this.isInactive(submission) && outcome.status === 'rejected') {
        this.ports.reportWarning(`Wallet rejected transaction ${submission.id}: ${outcome.detail}`);
      }
      return this.completion(outcome.status, outcome.status === 'unavailable');
    } catch (error) {
      if (this.isInactive(submission)) return this.completion('skipped', false);
      if (feeOfferCreated && feeOwner && finalizedDisposition !== 'attached') {
        await this.ports.enqueueResult(() => {
          this.feeAttachments.cancel(feeOwner!, submission.id, 'fee-finalization-rejected');
          this.ports.requestCommit();
        });
      }
      await this.ports.enqueueResult(() => this.ports.reportLocalFailure(submission, error));
      return this.completion('local-failure', true);
    }
  }

  private isInactive(submission: TransactionSubmission): boolean {
    const entry = this.entries.get(submission.id);
    return (
      !entry ||
      entry.retired ||
      entry.submission.attempt_token !== submission.attempt_token ||
      this.retired ||
      this.ports.isRetired() ||
      this.ports.isPublishingDisabled()
    );
  }

  private async relinquish(submission: TransactionSubmission): Promise<void> {
    await this.ports.enqueueResult(() => {
      const cradle = this.ports.getCradle();
      if (!cradle) {
        if (this.ports.isRetired()) return;
        throw new Error('WASM cradle became unavailable before attempt relinquishment');
      }
      cradle.relinquish_submission_attempt(submission.attempt_token);
      this.ports.requestCommit();
    });
    await this.ports.releaseAfterPersistence(
      `submission-relinquishment:${submission.id}:${submission.attempt_token}`,
      async () => {},
    );
  }

  private queueRelinquishment(submission: TransactionSubmission): void {
    const completion = this.tail.then(() => this.relinquish(submission));
    this.tail = completion.catch((error) => this.reportSettlementError(error));
  }

  private reportSettlementError(error: unknown): void {
    if (!this.ports.isRetired() && !(error instanceof SessionRuntimeRetiredError)) {
      this.ports.reportError(error);
    }
  }

  private completion(outcome: SubmissionOutcome, requiresFreshSync: boolean): SubmissionCompletion {
    return { outcome, requiresFreshSync };
  }
}
