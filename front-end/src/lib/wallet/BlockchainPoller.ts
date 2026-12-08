import { diagStack, log } from '../../services/log';
import {
  CoinStateRecord,
  InternalBlockchainInterface,
  type WalletOfferProvider,
} from '../../types/ChiaGaming';
import { CoinRecord } from '../../types/rpc/CoinRecord';
import { coinRecordToName } from '../../util/coinWatch';
import {
  AsyncJobQueue,
  AsyncJobQueueOptions,
  AsyncPollingScheduler,
  AsyncPollingTarget,
  AsyncQueueJob,
  AsyncRequestStartGate,
} from '../AsyncScheduler';
import {
  channelFundingRuntime as defaultChannelFundingRuntime,
  type ChannelFundingRuntime,
} from '../session/channelFundingRuntime';
import { providerScopeKey, type ProviderOwner } from '../session/providerKeys';

export const CHAIN_POLL_INTERVAL_MS = 10000;
export const BALANCE_POLL_INTERVAL_MS = 60000;
// While the user is topping up to cover a buy-in.
export const TOP_UP_BALANCE_POLL_INTERVAL_MS = 5000;

class BlockchainRpcUnavailableError extends Error {
  constructor(label: string) {
    super(`RPC request discarded during disconnect: ${label}`);
    this.name = 'BlockchainRpcUnavailableError';
  }
}

/**
 * A cradle that the poller drives with raw chain state.  The transaction
 * manager inside the WASM cradle owns the durable watched-coin set and computes
 * the created/deleted diff. The poller snapshots that semantic interest set
 * when the cradle attaches, then owns the repeated raw chain queries and runtime
 * watch deltas.
 */
export type CoinPollInterest = { coin_name: string; coin_string: string };

export interface PollingGameSession {
  snapshotWatchedCoins(): CoinPollInterest[];
  /** Advance protocol clocks without asserting a complete coin snapshot. */
  reportNewBlock(peak: bigint): Promise<void> | void;
  reportCoinStates(peak: bigint, records: CoinStateRecord[]): Promise<void> | void;
  /** Raw height plus every required watched coin now form one coherent snapshot. */
  reportChainSnapshotReady?(peak: bigint): Promise<void> | void;
}

type BalanceCallbacks = {
  onBalance: (balance: bigint) => void;
  onError?: (err: unknown) => void;
};

export class BlockchainPoller {
  readonly rpc: InternalBlockchainInterface;
  readonly channelFundingRuntime: ChannelFundingRuntime;
  private fundingInterestUnsubscribe: (() => void) | null = null;
  private readonly adapter: InternalBlockchainInterface;
  private sourceWalletProvider: WalletOfferProvider | null = null;
  private sourceWalletProviderKey: string | null = null;
  private queuedWalletProvider: WalletOfferProvider | null = null;
  private attachedWalletProvider: WalletOfferProvider | null = null;
  private sessions = new Set<PollingGameSession>();
  private sessionCoins = new Map<PollingGameSession, CoinPollInterest[]>();
  private sessionInterestGeneration = new Map<PollingGameSession, number>();
  private snapshotPending = new Set<PollingGameSession>();
  private registeredNames = new Set<string>();
  private running = false;
  private sessionPollingRequested = false;
  private pollIntervalMs: number;
  private maxBackoffMs: number;
  private firstTick = false;
  private startedAt = 0;
  private consecutiveFailures = 0;
  private peak = 0n;
  private heightKnown = false;
  private previousPeakForCoinReport = 0n;
  private registrationScopeKey: string | undefined;
  private balanceCallbacks: BalanceCallbacks | null = null;
  private balanceInterestGeneration = 0;
  private balancePollIntervalMs = BALANCE_POLL_INTERVAL_MS;
  private readLane: AsyncJobQueue;
  private mutationLane: AsyncJobQueue;
  private heightPollingScheduler: AsyncPollingScheduler;
  private coinPollingScheduler: AsyncPollingScheduler;
  private balancePollingScheduler: AsyncPollingScheduler;
  private connectionUnsubscribe: (() => void) | null = null;
  private connectionActive = true;
  private connectionEpoch = 0;
  private disconnectCallbacks = new Set<() => void>();
  private requestStartGate: AsyncRequestStartGate;

