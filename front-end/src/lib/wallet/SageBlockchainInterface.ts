import {
  sageRpc,
  WalletConnectTransportError,
  type SageCoinSpend,
  type SageSpendableCoin,
} from './WalletConnectRpc';
import {
  InternalBlockchainInterface,
  BlockchainInboundAddressResult,
  ConnectionSetup,
  WalletOfferCompletion,
  WalletOfferProvider,
  WalletOfferRequest,
  WalletOfferCancellationOutcome,
  WalletSubmitOutcome,
  WasmConnection,
} from '../../types/ChiaGaming';
import { CoinRecord } from '../../types/rpc/CoinRecord';
import { WalletSpendBundle } from '../../types/rpc/PushTransactions';
import { log } from '../../services/log';
import { normalizeHexString } from '../../util';
import { decodeBech32mPuzzleHash } from '../../util/bech32m';
import { jsonStringify } from '../../util/jsonSafe';
import { isExactDuplicateTransaction } from '../../util/walletSubmit';
import { getChainId } from '../../constants/wallet-connect';
import { walletConnectState } from './WalletConnectClient';
import { CoinsetClient, CoinsetTransportError, coinsetHttpCall } from './coinsetClient';
import { absAmountFromOffer } from './cloudWalletHelpers';
import { ensureWasmLoaded } from '../session/wasmLoader';

// Each listed coin carries its puzzle reveal, and Sage's WalletConnect reply
// must fit in one relay message, so pages stay small.
const COIN_PAGE_SIZE = 10;
const MAX_COIN_PAGES = 100;

type UnsignedWalletSpend = { coin_spends: WalletSpendBundle['coin_spends'] };

