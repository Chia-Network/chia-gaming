import type { WalletOfferRequest } from '../../types/ChiaGaming';

jest.mock('../../services/log', () => ({ log: jest.fn() }));

jest.mock('../../constants/wallet-connect', () => ({ getChainId: () => 'chia:mainnet' }));

jest.mock('../wallet/WalletConnectRpc', () => ({
  WalletConnectTransportError: class WalletConnectTransportError extends Error {},
  sageRpc: {
    getAddress: jest.fn(),
    getAssetBalance: jest.fn(),
    getAssetCoins: jest.fn(),
    signCoinSpends: jest.fn(),
    sendTransaction: jest.fn(),
  },
}));

let mockWalletEvent: ((event: { stateName: string; connected?: boolean }) => void) | undefined;
const mockWalletConnectState = {
  getObservable: () => ({
    subscribe: (observer: { next: NonNullable<typeof mockWalletEvent> }) => {
      mockWalletEvent = observer.next;
      return { unsubscribe: () => {} };
    },
  }),
  getAddress: jest.fn(() => '424242'),
  getChainId: jest.fn(() => 'chia:mainnet'),
  getSession: jest.fn(() => ({ topic: 'sage-topic' })),
  getProfile: jest.fn(() => 'sage'),
  init: jest.fn(async () => {}),
  selectProfile: jest.fn(),
  disconnect: jest.fn(async () => {}),
};

jest.mock('../wallet/WalletConnectClient', () => ({
  walletConnectState: mockWalletConnectState,
}));

const mockBuildWalletSpend = jest.fn();
const mockSpendableTotal = jest.fn();
jest.mock('../session/wasmLoader', () => ({
  ensureWasmLoaded: async () => ({
    build_wallet_spend: mockBuildWalletSpend,
    spendable_standard_total: mockSpendableTotal,
  }),
}));

/** Stand-in for Rust: every listed coin is a spendable standard coin. */
function sumOfferedCoins(coinsJson: string): string {
  const coins: Array<{ coin: { amount: string } }> = JSON.parse(coinsJson);
  return coins.reduce((total, { coin }) => total + BigInt(coin.amount), 0n).toString();
}

import { sageRpc, WalletConnectTransportError } from '../wallet/WalletConnectRpc';
import { SageBlockchainInterface } from '../wallet/SageBlockchainInterface';
import { encodePuzzleHashToBech32m } from '../../util/bech32m';
import { jsonStringify } from '../../util/jsonSafe';

const CHANGE_PH = '11'.repeat(32);
const WALLET_PH = '22'.repeat(32);
const SIGNATURE = 'ab'.repeat(96);

function walletCoin(parentByte: string, amount: bigint, locked = false) {
  return {
    coin: { parent_coin_info: parentByte.repeat(32), puzzle_hash: WALLET_PH, amount },
    coinName: `${parentByte}`.repeat(32),
    puzzle: 'ff02ffff01',
    confirmedBlockIndex: 10n,
    locked,
  };
}

/** Stand-in for Rust: spend the first offered coin. */
function spendFirstOfferedCoin(requestJson: string): string {
  const request = JSON.parse(requestJson);
  const coin = request.coins[0].coin;
  return jsonStringify({
    aggregated_signature: `0xc0${'00'.repeat(95)}`,
    coin_spends: [
      {
        coin: {
          parent_coin_info: `0x${coin.parent_coin_info}`,
          puzzle_hash: `0x${coin.puzzle_hash}`,
          amount: coin.amount,
        },
        puzzle_reveal: '0xff02ffff01',
        solution: '0xff80ff8080',
      },
    ],
  });
}

const fundingRequest: WalletOfferRequest = {
  kind: 'funding',
  uniqueId: 'player',
  offer: { '1': -600n },
  extraConditions: [{ opcode: 67n, args: ['10', 'abcd', '33'.repeat(32)] }],
  maxHeight: 1234n,
  openingFee: 5n,
};

const feeRequest: WalletOfferRequest = {
  kind: 'fee',
  uniqueId: 'player',
  fee: 100n,
  concurrentSpendCoinId: '44'.repeat(32),
};

async function connectedSage(): Promise<SageBlockchainInterface> {
  jest.mocked(sageRpc.getAddress).mockResolvedValue({
    address: encodePuzzleHashToBech32m(CHANGE_PH),
  });
  const sage = new SageBlockchainInterface();
  await sage.startMonitoring();
  return sage;
}