  constructor(
    blockchain: InternalBlockchainInterface,
    pollIntervalMs: number,
    maxBackoffMs?: number,
    channelFundingRuntime: ChannelFundingRuntime = defaultChannelFundingRuntime,
  ) {
    this.adapter = blockchain;
    this.pollIntervalMs = pollIntervalMs;
    this.maxBackoffMs = maxBackoffMs ?? 60000;
    this.channelFundingRuntime = channelFundingRuntime;
    this.requestStartGate = new AsyncRequestStartGate(blockchain.requestGapMs ?? 0);
    const queueOptions: AsyncJobQueueOptions = {
      onError: (job, e) => {
        log(`[blockchain-poller] queued job failed label=${job.label}: ${String(e)}`);
      },
    };
    this.readLane = new AsyncJobQueue(queueOptions);
    this.mutationLane = new AsyncJobQueue(queueOptions);
    this.rpc = this.makeQueuedRpc(blockchain);
    const heightPollingTarget: AsyncPollingTarget = {
      runOnce: () => this.runHeightPoll(),
      getNextIntervalMs: () => this.currentBackoffMs(),
    };
    const coinPollingTarget: AsyncPollingTarget = {
      runOnce: () => this.runCoinPoll(),
      getNextIntervalMs: () => this.currentBackoffMs(),
    };
    const balancePollingTarget: AsyncPollingTarget = {
      runOnce: () => this.runBalancePoll(),
      onError: (e) => this.balanceCallbacks?.onError?.(e),
    };
    this.heightPollingScheduler = new AsyncPollingScheduler(
      {
        label: 'blockchain-height',
        queue: this.readLane,
        intervalMs: this.pollIntervalMs,
      },
      heightPollingTarget,
    );
    this.coinPollingScheduler = new AsyncPollingScheduler(
      {
        label: 'blockchain-coins',
        queue: this.readLane,
        intervalMs: this.pollIntervalMs,
      },
      coinPollingTarget,
    );
    this.balancePollingScheduler = new AsyncPollingScheduler(
      {
        label: 'blockchain-balance',
        queue: this.readLane,
        intervalMs: BALANCE_POLL_INTERVAL_MS,
      },
      balancePollingTarget,
    );
  }