function coinKey(coin: { parent_coin_info: unknown; puzzle_hash: unknown; amount: unknown }) {
  return `${normalizeHexString(String(coin.parent_coin_info))}:${normalizeHexString(String(coin.puzzle_hash))}:${BigInt(coin.amount as bigint | string | number)}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Coins this page has committed to a Sage spend. Sage locks coins only for
 * transactions it submits itself, so without this ledger a later operation
 * could select a coin an earlier one is still signing or spending. Inputs are
 * reserved as soon as Rust builds the spend and return to selection when the
 * reservation is cancelled. Inputs of a broadcast bundle stay excluded while
 * it may be spending them, which covers a Coinset fallback Sage never
 * recorded; a definitive rejection returns them. The ledger is per page:
 * after a reload only Sage's own locks remain.
 */
export class SageCoinLedger {
  private nextId = 0;
  private readonly reservations = new Map<string, Set<string>>();
  private readonly broadcast = new Set<string>();

  isAvailable(key: string): boolean {
    if (this.broadcast.has(key)) return false;
    for (const keys of this.reservations.values()) {
      if (keys.has(key)) return false;
    }
    return true;
  }

  reserve(kind: WalletOfferRequest['kind'], keys: Set<string>): string {
    const id = `sage-${kind}-${Date.now()}-${this.nextId++}`;
    this.reservations.set(id, keys);
    return id;
  }

  release(id: string): boolean {
    return this.reservations.delete(id);
  }

  markBroadcast(keys: Iterable<string>): void {
    for (const key of keys) this.broadcast.add(key);
  }

  unmarkBroadcast(keys: Iterable<string>): void {
    for (const key of keys) this.broadcast.delete(key);
  }
}

/** Sage's coin-spend JSON, amounts as decimal strings (`safeAmount`). */
function toSageCoinSpend(cs: WalletSpendBundle['coin_spends'][number]): SageCoinSpend {
  return {
    coin: {
      parent_coin_info: cs.coin.parent_coin_info,
      puzzle_hash: cs.coin.puzzle_hash,
      amount: BigInt(cs.coin.amount).toString(),
    },
    puzzle_reveal: cs.puzzle_reveal,
    solution: cs.solution,
  };
}

/** The candidate list `build_wallet_spend` and `spendable_standard_total` read. */
function walletCoinCandidates(coins: SageSpendableCoin[]) {
  return coins.map(({ coin, puzzle }) => ({
    coin: {
      parent_coin_info: coin.parent_coin_info,
      puzzle_hash: coin.puzzle_hash,
      amount: coin.amount.toString(),
    },
    puzzle_reveal: puzzle,
  }));
}

/**
 * Sage wallet over WalletConnect CHIP-0002. Sage lists and signs coins; Rust
 * builds the funding and fee spends from that coin list. Every public chain
 * read goes to coinset.org; broadcasts go through Sage so it tracks the
 * pending transaction, with Coinset as the fallback.
 */
export class SageBlockchainInterface implements InternalBlockchainInterface {
  readonly fundingMode = 'offer-settlement' as const;
  blockchainAddressData: BlockchainInboundAddressResult = { puzzleHash: '' };

  private readonly chain = new CoinsetClient(coinsetHttpCall, '[sage-blockchain]');
  private readonly ledger = new SageCoinLedger();
  private walletOfferProvider: WalletOfferProvider | null = null;
  private connectionListeners = new Set<(connected: boolean, recovering?: boolean) => void>();
  private readinessListeners = new Set<(ready: boolean) => void>();
  private lastConnectedState = false;
  private lastRecoveringState = false;
  private wcSubscription: { unsubscribe: () => void } | null = null;
  private monitoringPromise: Promise<void> | null = null;
  private monitoringEpoch = 0;
  private selection: Promise<unknown> = Promise.resolve();

  getWalletOfferProvider() {
    const fingerprint = walletConnectState.getAddress();
    const chainId = walletConnectState.getChainId?.() ?? getChainId();
    if (!fingerprint) return null;
    if (
      this.walletOfferProvider?.scope.provider !== 'sage' ||
      this.walletOfferProvider.scope.fingerprint !== fingerprint ||
      this.walletOfferProvider.scope.chainId !== chainId
    ) {
      this.walletOfferProvider = {
        capability: 'terminal',
        scope: { provider: 'sage', fingerprint, chainId },
        beginCreation: (_operation, request) => this.beginWalletSpend(request),
        cancel: (reservationId) => this.cancelReservation(reservationId),
      };
    }
    return this.walletOfferProvider;
  }

  async getAddress() {
    return this.blockchainAddressData;
  }

  async startMonitoring() {
    if (this.monitoringPromise) return this.monitoringPromise;
    const epoch = this.monitoringEpoch;
    this.monitoringPromise = this.doStartMonitoring(epoch).finally(() => {
      this.monitoringPromise = null;
    });
    return this.monitoringPromise;
  }

  private async doStartMonitoring(epoch: number) {
    const { address } = await sageRpc.getAddress();
    const puzzleHash = decodeBech32mPuzzleHash(address);
    if (!puzzleHash) {
      throw new Error(`failed to decode Sage address: ${address}`);
    }
    if (epoch !== this.monitoringEpoch || !walletConnectState.getSession()) return;
    this.blockchainAddressData = { puzzleHash, address };
    log(`[sage-blockchain] address resolved: ${address}`);
    this.fireConnectionChange(true);
  }

  private markDisconnected(recovering = false) {
    this.monitoringEpoch++;
    this.monitoringPromise = null;
    this.blockchainAddressData = { puzzleHash: '' };
    this.fireConnectionChange(false, recovering);
  }

  /**
   * Resolve the address for a connect. Monitoring returns quietly when a
   * disconnect overtakes it, and that must not complete the connect.
   */
  private async finishConnect() {
    await this.startMonitoring();
    if (!this.lastConnectedState) {
      throw new Error('Sage disconnected before its address resolved');
    }
  }

  /**
   * Broadcast through Sage so it records the pending transaction and locks
   * its inputs. Sage's answer is final only when a peer reported a mempool
   * status; a thrown error can follow a successful broadcast (Sage records the
   * transaction after peers accept it), and a failure without an error means
   * no peer answered. Those cases fall back to Coinset, which resubmits the
   * exact bytes and reports duplicates as already included.
   */
  async spend(
    _blob: string,
    spendBundle: unknown,
    _changePuzzleHash: string,
    source?: string,
    fee?: bigint,
  ): Promise<WalletSubmitOutcome> {
    const bundle = spendBundle as WalletSpendBundle;
    if (!bundle?.coin_spends?.length) {
      return { status: 'rejected', detail: 'sendTransaction: empty spend bundle' };
    }
    const inputs = bundle.coin_spends.map((cs) => coinKey(cs.coin));
    this.ledger.markBroadcast(inputs);
    const outcome = await this.broadcast(bundle, source ?? 'unknown', fee || 0n);
    // A definitive rejection spent nothing; anything else may still be spending.
    if (outcome.status === 'rejected') this.ledger.unmarkBroadcast(inputs);
    return outcome;
  }

  private async broadcast(
    bundle: WalletSpendBundle,
    from: string,
    fee: bigint,
  ): Promise<WalletSubmitOutcome> {
    try {
      const { status, error } = await sageRpc.sendTransaction({
        coin_spends: bundle.coin_spends.map(toSageCoinSpend),
        aggregated_signature: bundle.aggregated_signature,
      });
      log(
        `[sage-blockchain] sendTransaction from=${from} status=${status} error=${error ?? 'none'} spends=${bundle.coin_spends.length} fee=${fee}`,
      );
      if (status === 1n) return { status: 'acknowledged', detail: 'SUCCESS' };
      if (status === 2n) return { status: 'provisional', detail: 'PENDING' };
      if (error) {
        return isExactDuplicateTransaction(error)
          ? { status: 'acknowledged', detail: error }
          : { status: 'rejected', detail: `Sage sendTransaction rejected: ${error}` };
      }
      log(`[sage-blockchain] sendTransaction from=${from} reached no peer; using Coinset`);
    } catch (error) {
      log(
        `[sage-blockchain] sendTransaction from=${from} failed: ${errorText(error)}; using Coinset`,
      );
    }
    try {
      return await this.chain.pushTx(bundle, from, fee);
    } catch (error) {
      const detail = errorText(error);
      log(`[sage-blockchain] push_tx error from=${from}: ${detail}`);
      return error instanceof CoinsetTransportError
        ? { status: 'unavailable', detail }
        : { status: 'rejected', detail };
    }
  }

  async getBalance(): Promise<bigint> {
    const { spendable } = await sageRpc.getAssetBalance();
    return BigInt(spendable);
  }

  async getPuzzleAndSolution(coin: string): Promise<string[] | null> {
    return this.chain.getPuzzleAndSolution(coin);
  }

  async selectCoins(_uniqueId: string, amount: bigint): Promise<string | null> {
    log(`[sage-blockchain] selectCoins ignored amount=${amount}; Rust selects spend inputs`);
    return null;
  }

  async getHeightInfo(): Promise<bigint> {
    return this.chain.getHeightInfo();
  }

  async getCoinRecordsByNames(names: string[]): Promise<CoinRecord[]> {
    return this.chain.getCoinRecordsByNames(names);
  }

  async registerCoins(_names: string[]): Promise<void> {
    // Coinset is polled by coin name; nothing to register.
  }

  /**
   * Sage's unlocked XCH coins that this page has not committed, paged until
   * Rust counts enough spendable standard coins among them to cover `target`,
   * or the wallet runs out.
   */
  private async availableCoins(target: bigint, wasm: WasmConnection): Promise<SageSpendableCoin[]> {
    const coins: SageSpendableCoin[] = [];
    for (let page = 0; page < MAX_COIN_PAGES; page++) {
      const batch = await sageRpc.getAssetCoins(page * COIN_PAGE_SIZE, COIN_PAGE_SIZE);
      const usable = batch.filter(
        (coin) => !coin.locked && this.ledger.isAvailable(coinKey(coin.coin)),
      );
      coins.push(...usable);
      if (batch.length < COIN_PAGE_SIZE) break;
      if (
        usable.length > 0 &&
        BigInt(wasm.spendable_standard_total(jsonStringify(walletCoinCandidates(coins)))) >= target
      ) {
        break;
      }
    }
    return coins;
  }

  private walletSpendPurpose(request: WalletOfferRequest) {
    if (request.kind === 'fee') {
      return {
        kind: 'fee',
        fee: request.fee.toString(),
        target_coin_id: request.concurrentSpendCoinId,
      };
    }
    return {
      kind: 'funding',
      amount: absAmountFromOffer(request.offer).toString(),
      conditions: (request.extraConditions ?? []).map(({ opcode, args }) => ({
        opcode: Number(opcode),
        args,
      })),
      max_height: request.maxHeight?.toString() ?? null,
    };
  }

  private async beginWalletSpend(
    request: WalletOfferRequest,
  ): Promise<Exclude<WalletOfferCompletion, { kind: 'created-ephemeral' }>> {
    if (request.kind === 'fee' && request.fee <= 0n) {
      return { kind: 'failure', reason: 'fee must be positive' };
    }
    if (request.kind === 'funding' && request.coinIds?.length) {
      return { kind: 'failure', reason: 'Sage funding cannot pin wallet coins' };
    }
    const changePuzzleHash = this.blockchainAddressData.puzzleHash;
    if (!changePuzzleHash) {
      return { kind: 'unavailable', reason: 'Sage address is not resolved yet' };
    }

    let wasm: WasmConnection;
    try {
      wasm = await ensureWasmLoaded();
    } catch (error) {
      return { kind: 'failure', reason: errorText(error) };
    }

    const selected = await this.serializeSelection(() =>
      this.selectAndReserve(request, wasm, changePuzzleHash),
    );
    if ('kind' in selected) return selected;
    const { unsigned, reservationId } = selected;

    let signature: string;
    try {
      const spends = unsigned.coin_spends.map(toSageCoinSpend);
      const signed = await (request.kind === 'fee'
        ? sageRpc.signCoinSpends(spends, { releaseQueueOnContextChange: true })
        : sageRpc.signCoinSpends(spends));
      signature = normalizeHexString(signed ?? '');
      if (!signature) {
        throw new Error(
          'No signature was returned. Approve the signing request in Sage if prompted',
        );
      }
    } catch (error) {
      this.ledger.release(reservationId);
      return this.walletCallFailure('sign spend', error);
    }

    log(
      `[sage-blockchain] ${request.kind} spend signed inputs=${unsigned.coin_spends.length} reservation=${reservationId}`,
    );
    return {
      kind: 'created-reserved',
      material: {
        kind: 'bundle',
        bundle: {
          coin_spends: unsigned.coin_spends,
          aggregated_signature: `0x${signature}`,
        },
      },
      tradeId: reservationId,
    };
  }

  /**
   * Runs coin selection through reservation one operation at a time: listing
   * coins awaits Sage, and an overlapping operation must not list coins this
   * one is about to reserve.
   */
  private serializeSelection<T>(select: () => Promise<T>): Promise<T> {
    const run = this.selection.then(select, select);
    this.selection = run.catch(() => undefined);
    return run;
  }

  private async selectAndReserve(
    request: WalletOfferRequest,
    wasm: WasmConnection,
    changePuzzleHash: string,
  ): Promise<
    | { unsigned: UnsignedWalletSpend; reservationId: string }
    | Extract<WalletOfferCompletion, { kind: 'failure' | 'unavailable' }>
  > {
    let coins: SageSpendableCoin[];
    try {
      coins = await this.availableCoins(
        request.kind === 'fee' ? request.fee : absAmountFromOffer(request.offer),
        wasm,
      );
    } catch (error) {
      return this.walletCallFailure('list coins', error);
    }

    let unsigned: UnsignedWalletSpend;
    try {
      const built: UnsignedWalletSpend = JSON.parse(
        wasm.build_wallet_spend(
          jsonStringify({
            coins: walletCoinCandidates(coins),
            change_puzzle_hash: changePuzzleHash,
            purpose: this.walletSpendPurpose(request),
          }),
        ),
      );
      // Rust sends amounts as decimal strings so they survive JSON.parse.
      unsigned = {
        coin_spends: built.coin_spends.map((cs) => ({
          ...cs,
          coin: { ...cs.coin, amount: BigInt(cs.coin.amount) },
        })),
      };
    } catch (error) {
      const reason = errorText(error);
      log(`[sage-blockchain] ${request.kind} spend construction failed: ${reason}`);
      return { kind: 'failure', reason };
    }

    // Reserve before the signing prompt: another operation may list coins
    // while the user is still approving this one in Sage.
    const reservationId = this.ledger.reserve(
      request.kind,
      new Set(unsigned.coin_spends.map((cs) => coinKey(cs.coin))),
    );
    return { unsigned, reservationId };
  }

  private walletCallFailure(
    action: string,
    error: unknown,
  ): Extract<WalletOfferCompletion, { kind: 'failure' | 'unavailable' }> {
    const reason = `Sage could not ${action}: ${errorText(error)}`;
    log(`[sage-blockchain] ${reason}`);
    return error instanceof WalletConnectTransportError
      ? { kind: 'unavailable', reason }
      : { kind: 'failure', reason };
  }

  private async cancelReservation(reservationId: string): Promise<WalletOfferCancellationOutcome> {
    return this.ledger.release(reservationId)
      ? { status: 'cancelled' }
      : { status: 'already-terminal', detail: 'Sage reservation is not held by this page' };
  }

  private fireConnectionChange(connected: boolean, recovering = false) {
    if (connected === this.lastConnectedState && recovering === this.lastRecoveringState) return;
    this.lastConnectedState = connected;
    this.lastRecoveringState = recovering;
    for (const cb of this.connectionListeners) {
      try {
        cb(connected, recovering);
      } catch {
        /* ignore */
      }
    }
    // Chain reads go to Coinset, so a connected wallet is ready for play.
    for (const cb of this.readinessListeners) {
      try {
        cb(connected);
      } catch {
        /* ignore */
      }
    }
  }

  private subscribeToWcEvents() {
    if (this.wcSubscription) return;
    this.wcSubscription = walletConnectState.getObservable().subscribe({
      next: (evt) => {
        // The Chia reference wallet shares the WalletConnect client. While it
        // holds the client this adapter has no session.
        if (walletConnectState.getProfile() !== 'sage') {
          this.markDisconnected();
          return;
        }
        if (evt.stateName === 'connected') {
          const epoch = this.monitoringEpoch;
          void this.startMonitoring().catch((err) => {
            if (epoch !== this.monitoringEpoch) return;
            log(`[sage-blockchain] monitoring setup after WalletConnect event failed: ${err}`);
            this.markDisconnected();
          });
        } else if (
          evt.connected === false ||
          (evt.stateName === 'initialized' && evt.sessions === 0)
        ) {
          this.markDisconnected(evt.stateName === 'reconnecting');
        }
      },
    });
  }

  async beginConnect(_uniqueId: string, fresh = false): Promise<ConnectionSetup> {
    await walletConnectState.init();
    await walletConnectState.selectProfile('sage');
    this.subscribeToWcEvents();
    if (fresh) {
      await walletConnectState.forgetSessions();
      this.blockchainAddressData = { puzzleHash: '' };
    }

    if (walletConnectState.getSession()) {
      return {
        qrUri: '',
        skipQr: true,
        finalize: async () => {
          this.monitoringEpoch++;
          this.monitoringPromise = null;
          await this.finishConnect();
        },
      };
    }

    const { uri, approval, skipQr } = await walletConnectState.startConnect();
    return {
      qrUri: uri,
      skipQr,
      finalize: async () => {
        if (!skipQr) await walletConnectState.connect(approval);
        await this.finishConnect();
      },
    };
  }

  async disconnect(): Promise<void> {
    if (this.wcSubscription) {
      this.wcSubscription.unsubscribe();
      this.wcSubscription = null;
    }
    await walletConnectState.disconnect();
    this.markDisconnected();
  }

  isConnected(): boolean {
    return (
      walletConnectState.getProfile() === 'sage' && walletConnectState.getSession() !== undefined
    );
  }

  onConnectionChange(cb: (connected: boolean, recovering?: boolean) => void): () => void {
    this.connectionListeners.add(cb);
    this.subscribeToWcEvents();
    return () => {
      this.connectionListeners.delete(cb);
    };
  }

  isReadyForPlay(): boolean {
    return this.lastConnectedState;
  }

  onPlayReadinessChange(cb: (ready: boolean) => void): () => void {
    this.readinessListeners.add(cb);
    this.subscribeToWcEvents();
    return () => {
      this.readinessListeners.delete(cb);
    };
  }
}

export const sageBlockchainInfo: SageBlockchainInterface = new SageBlockchainInterface();