function mockFetchJson(body: unknown) {
  const fetchMock = jest.fn(async () => ({ status: 200, json: async () => body }));
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe('SageBlockchainInterface', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockBuildWalletSpend.mockImplementation(spendFirstOfferedCoin);
    mockSpendableTotal.mockImplementation(sumOfferedCoins);
    jest.mocked(sageRpc.signCoinSpends).mockResolvedValue(SIGNATURE);
  });

  it('distinguishes relay recovery from a disconnected wallet', async () => {
    const sage = await connectedSage();
    const changed = jest.fn();
    sage.onConnectionChange(changed);
    mockWalletEvent!({ stateName: 'reconnecting', connected: false });
    expect(changed).toHaveBeenLastCalledWith(false, true);
    expect(sage.isReadyForPlay()).toBe(false);
    mockWalletEvent!({ stateName: 'disconnected', connected: false });
    expect(changed).toHaveBeenLastCalledWith(false, false);
  });

  it('exposes a terminal provider scoped to the Sage fingerprint and chain', async () => {
    const sage = await connectedSage();
    const provider = sage.getWalletOfferProvider();
    expect(provider?.capability).toBe('terminal');
    expect(provider?.scope).toEqual({
      provider: 'sage',
      fingerprint: '424242',
      chainId: 'chia:mainnet',
    });
    expect(sage.isReadyForPlay()).toBe(true);
  });

  it('builds funding spends in Rust from unlocked coins and has Sage sign them', async () => {
    jest
      .mocked(sageRpc.getAssetCoins)
      .mockResolvedValue([walletCoin('aa', 1000n, true), walletCoin('bb', 900n)] as never);
    const sage = await connectedSage();
    const provider = sage.getWalletOfferProvider()!;
    const owner = { installationPlayerId: 'p', peerSessionId: 's', providerScope: provider.scope };

    const outcome = await provider.beginCreation(
      { owner, purpose: { kind: 'funding', operationId: 'op' } },
      fundingRequest,
    );

    const request = JSON.parse(mockBuildWalletSpend.mock.calls[0][0]);
    expect(request.change_puzzle_hash).toBe(CHANGE_PH);
    expect(request.coins).toEqual([
      {
        coin: { parent_coin_info: 'bb'.repeat(32), puzzle_hash: WALLET_PH, amount: '900' },
        puzzle_reveal: 'ff02ffff01',
      },
    ]);
    expect(request.purpose).toEqual({
      kind: 'funding',
      amount: '600',
      conditions: [{ opcode: 67, args: ['10', 'abcd', '33'.repeat(32)] }],
      max_height: '1234',
    });
    expect(sageRpc.signCoinSpends).toHaveBeenCalledWith([
      {
        coin: {
          parent_coin_info: `0x${'bb'.repeat(32)}`,
          puzzle_hash: `0x${WALLET_PH}`,
          amount: '900',
        },
        puzzle_reveal: '0xff02ffff01',
        solution: '0xff80ff8080',
      },
    ]);
    expect(outcome).toMatchObject({
      kind: 'created-reserved',
      material: {
        kind: 'bundle',
        bundle: { aggregated_signature: `0x${SIGNATURE}` },
      },
    });
  });

  it('lists coins in small pages and stops once Rust counts enough spendable coins', async () => {
    const page = (start: number, lockedCount: number) =>
      Array.from({ length: 10 }, (_, i) =>
        walletCoin((start + i).toString(16).padStart(2, '0'), 100n, i < lockedCount),
      );
    jest
      .mocked(sageRpc.getAssetCoins)
      .mockImplementation(async (offset: number) =>
        offset === 0
          ? (page(0, 9) as never)
          : offset === 10
            ? (page(16, 0) as never)
            : ([] as never),
      );
    const sage = await connectedSage();
    const provider = sage.getWalletOfferProvider()!;
    const owner = { installationPlayerId: 'p', peerSessionId: 's', providerScope: provider.scope };

    await provider.beginCreation(
      { owner, purpose: { kind: 'funding', operationId: 'op' } },
      fundingRequest,
    );

    // 1 unlocked coin on the first page, 10 on the second: 1100 >= 600, so no third page.
    expect(jest.mocked(sageRpc.getAssetCoins).mock.calls).toEqual([
      [0, 10],
      [10, 10],
    ]);
    expect(JSON.parse(mockBuildWalletSpend.mock.calls[0][0]).coins).toHaveLength(11);
  });

  it('keeps paging while Rust finds too few standard coins among the listed ones', async () => {
    const page = (start: number) =>
      Array.from({ length: 10 }, (_, i) =>
        walletCoin((start + i).toString(16).padStart(2, '0'), 100n),
      );
    jest
      .mocked(sageRpc.getAssetCoins)
      .mockImplementation(async (offset: number) =>
        offset === 0 ? (page(0) as never) : offset === 10 ? (page(16) as never) : ([] as never),
      );
    // The first page is clawback coins: 1000 mojos listed, none spendable.
    mockSpendableTotal.mockReturnValueOnce('0').mockReturnValueOnce('1000');
    const sage = await connectedSage();
    const provider = sage.getWalletOfferProvider()!;
    const owner = { installationPlayerId: 'p', peerSessionId: 's', providerScope: provider.scope };

    await provider.beginCreation(
      { owner, purpose: { kind: 'funding', operationId: 'op' } },
      fundingRequest,
    );

    expect(jest.mocked(sageRpc.getAssetCoins).mock.calls).toEqual([
      [0, 10],
      [10, 10],
    ]);
    expect(JSON.parse(mockBuildWalletSpend.mock.calls[0][0]).coins).toHaveLength(20);
  });

  it('reserves inputs while Sage asks the user to sign, and releases them if signing fails', async () => {
    jest.mocked(sageRpc.getAssetCoins).mockResolvedValue([walletCoin('bb', 900n)] as never);
    let approve: (signature: string) => void = () => {};
    jest.mocked(sageRpc.signCoinSpends).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          approve = resolve;
        }),
    );
    const sage = await connectedSage();
    const provider = sage.getWalletOfferProvider()!;
    const owner = { installationPlayerId: 'p', peerSessionId: 's', providerScope: provider.scope };
    const operation = { owner, purpose: { kind: 'fee' as const, operationId: 'fee' } };

    const first = provider.beginCreation(operation, feeRequest);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sageRpc.signCoinSpends).toHaveBeenCalledWith(expect.any(Array), {
      releaseQueueOnContextChange: true,
    });
    mockBuildWalletSpend.mockImplementationOnce(() => {
      throw new Error('no coins');
    });
    await provider.beginCreation(operation, feeRequest);
    // The coin awaiting the first signature is not offered to the second spend.
    expect(JSON.parse(mockBuildWalletSpend.mock.calls[1][0]).coins).toEqual([]);
    approve(SIGNATURE);
    await expect(first).resolves.toMatchObject({ kind: 'created-reserved' });

    jest.mocked(sageRpc.getAssetCoins).mockResolvedValue([walletCoin('cc', 900n)] as never);
    jest.mocked(sageRpc.signCoinSpends).mockRejectedValueOnce(new Error('user declined'));
    await expect(provider.beginCreation(operation, feeRequest)).resolves.toMatchObject({
      kind: 'failure',
    });
    await provider.beginCreation(operation, feeRequest);
    expect(JSON.parse(mockBuildWalletSpend.mock.calls.at(-1)![0]).coins).toHaveLength(1);
  });

  it('does not let an overlapping spend list coins before the first reserves them', async () => {
    let listFirst: (coins: never) => void = () => {};
    jest
      .mocked(sageRpc.getAssetCoins)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            listFirst = resolve;
          }),
      )
      .mockResolvedValue([walletCoin('bb', 900n)] as never);
    const sage = await connectedSage();
    const provider = sage.getWalletOfferProvider()!;
    const owner = { installationPlayerId: 'p', peerSessionId: 's', providerScope: provider.scope };
    const operation = { owner, purpose: { kind: 'fee' as const, operationId: 'fee' } };

    const first = provider.beginCreation(operation, feeRequest);
    await new Promise((resolve) => setTimeout(resolve, 0));
    mockBuildWalletSpend
      .mockImplementationOnce(spendFirstOfferedCoin)
      .mockImplementationOnce(() => {
        throw new Error('no coins');
      });
    const second = provider.beginCreation(operation, feeRequest);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The second operation waits until the first has reserved its inputs.
    expect(sageRpc.getAssetCoins).toHaveBeenCalledTimes(1);
    listFirst([walletCoin('bb', 900n)] as never);

    await expect(first).resolves.toMatchObject({ kind: 'created-reserved' });
    await expect(second).resolves.toMatchObject({ kind: 'failure' });
    expect(JSON.parse(mockBuildWalletSpend.mock.calls[1][0]).coins).toEqual([]);
  });

  it('returns Rust amounts above 2^53 exactly in the signed bundle', async () => {
    const amount = 9007199254740993n;
    jest.mocked(sageRpc.getAssetCoins).mockResolvedValue([walletCoin('bb', amount)] as never);
    const sage = await connectedSage();
    const provider = sage.getWalletOfferProvider()!;
    const owner = { installationPlayerId: 'p', peerSessionId: 's', providerScope: provider.scope };
    const operation = { owner, purpose: { kind: 'fee' as const, operationId: 'fee' } };

    const result = await provider.beginCreation(operation, feeRequest);
    if (result.kind !== 'created-reserved' || result.material.kind !== 'bundle') {
      throw new Error(`unexpected ${result.kind}`);
    }
    expect(result.material.bundle.coin_spends[0].coin.amount).toBe(amount);
    expect(jest.mocked(sageRpc.signCoinSpends).mock.calls[0][0][0].coin.amount).toBe(
      amount.toString(),
    );
  });

  it('keeps reserved coins out of later spends until the reservation is cancelled', async () => {
    jest.mocked(sageRpc.getAssetCoins).mockResolvedValue([walletCoin('bb', 900n)] as never);
    const sage = await connectedSage();
    const provider = sage.getWalletOfferProvider()!;
    if (provider.capability !== 'terminal') throw new Error('expected terminal provider');
    const owner = { installationPlayerId: 'p', peerSessionId: 's', providerScope: provider.scope };
    const operation = { owner, purpose: { kind: 'fee' as const, operationId: 'fee' } };

    const first = await provider.beginCreation(operation, feeRequest);
    if (first.kind !== 'created-reserved') throw new Error(`unexpected ${first.kind}`);

    mockBuildWalletSpend.mockImplementation(() => {
      throw new Error('wallet has 0 spendable mojos in standard coins, needs 100');
    });
    await expect(provider.beginCreation(operation, feeRequest)).resolves.toEqual({
      kind: 'failure',
      reason: 'wallet has 0 spendable mojos in standard coins, needs 100',
    });
    expect(JSON.parse(mockBuildWalletSpend.mock.calls[1][0]).coins).toEqual([]);

    await expect(provider.cancel(first.tradeId)).resolves.toEqual({ status: 'cancelled' });
    await expect(provider.cancel(first.tradeId)).resolves.toMatchObject({
      status: 'already-terminal',
    });
    mockBuildWalletSpend.mockImplementation(spendFirstOfferedCoin);
    await expect(provider.beginCreation(operation, feeRequest)).resolves.toMatchObject({
      kind: 'created-reserved',
    });
  });

  it('never reselects a coin it broadcast, even after its reservation is released', async () => {
    jest.mocked(sageRpc.getAssetCoins).mockResolvedValue([walletCoin('bb', 900n)] as never);
    const sage = await connectedSage();
    const provider = sage.getWalletOfferProvider()!;
    if (provider.capability !== 'terminal') throw new Error('expected terminal provider');
    const owner = { installationPlayerId: 'p', peerSessionId: 's', providerScope: provider.scope };
    const operation = { owner, purpose: { kind: 'fee' as const, operationId: 'fee' } };
    const created = await provider.beginCreation(operation, feeRequest);
    if (created.kind !== 'created-reserved') throw new Error(`unexpected ${created.kind}`);

    jest.mocked(sageRpc.sendTransaction).mockResolvedValue({ status: 1n, error: null });
    const fetchMock = mockFetchJson({});
    await expect(
      sage.spend(
        '',
        created.material.kind === 'bundle' ? created.material.bundle : null,
        '',
        'test',
      ),
    ).resolves.toEqual({ status: 'acknowledged', detail: 'SUCCESS' });
    expect(sageRpc.sendTransaction).toHaveBeenCalledWith({
      coin_spends: [
        {
          coin: {
            parent_coin_info: `0x${'bb'.repeat(32)}`,
            puzzle_hash: `0x${WALLET_PH}`,
            amount: '900',
          },
          puzzle_reveal: '0xff02ffff01',
          solution: '0xff80ff8080',
        },
      ],
      aggregated_signature: `0x${SIGNATURE}`,
    });
    expect(fetchMock).not.toHaveBeenCalled();

    await provider.cancel(created.tradeId);
    mockBuildWalletSpend.mockImplementation(() => {
      throw new Error('no coins');
    });
    await provider.beginCreation(operation, feeRequest);
    expect(JSON.parse(mockBuildWalletSpend.mock.calls.at(-1)![0]).coins).toEqual([]);
  });

  it('reports an empty Sage signature and makes the fee input available again', async () => {
    jest.mocked(sageRpc.getAssetCoins).mockResolvedValue([walletCoin('bb', 900n)] as never);
    jest.mocked(sageRpc.signCoinSpends).mockResolvedValueOnce(null);
    const sage = await connectedSage();
    const provider = sage.getWalletOfferProvider()!;
    const owner = { installationPlayerId: 'p', peerSessionId: 's', providerScope: provider.scope };
    const operation = { owner, purpose: { kind: 'fee' as const, operationId: 'fee' } };

    await expect(provider.beginCreation(operation, feeRequest)).resolves.toEqual({
      kind: 'failure',
      reason:
        'Sage could not sign spend: No signature was returned. Approve the signing request in Sage if prompted',
    });
    await expect(provider.beginCreation(operation, feeRequest)).resolves.toMatchObject({
      kind: 'created-reserved',
    });
    expect(JSON.parse(mockBuildWalletSpend.mock.calls[1][0]).coins).toHaveLength(1);
  });

  it('reports a lost WalletConnect signing call as unavailable', async () => {
    jest.mocked(sageRpc.getAssetCoins).mockResolvedValue([walletCoin('bb', 900n)] as never);
    jest
      .mocked(sageRpc.signCoinSpends)
      .mockRejectedValue(new WalletConnectTransportError('relayer closed'));
    const sage = await connectedSage();
    const provider = sage.getWalletOfferProvider()!;
    const owner = { installationPlayerId: 'p', peerSessionId: 's', providerScope: provider.scope };
    await expect(
      provider.beginCreation({ owner, purpose: { kind: 'fee', operationId: 'fee' } }, feeRequest),
    ).resolves.toEqual({
      kind: 'unavailable',
      reason: 'Sage could not sign spend: relayer closed',
    });
  });

  describe('broadcast', () => {
    const bundle = {
      aggregated_signature: '0xc0',
      coin_spends: [
        {
          coin: { parent_coin_info: 'bb'.repeat(32), puzzle_hash: WALLET_PH, amount: 1n },
          puzzle_reveal: '01',
          solution: '80',
        },
      ],
    };

    it('treats a peer mempool failure reported by Sage as final', async () => {
      jest
        .mocked(sageRpc.sendTransaction)
        .mockResolvedValue({ status: 3n, error: 'Err.DOUBLE_SPEND' });
      const fetchMock = mockFetchJson({});
      const sage = await connectedSage();
      await expect(sage.spend('', bundle, '', 'test')).resolves.toEqual({
        status: 'rejected',
        detail: 'Sage sendTransaction rejected: Err.DOUBLE_SPEND',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns the inputs of a rejected broadcast to coin selection', async () => {
      jest
        .mocked(sageRpc.sendTransaction)
        .mockResolvedValue({ status: 3n, error: 'Err.INVALID_FEE_LOW_FEE' });
      jest.mocked(sageRpc.getAssetCoins).mockResolvedValue([walletCoin('bb', 900n)] as never);
      const sage = await connectedSage();
      const provider = sage.getWalletOfferProvider()!;
      if (provider.capability !== 'terminal') throw new Error('expected terminal provider');
      const owner = {
        installationPlayerId: 'p',
        peerSessionId: 's',
        providerScope: provider.scope,
      };
      const operation = { owner, purpose: { kind: 'fee' as const, operationId: 'fee' } };
      const created = await provider.beginCreation(operation, feeRequest);
      if (created.kind !== 'created-reserved' || created.material.kind !== 'bundle') {
        throw new Error('expected a reserved bundle');
      }

      await expect(sage.spend('', created.material.bundle, '', 'test')).resolves.toMatchObject({
        status: 'rejected',
      });
      await provider.cancel(created.tradeId);
      await provider.beginCreation(operation, feeRequest);
      expect(JSON.parse(mockBuildWalletSpend.mock.calls.at(-1)![0]).coins).toHaveLength(1);
    });

    it('acknowledges a bundle the mempool already includes', async () => {
      jest
        .mocked(sageRpc.sendTransaction)
        .mockResolvedValue({ status: 3n, error: 'Err.ALREADY_INCLUDING_TRANSACTION' });
      const sage = await connectedSage();
      await expect(sage.spend('', bundle, '', 'test')).resolves.toMatchObject({
        status: 'acknowledged',
      });
    });

    it('keeps a Sage pending receipt provisional', async () => {
      jest.mocked(sageRpc.sendTransaction).mockResolvedValue({ status: 2n, error: null });
      const sage = await connectedSage();
      await expect(sage.spend('', bundle, '', 'test')).resolves.toEqual({
        status: 'provisional',
        detail: 'PENDING',
      });
    });

    it('keeps a Coinset pending receipt provisional after Sage fallback', async () => {
      jest.mocked(sageRpc.sendTransaction).mockResolvedValue({ status: 3n, error: null });
      mockFetchJson({ success: true, status: 'PENDING' });
      const sage = await connectedSage();
      await expect(sage.spend('', bundle, '', 'test')).resolves.toEqual({
        status: 'provisional',
        detail: 'PENDING',
      });
    });

    it('falls back to Coinset when no Sage peer answered', async () => {
      jest.mocked(sageRpc.sendTransaction).mockResolvedValue({ status: 3n, error: null });
      const fetchMock = mockFetchJson({ success: true, status: 'SUCCESS' });
      const sage = await connectedSage();
      await expect(sage.spend('', bundle, '', 'test')).resolves.toEqual({
        status: 'acknowledged',
        detail: 'SUCCESS',
      });
      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.coinset.org/push_tx',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    it('falls back to Coinset when Sage errors, which can follow a successful broadcast', async () => {
      jest
        .mocked(sageRpc.sendTransaction)
        .mockRejectedValue(new Error('failed to record transaction'));
      mockFetchJson({ success: false, error: 'Err.ALREADY_INCLUDING_TRANSACTION' });
      const sage = await connectedSage();
      await expect(sage.spend('', bundle, '', 'test')).resolves.toMatchObject({
        status: 'acknowledged',
      });
    });

    it('is unavailable when neither Sage nor Coinset can be reached', async () => {
      jest
        .mocked(sageRpc.sendTransaction)
        .mockRejectedValue(new WalletConnectTransportError('relayer closed'));
      global.fetch = jest.fn(async () => {
        throw new TypeError('Failed to fetch');
      }) as unknown as typeof fetch;
      const sage = await connectedSage();
      await expect(sage.spend('', bundle, '', 'test')).resolves.toMatchObject({
        status: 'unavailable',
      });
    });
  });

  it('reports no connection while the Chia reference wallet holds the WalletConnect client', () => {
    const sage = new SageBlockchainInterface();
    expect(sage.isConnected()).toBe(true);
    mockWalletConnectState.getProfile.mockReturnValueOnce('chia-wallet');
    expect(sage.isConnected()).toBe(false);
  });

  it('fails a connect whose session ends before the address resolves', async () => {
    jest.mocked(sageRpc.getAddress).mockImplementationOnce(async () => {
      mockWalletConnectState.getSession.mockReturnValueOnce(undefined as never);
      return { address: encodePuzzleHashToBech32m(CHANGE_PH) };
    });
    const sage = new SageBlockchainInterface();
    const setup = await sage.beginConnect('player');
    expect(setup.skipQr).toBe(true);
    await expect(setup.finalize()).rejects.toThrow(/disconnected before its address resolved/);
    expect(sage.isReadyForPlay()).toBe(false);
    await expect(sage.getAddress()).resolves.toEqual({ puzzleHash: '' });
  });

  it('forgets the resolved address on disconnect', async () => {
    const sage = await connectedSage();
    await expect(sage.getAddress()).resolves.toMatchObject({ puzzleHash: CHANGE_PH });
    await sage.disconnect();
    await expect(sage.getAddress()).resolves.toEqual({ puzzleHash: '' });
  });

  it('reads chain state from coinset.org and treats unknown coins as absent', async () => {
    const sage = await connectedSage();
    mockFetchJson({ success: true, blockchain_state: { peak: { height: 777 } } });
    await expect(sage.getHeightInfo()).resolves.toBe(777n);

    const fetchMock = mockFetchJson({ success: true, coin_records: [] });
    await expect(sage.getCoinRecordsByNames(['55'.repeat(32)])).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.coinset.org/get_coin_records_by_names',
      expect.anything(),
    );
    await expect(sage.getPuzzleAndSolution('66'.repeat(72))).resolves.toBeNull();
  });
});