  private makeQueuedRpc(adapter: InternalBlockchainInterface): InternalBlockchainInterface {
    return {
      requestGapMs: adapter.requestGapMs,
      fundingMode: adapter.fundingMode,
      getWalletOfferProvider: (owner) => this.getQueuedWalletProvider(adapter, owner),
      getRegistrationScopeKey: () => adapter.getRegistrationScopeKey?.(),
      spend: async (blob, spendBundle, changePuzzleHash, source, fee) => {
        try {
          return await this.enqueueMutation('spend', () => {
            log(
              `[blockchain-poller] broadcast source=${source ?? 'unknown'} observed_height=${this.heightKnown ? this.peak : 'unknown'}`,
            );
            return adapter.spend(blob, spendBundle, changePuzzleHash, source, fee);
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          if (error instanceof BlockchainRpcUnavailableError) {
            return { status: 'unavailable', detail };
          }
          throw error;
        }
      },
      getAddress: () => this.enqueueRead('getAddress', () => adapter.getAddress()),
      getBalance: () => this.enqueueRead('getBalance', () => adapter.getBalance()),
      getPuzzleAndSolution: (coin) =>
        this.enqueueRead('getPuzzleAndSolution', () => adapter.getPuzzleAndSolution(coin)),
      selectCoins: (uniqueId, amount) =>
        this.enqueueMutation('selectCoins', () => adapter.selectCoins(uniqueId, amount)),
      getHeightInfo: () => this.enqueueRead('getHeightInfo', () => adapter.getHeightInfo()),
      getCoinRecordsByNames: (names) =>
        this.enqueueRead('getCoinRecordsByNames', () => adapter.getCoinRecordsByNames(names)),
      registerCoins: (names) =>
        this.enqueueRead('registerCoins', () => adapter.registerCoins(names)),
      startMonitoring: () =>
        this.enqueueMutation('startMonitoring', () => adapter.startMonitoring()),
      beginConnect: (uniqueId) => adapter.beginConnect(uniqueId),
      disconnect: () => adapter.disconnect(),
      isConnected: () => adapter.isConnected(),
      onConnectionChange: (cb) => adapter.onConnectionChange(cb),
      isReadyForPlay: () => adapter.isReadyForPlay?.() ?? adapter.isConnected(),
      onPlayReadinessChange: (cb) => adapter.onPlayReadinessChange?.(cb) ?? (() => {}),
    };
  }

  private enqueueRead<T>(label: string, run: () => Promise<T> | T): Promise<T> {
    return this.enqueueRpc(this.readLane, label, run);
  }

  private enqueueMutation<T>(
    label: string,
    run: () => Promise<T> | T,
    preserveActiveCompletion = false,
  ): Promise<T> {
    return this.enqueueRpc(this.mutationLane, label, run, preserveActiveCompletion);
  }

  private observeWalletRequest<T>(
    label: string,
    run: () => Promise<T> | T,
    preserveActiveCompletion = false,
  ): Promise<T> {
    // Status observation can outlive a delivery. It shares request-start spacing
    // and connection fencing, but cannot occupy a mutation or chain-read lane.
    return this.enqueueRpc(null, label, run, preserveActiveCompletion);
  }

  private getQueuedWalletProvider(
    adapter: InternalBlockchainInterface,
    owner?: Parameters<InternalBlockchainInterface['getWalletOfferProvider']>[0],
  ): WalletOfferProvider | null {
    if (typeof adapter.getWalletOfferProvider !== 'function') return null;
    const source = adapter.getWalletOfferProvider(owner);
    if (!source || !source.scope) return null;
    const sourceKey = `${source.capability}\0${providerScopeKey(source.scope)}`;
    if (
      this.queuedWalletProvider &&
      (source === this.sourceWalletProvider || sourceKey === this.sourceWalletProviderKey)
    ) {
      return this.queuedWalletProvider;
    }
    this.sourceWalletProvider = source;
    this.sourceWalletProviderKey = sourceKey;
    if (source.capability === 'recoverable' || source.capability === 'recoverable-after-begin') {
      this.queuedWalletProvider = {
        capability: source.capability,
        scope: source.scope,
        beginCreation: (operation, request) =>
          this.enqueueWalletCreation(request.kind, () => source.beginCreation(operation, request)),
        reconcileCreation: (operation, request, recoveryId, options) =>
          this.observeWalletRequest(
            'reconcileWalletOffer',
            () =>
              options
                ? source.reconcileCreation(operation, request, recoveryId, options)
                : source.reconcileCreation(operation, request, recoveryId),
            true,
          ),
        beginCancellation: (tradeId) =>
          this.enqueueMutation('beginWalletOfferCancellation', () =>
            source.beginCancellation(tradeId),
          ),
        reconcileCancellation: (tradeId, recoveryId) =>
          this.observeWalletRequest('reconcileWalletOfferCancellation', () =>
            source.reconcileCancellation(tradeId, recoveryId),
          ),
      };
    } else if (source.capability === 'best-effort') {
      this.queuedWalletProvider = {
        capability: 'best-effort',
        scope: source.scope,
        beginCreation: (operation, request) =>
          this.enqueueWalletCreation(request.kind, () => source.beginCreation(operation, request)),
        cancel: (tradeId) =>
          this.enqueueMutation('beginWalletOfferCancellation', () => source.cancel(tradeId)),
      };
    } else {
      this.queuedWalletProvider = {
        capability: 'terminal',
        scope: source.scope,
        beginCreation: (operation, request) =>
          this.enqueueWalletCreation(request.kind, () => source.beginCreation(operation, request)),
        cancel: (tradeId) =>
          this.enqueueMutation('beginWalletOfferCancellation', () => source.cancel(tradeId)),
      };
    }
    return this.queuedWalletProvider;
  }

  private async enqueueWalletCreation<T>(kind: 'funding' | 'fee', run: () => Promise<T>) {
    try {
      // Preserve dispatched completions across disconnects: poller-generated
      // unavailability can then only mean the adapter was never invoked.
      return await this.enqueueRpc(
        this.mutationLane,
        'beginWalletOffer',
        run,
        true,
        kind === 'fee',
      );
    } catch (error) {
      if (error instanceof BlockchainRpcUnavailableError) {
        return {
          kind: 'unavailable' as const,
          mutation: 'not-started' as const,
          reason: error.message,
        };
      }
      throw error;
    }
  }

  private enqueueRpc<T>(
    lane: AsyncJobQueue | null,
    label: string,
    run: () => Promise<T> | T,
    preserveActiveCompletion = false,
    releaseQueueOnDisconnect = false,
  ): Promise<T> {
    if (!this.isConnected()) {
      return Promise.reject(new BlockchainRpcUnavailableError(label));
    }
    const connectionEpoch = this.connectionEpoch;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const rejectForDisconnect = () => settle(reject, new BlockchainRpcUnavailableError(label));
      const settle = <V>(complete: (value: V) => void, value: V) => {
        if (settled) return;
        settled = true;
        this.disconnectCallbacks.delete(rejectForDisconnect);
        complete(value);
      };
      if (!preserveActiveCompletion) this.disconnectCallbacks.add(rejectForDisconnect);
      const job: AsyncQueueJob = {
        label,
        run: async () => {
          if (!this.isConnectionEpochActive(connectionEpoch)) {
            rejectForDisconnect();
            return;
          }
          try {
            const result = await this.runAdapterRpc(connectionEpoch, label, run);
            if (!this.isConnectionEpochActive(connectionEpoch)) {
              if (preserveActiveCompletion) {
                settle(resolve, result);
                return;
              }
              rejectForDisconnect();
              return;
            }
            settle(resolve, result);
          } catch (e) {
            settle(reject, e);
          }
        },
        onDiscard: rejectForDisconnect,
      };
      if (releaseQueueOnDisconnect) {
        const complete = job.run;
        job.run = async () => {
          let release!: () => void;
          const disconnected = new Promise<void>((resolve) => {
            release = resolve;
            this.disconnectCallbacks.add(release);
          });
          try {
            // The fee consumer may retry after reconnect. Its old result still
            // belongs to the original reservation owner when it eventually arrives.
            await Promise.race([complete(), disconnected]);
          } finally {
            this.disconnectCallbacks.delete(release);
          }
        };
      }
      if (lane) lane.enqueue(job);
      else void job.run();
    });
  }

  private async runAdapterRpc<T>(
    connectionEpoch: number,
    label: string,
    run: () => Promise<T> | T,
  ): Promise<T> {
    await this.requestStartGate.wait();
    if (!this.isConnectionEpochActive(connectionEpoch)) {
      throw new BlockchainRpcUnavailableError(label);
    }
    return run();
  }

  resolveProviderOwner(
    owner: Pick<ProviderOwner, 'installationPlayerId' | 'peerSessionId'>,
  ): ProviderOwner | null {
    const provider = this.rpc.getWalletOfferProvider(owner);
    if (!provider) return null;
    return { ...owner, providerScope: provider.scope };
  }

  refreshProviderReadiness(): void {
    const provider = this.rpc.getWalletOfferProvider();
    if (provider === this.attachedWalletProvider) return;
    if (this.attachedWalletProvider) {
      this.channelFundingRuntime.detachProvider(this.attachedWalletProvider);
    }
    this.attachedWalletProvider = provider;
    if (provider) this.channelFundingRuntime.attachProvider(provider);
  }

  detachProvider(): void {
    if (!this.attachedWalletProvider) return;
    this.channelFundingRuntime.detachProvider(this.attachedWalletProvider);
    this.attachedWalletProvider = null;
  }

  /** End this wallet attachment, including RPCs waiting on its old connection. */
  retire(): void {
    this.detachProvider();
    this.stopBalanceInterest();
    this.sessionPollingRequested = false;
    this.stopChainPolling();
    this.connectionActive = false;
    this.pausePollingForDisconnect();
  }

  onSessionReadiness(
    owner: Pick<ProviderOwner, 'installationPlayerId' | 'peerSessionId'>,
    listener: (ready: boolean) => void,
  ): () => void {
    const notifyProvider = () => {
      const provider = this.rpc.getWalletOfferProvider(owner);
      if (provider) this.channelFundingRuntime.providerReconnectReady(provider);
    };
    const unsubscribe = this.rpc.onPlayReadinessChange((ready) => {
      if (ready) notifyProvider();
      listener(ready);
    });
    notifyProvider();
    return unsubscribe;
  }

  attachGameSession(cradle: PollingGameSession) {
    this.sessions.add(cradle);
    this.sessionInterestGeneration.set(cradle, 0);
    this.updateCoinInterest(cradle);
  }

  detachGameSession(cradle: PollingGameSession) {
    this.sessions.delete(cradle);
    this.sessionCoins.delete(cradle);
    this.sessionInterestGeneration.delete(cradle);
    this.snapshotPending.delete(cradle);
    this.refreshCoinInterest();
  }

  updateCoinInterest(
    cradle: PollingGameSession,
    changes?: { watchCoins: CoinPollInterest[]; unwatchCoins: CoinPollInterest[] },
  ): void {
    if (!this.sessions.has(cradle)) return;
    let coins: CoinPollInterest[];
    if (changes) {
      if (!changes.watchCoins.length && !changes.unwatchCoins.length) return;
      const byName = new Map(
        (this.sessionCoins.get(cradle) ?? []).map((coin) => [coin.coin_name, coin]),
      );
      for (const coin of changes.watchCoins) byName.set(coin.coin_name, coin);
      for (const coin of changes.unwatchCoins) byName.delete(coin.coin_name);
      coins = [...byName.values()];
    } else {
      coins = cradle.snapshotWatchedCoins();
    }
    this.sessionCoins.set(cradle, coins);
    this.markSnapshotPending(cradle);
    this.refreshCoinInterest();
  }

  private markSnapshotPending(cradle: PollingGameSession): void {
    this.sessionInterestGeneration.set(
      cradle,
      (this.sessionInterestGeneration.get(cradle) ?? 0) + 1,
    );
    this.snapshotPending.add(cradle);
  }

  getPeak(): bigint {
    return this.peak;
  }

  startBalanceInterest(intervalMs: number, callbacks: BalanceCallbacks): void {
    this.balanceCallbacks = callbacks;
    this.balancePollIntervalMs = intervalMs;
    this.ensureConnectionListener();
    if (this.isConnected()) {
      this.balancePollingScheduler.start(intervalMs);
    }
  }

  // Re-paces existing balance interest. A no-op without interest, so a late
  // caller cannot revive polling after stopBalanceInterest().
  setBalanceInterval(intervalMs: number): void {
    if (!this.balanceCallbacks || intervalMs === this.balancePollIntervalMs) return;
    this.balancePollIntervalMs = intervalMs;
    if (this.isConnected()) {
      this.balancePollingScheduler.start(intervalMs);
    }
  }

  stopBalanceInterest(): void {
    this.balanceInterestGeneration++;
    this.balancePollingScheduler.stop();
    this.balanceCallbacks = null;
    this.releaseConnectionListenerIfIdle();
  }

  start() {
    this.sessionPollingRequested = true;
    if (this.running) return;
    this.running = true;
    this.fundingInterestUnsubscribe = this.channelFundingRuntime.subscribe(() =>
      this.refreshCoinInterest(),
    );
    this.refreshProviderReadiness();
    this.firstTick = true;
    this.startedAt = performance.now();
    log(`[blockchain-poller] started, pollMs=${this.pollIntervalMs}`);
    this.ensureConnectionListener();
    this.resumePollingIfConnected();
  }

  private ensureConnectionListener(): void {
    if (this.connectionUnsubscribe) return;
    const unsubscribe = this.adapter.onConnectionChange((connected) => {
      this.connectionActive = connected;
      if (connected) {
        this.refreshProviderReadiness();
        this.resumePollingIfConnected();
      } else {
        this.detachProvider();
        this.pausePollingForDisconnect();
      }
    });
    if (typeof unsubscribe === 'function') {
      this.connectionUnsubscribe = unsubscribe;
    }
  }

  private releaseConnectionListenerIfIdle(): void {
    if (this.running || this.balanceCallbacks || !this.connectionUnsubscribe) return;
    this.connectionUnsubscribe();
    this.connectionUnsubscribe = null;
  }

  private pausePollingForDisconnect(): void {
    this.connectionEpoch++;
    this.heightKnown = false;
    this.heightPollingScheduler.stop();
    this.coinPollingScheduler.stop();
    this.balancePollingScheduler.stop();
    for (const disconnected of [...this.disconnectCallbacks]) disconnected();
    this.readLane.abandonActive();
    this.mutationLane.clearQueued();
    // Remote wallet coin registrations are lost with the connection. Clear the
    // local cache even when a reconnect reuses the same registration scope key.
    this.registrationScopeKey = undefined;
    this.registeredNames.clear();
  }

  private resumePollingIfConnected(): void {
    if (!this.adapter.isConnected()) return;
    if (this.running) {
      for (const session of this.sessions) this.markSnapshotPending(session);
      this.heightPollingScheduler.start(this.pollIntervalMs);
      this.refreshCoinInterest();
    }
    if (this.balanceCallbacks) {
      this.balancePollingScheduler.start(this.balancePollIntervalMs);
    }
  }

  private isConnected(): boolean {
    return this.connectionActive && this.adapter.isConnected();
  }

  private isConnectionEpochActive(connectionEpoch: number): boolean {
    return connectionEpoch === this.connectionEpoch && this.isConnected();
  }

  /**
   * Stop game-session observations. A retained funding reservation keeps its
   * own coin watch alive until expiration or sufficiently buried spending.
   * Wallet balance interest has a separate lifetime.
   */
  pauseChainPolling() {
    this.sessionPollingRequested = false;
    if (this.channelFundingRuntime.fundingCoinInterest().length > 0) {
      this.refreshCoinInterest();
      return;
    }
    this.stopChainPolling();
  }

  private stopChainPolling(): void {
    this.running = false;
    this.fundingInterestUnsubscribe?.();
    this.fundingInterestUnsubscribe = null;
    this.heightPollingScheduler.stop();
    this.coinPollingScheduler.stop();
    this.releaseConnectionListenerIfIdle();
  }

  private collectGameSessionCoins(): Array<{
    c: PollingGameSession;
    coins: CoinPollInterest[];
    generation: number;
  }> {
    // Explicit one-shot polls also drive detached test sessions before start().
    if (this.running && !this.sessionPollingRequested) return [];
    return [...this.sessions].map((c) => ({
      c,
      coins: this.sessionCoins.get(c) ?? [],
      generation: this.sessionInterestGeneration.get(c) ?? 0,
    }));
  }

  private refreshCoinInterest(): void {
    const fundingCoins = this.channelFundingRuntime.fundingCoinInterest();
    if (!this.sessionPollingRequested && fundingCoins.length === 0) {
      this.stopChainPolling();
      return;
    }
    if (!this.running || !this.isConnected()) {
      this.coinPollingScheduler.stop();
      return;
    }
    const hasCoins =
      this.collectGameSessionCoins().some(({ coins }) => coins.length > 0) ||
      fundingCoins.length > 0;
    if (hasCoins) {
      this.coinPollingScheduler.start(this.pollIntervalMs);
    } else {
      this.coinPollingScheduler.stop();
    }
  }

  private async ensureRegistered(names: string[], connectionEpoch: number) {
    if (!this.isConnectionEpochActive(connectionEpoch)) return;
    this.syncRegistrationScope();
    const newNames = names.filter((n) => !this.registeredNames.has(n));
    if (newNames.length === 0) return;
    try {
      await this.runAdapterRpc(connectionEpoch, 'registerCoins', () =>
        this.adapter.registerCoins(newNames),
      );
      if (!this.isConnectionEpochActive(connectionEpoch)) return;
      for (const n of newNames) this.registeredNames.add(n);
    } catch (e) {
      if (!this.isConnectionEpochActive(connectionEpoch)) return;
      // Leave unregistered so the next tick retries.
      log(`[blockchain-poller] registerCoins failed, will retry: ${String(e)}`);
    }
  }

  private syncRegistrationScope(): void {
    const nextScope = this.adapter.getRegistrationScopeKey?.();
    if (nextScope === this.registrationScopeKey) return;
    this.registrationScopeKey = nextScope;
    this.registeredNames.clear();
  }

  private pollOnce(): Promise<void> {
    return this.enqueueRead('blockchain-explicit-poll', async () => {
      await this.runHeightPoll();
      await this.runCoinPoll();
    });
  }

  private async runHeightPoll(): Promise<void> {
    const connectionEpoch = this.connectionEpoch;
    if (!this.isConnectionEpochActive(connectionEpoch)) return;
    try {
      // Report the latest height even when it decreases: a drop signals a reorg,
      // which the transaction manager detects via height < last_height. Clamping
      // this monotonically would hide reorgs from the manager.
      const previousPeak = this.peak;
      const height = await this.runAdapterRpc(connectionEpoch, 'getHeightInfo', () =>
        this.adapter.getHeightInfo(),
      );
      if (!this.isConnectionEpochActive(connectionEpoch)) return;
      this.previousPeakForCoinReport = previousPeak;
      this.peak = height;
      this.heightKnown = true;
      // Advance every session as soon as a height is available, independently
      // of the slower watched-coin lookup. This is deliberately a
      // manager-owned height-only observation, not an empty coin snapshot.
      await Promise.allSettled(
        this.collectGameSessionCoins().map(async ({ c, coins, generation }) => {
          await c.reportNewBlock(height);
          if (
            coins.length === 0 &&
            this.snapshotPending.has(c) &&
            this.sessions.has(c) &&
            this.sessionInterestGeneration.get(c) === generation
          ) {
            await c.reportChainSnapshotReady?.(height);
            if (this.sessionInterestGeneration.get(c) === generation) {
              this.snapshotPending.delete(c);
            }
          }
        }),
      );

      if (this.firstTick) {
        this.firstTick = false;
        const elapsed = Math.round(performance.now() - this.startedAt);
        log(`[blockchain-poller] first height: height=${height} (${elapsed}ms)`);
      }
      this.consecutiveFailures = 0;
    } catch (e) {
      if (!this.running || !this.isConnectionEpochActive(connectionEpoch)) return;
      this.consecutiveFailures++;
      diagStack('blockchain-poller height failed', e);
      log(`[blockchain-poller] height failed: ${String(e)}`);
    }
  }

  private async runCoinPoll(): Promise<void> {
    const connectionEpoch = this.connectionEpoch;
    if (!this.heightKnown || !this.isConnectionEpochActive(connectionEpoch)) return;
    try {
      const perSession = this.collectGameSessionCoins();
      const fundingCoins = this.channelFundingRuntime.fundingCoinInterest();

      const allNames = new Set<string>();
      for (const { coins } of perSession) {
        for (const { coin_name } of coins) allNames.add(coin_name);
      }
      for (const { coin_name } of fundingCoins) allNames.add(coin_name);
      const names = [...allNames];
      await this.ensureRegistered(names, connectionEpoch);
      if (!this.isConnectionEpochActive(connectionEpoch)) return;
      // Only query coins we've successfully registered.  If a backend requires
      // registration, querying an unregistered name can throw and turn a transient
      // register failure into a polling failure loop; registration is retried each
      // tick, so the coin gets picked up once it registers.
      const namesToQuery = names.filter((n) => this.registeredNames.has(n));

      // Serial wallet reads can span many blocks. Project their records back to
      // the latest observed height instead of requiring the tip to stand still.
      const height = this.peak;
      const records =
        namesToQuery.length > 0
          ? await this.runAdapterRpc(connectionEpoch, 'getCoinRecordsByNames', () =>
              this.adapter.getCoinRecordsByNames(namesToQuery),
            )
          : [];
      if (!this.isConnectionEpochActive(connectionEpoch)) return;
      const recordByName = await this.recordMap(records, connectionEpoch);
      if (!this.isConnectionEpochActive(connectionEpoch)) return;
      if (recordByName) {
        await this.reportToCradles(
          perSession,
          recordByName,
          height,
          this.previousPeakForCoinReport,
        );
        if (fundingCoins.every(({ coin_name }) => this.registeredNames.has(coin_name))) {
          const fundingStates = new Map<string, { spent_height: bigint | null }>();
          for (const { coin_name } of fundingCoins) {
            const record = recordByName.get(coin_name);
            const spent =
              record &&
              record.confirmedBlockIndex <= height &&
              (record.spent || record.spentBlockIndex > 0n) &&
              record.spentBlockIndex <= height
                ? record.spentBlockIndex
                : null;
            fundingStates.set(coin_name, { spent_height: spent });
          }
          this.channelFundingRuntime.observeFundingCoinStates(height, fundingStates);
        }
      }
      this.consecutiveFailures = 0;
    } catch (e) {
      if (!this.running || !this.isConnectionEpochActive(connectionEpoch)) return;
      this.consecutiveFailures++;
      diagStack('blockchain-poller coin poll failed', e);
      log(`[blockchain-poller] coin poll failed: ${String(e)}`);
    }
  }

  private async runBalancePoll(): Promise<void> {
    const connectionEpoch = this.connectionEpoch;
    const interestGeneration = this.balanceInterestGeneration;
    if (!this.balanceCallbacks || !this.isConnectionEpochActive(connectionEpoch)) return;
    try {
      const balance = await this.runAdapterRpc(connectionEpoch, 'getBalance', () =>
        this.adapter.getBalance(),
      );
      if (
        this.isConnectionEpochActive(connectionEpoch) &&
        interestGeneration === this.balanceInterestGeneration &&
        this.balancePollingScheduler.isInterested()
      ) {
        this.balanceCallbacks?.onBalance(balance);
      }
    } catch (e) {
      if (
        !this.isConnectionEpochActive(connectionEpoch) ||
        interestGeneration !== this.balanceInterestGeneration
      )
        return;
      this.balanceCallbacks?.onError?.(e);
    }
  }

  private async recordMap(
    records: CoinRecord[],
    connectionEpoch: number,
  ): Promise<Map<string, CoinRecord> | null> {
    const recordByName = new Map<string, CoinRecord>();
    let hasUnmappedRecord = false;
    for (const rec of records) {
      const name = await coinRecordToName(rec);
      if (name) {
        recordByName.set(name, rec);
      } else {
        hasUnmappedRecord = true;
      }
    }
    if (!this.isConnectionEpochActive(connectionEpoch)) return null;
    return hasUnmappedRecord ? null : recordByName;
  }

  // Hand each cradle its complete coin-state snapshot for `height`. A
  // successful query explicitly represents every registered interest:
  // omitted records are authoritative absences, not partial results.
  private async reportToCradles(
    perSession: Array<{
      c: PollingGameSession;
      coins: CoinPollInterest[];
      generation: number;
    }>,
    recordByName: Map<string, CoinRecord>,
    height: bigint,
    _previousPeak: bigint,
  ): Promise<void> {
    const deliveries: Array<Promise<void>> = [];
    for (const { c, coins, generation } of perSession) {
      // The snapshot was captured before asynchronous registration/record/peak
      // RPCs. A session detached while those requests were in flight must not
      // receive the completed snapshot.
      if (!this.sessions.has(c)) {
        continue;
      }
      if (coins.length === 0) {
        continue;
      }
      // Never hand the manager a partial snapshot.  If any of this cradle's
      // coins is still pending registration (so we couldn't query it), a coin
      // the manager already knows is live would be absent from the snapshot and
      // read as a deletion -- for a restored manager that looks like mass
      // spends and drives spurious on-chain transitions.  Registration retries
      // each tick, so reporting resumes once every coin is registered.
      if (coins.some(({ coin_name }) => !this.registeredNames.has(coin_name))) {
        continue;
      }
      const csr: CoinStateRecord[] = [];
      for (const { coin_name, coin_string } of coins) {
        const rec = recordByName.get(coin_name);
        if (!rec || rec.confirmedBlockIndex > height) {
          csr.push({ coin: coin_string, created_height: null, spent_height: null });
          continue;
        }
        // A returned record means the coin exists on chain, so confirmedBlockIndex
        // is its true creation height (including height 0); the record's presence,
        // not confirmedBlockIndex > 0, is what marks it created.
        //
        // A spend is anything the record shows as spent.  The `spent` boolean is
        // not reliably populated through the WalletConnect bridge (a coin can come
        // back spent on-chain with `spent:false` but a real spentBlockIndex), so
        // honor either signal -- spentBlockIndex is set whenever the coin is spent.
        // Relying on `spent` alone silently misses every channel/unroll/stale
        // spend, which is how clean-shutdown completion stopped being detected.
        const created = rec.confirmedBlockIndex;
        const spent =
          (rec.spent || rec.spentBlockIndex > 0n) && rec.spentBlockIndex <= height
            ? rec.spentBlockIndex
            : null;
        csr.push({ coin: coin_string, created_height: created, spent_height: spent });
      }
      csr.sort((a, b) => a.coin.localeCompare(b.coin));
      deliveries.push(
        Promise.resolve(c.reportCoinStates(height, csr)).then(async () => {
          if (
            this.snapshotPending.has(c) &&
            this.sessions.has(c) &&
            this.sessionInterestGeneration.get(c) === generation
          ) {
            await c.reportChainSnapshotReady?.(height);
            if (this.sessionInterestGeneration.get(c) === generation) {
              this.snapshotPending.delete(c);
            }
          }
        }),
      );
    }
    await Promise.allSettled(deliveries);
  }

  private currentBackoffMs(): number {
    return this.consecutiveFailures > 0
      ? Math.min(this.pollIntervalMs * 2 ** this.consecutiveFailures, this.maxBackoffMs)
      : this.pollIntervalMs;
  }
}
