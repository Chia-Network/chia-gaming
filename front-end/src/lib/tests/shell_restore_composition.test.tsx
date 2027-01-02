import { initializeAcceptedSessionWasm, realWasm } from './accepted_session.harness';
import { log } from '../../services/log';
import { mockWasmConnection } from './message_protocol.harness';
import 'fake-indexeddb/auto';
import { createApplication } from '../application/Application';
import type { HubEvent } from '../../services/HubConnection';
import { stubApplicationSession } from './session_frontend.harness';

import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import Shell from '../../components/Shell';
import { SESSION_DB_NAME } from '../session/indexedDb';
import { markSavedSession, releaseLeaseIfOwner } from '../session/saveCoordination';
import { _resetPendingWalletConnectWipeForTests } from '../session/saveHardReset';
import * as sessionHost from '../session/sessionHost';
import { storageRepository } from '../session/storageRepository';
import * as wasmInit from '../session/wasmLoader';
import { WalletConnectProposalExpiredError } from '../wallet/WalletConnectClient';
import { BlockchainPoller, TOP_UP_BALANCE_POLL_INTERVAL_MS } from '../wallet/BlockchainPoller';
import { cloudBlockchainInfo } from '../wallet/CloudBlockchainInterface';
import { realBlockchainInfo } from '../wallet/RealBlockchainInterface';
import { calpokerStateCodec } from './game_state_helpers';
import {
  ACTIVE_INSTANCE,
  TERMINAL_INSTANCE,
  activeSave,
  baseSave,
  liveSave,
} from './session_save_envelope.fixtures';

import { expectConsoleError } from '../../../scripts/testSetup';
import { HubConnection } from '../../services/HubConnection';
import {
  PeerSession,
  decodePeerAppMessage,
  decodeReliableFrame,
  encodePeerAppMessage,
} from '../../services/PeerSession';
import {
  INITIAL_CHANNEL_STATUS_MODEL,
  INITIAL_GAME_TERMINAL_MODEL,
  createSessionModel,
} from '../session/model';

jest.mock('../../components/GameSession', () => {
  const actual = jest.requireActual('../../components/GameSession');
  return { ...actual, __esModule: true, default: () => null };
});

let mockHub: {
  emit: (event: HubEvent) => void;
  getPresence: () => import('../hubPresence').HubPresence;
} | null = null;
const mockSetBusy = jest.fn();
const mockSendToPeer = jest.fn((_peerId: string, _frame: Uint8Array) => true);
jest.mock('../../services/HubConnection', () => {
  const actual = jest.requireActual('../../services/HubConnection');
  return {
    ...actual,
    HubConnection: jest.fn((_origin, _sessionId, emit, getPresence) => {
      mockHub = { emit, getPresence };
      return {
        disconnect: jest.fn(),
        setBusy: mockSetBusy,
        getPlayerId: () => 'p_' + '11'.repeat(16),
        sendToPeer: mockSendToPeer,
      };
    }),
  };
});

function storage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, String(value)),
  };
}

function classList() {
  const values = new Set<string>();
  return {
    add: (value: string) => values.add(value),
    contains: (value: string) => values.has(value),
    remove: (value: string) => values.delete(value),
  };
}

async function deleteSessionDatabase(): Promise<void> {
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(SESSION_DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
}

async function flushEffects(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function waitForAutoResume(application: ReturnType<typeof createApplication>): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const { bootState, sessionConfig } = application.snapshot();
    if (bootState.kind === 'ready') return;
    if (bootState.kind === 'autoResuming' && sessionConfig) return;
    await flushEffects();
  }
  throw new Error('Timed out waiting for automatic resume');
}

async function waitForText(renderer: ReactTestRenderer, text: string): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const rendered = renderer.root
      .findAll((node) => typeof node.type === 'string')
      .flatMap((node) => node.children)
      .filter((child): child is string => typeof child === 'string')
      .join('\n');
    if (rendered.includes(text)) return;
    await flushEffects();
  }
  throw new Error(`Timed out waiting for Shell text: ${text}`);
}

describe('Shell production restore composition', () => {
  let renderer: ReactTestRenderer | null = null;
  let requestTrust: jest.Mock;
  let unhandledRejections: unknown[];
  let onUnhandledRejection: (reason: unknown) => void;
  const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
  const originalCancelAnimationFrame = globalThis.cancelAnimationFrame;

  let stop: (() => void) | undefined;
  beforeEach(async () => {
    const session = stubApplicationSession(
      createSessionModel({
        channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Handshaking' } },
        restore: { status: 'restored', error: null },
      }),
    );
    jest.spyOn(sessionHost, 'createSessionController').mockReturnValue(session.controller);
    jest.spyOn(wasmInit, 'ensureWasmLoaded').mockResolvedValue(mockWasmConnection);
    jest.spyOn(sessionHost, 'restoreSession').mockResolvedValue();
    jest
      .spyOn(sessionHost, 'configSessionController')
      .mockImplementation(async (controller) => controller);
    mockHub = null;
    mockSetBusy.mockClear();
    mockSendToPeer.mockClear();
    globalThis.requestAnimationFrame = () => 0;
    globalThis.cancelAnimationFrame = () => {};
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: storage(),
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: storage(),
    });
    requestTrust = jest.fn(() => new Promise<never>(() => {}));
    unhandledRejections = [];
    onUnhandledRejection = (reason) => unhandledRejections.push(reason);
    process.on('unhandledRejection', onUnhandledRejection);
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        __chiaHub: { requestTrust },
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        location: { hostname: 'localhost', reload: jest.fn() },
      },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        body: { style: { cursor: '', userSelect: '' } },
        documentElement: { classList: classList() },
        getElementById: jest.fn(() => null),
      },
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText: jest.fn() } },
    });
    storageRepository._resetForTests();
    _resetPendingWalletConnectWipeForTests();
    await deleteSessionDatabase();

    jest
      .spyOn(realBlockchainInfo, 'beginConnect')
      .mockImplementation(() => new Promise<never>(() => {}));
    jest.spyOn(realBlockchainInfo, 'isConnected').mockReturnValue(false);
    jest.spyOn(realBlockchainInfo, 'isReadyForPlay').mockReturnValue(false);
    jest.spyOn(realBlockchainInfo, 'onConnectionChange').mockReturnValue(() => {});
  });

  afterEach(async () => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
        stop?.();
      });
      renderer = null;
    }
    jest.useRealTimers();
    jest.restoreAllMocks();
    process.off('unhandledRejection', onUnhandledRejection);
    storageRepository._resetForTests();
    _resetPendingWalletConnectWipeForTests();
    await deleteSessionDatabase();
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'navigator');
    globalThis.requestAnimationFrame = originalRequestAnimationFrame;
    globalThis.cancelAnimationFrame = originalCancelAnimationFrame;
  });

  it.each(['advisory', 'proposal'] as const)(
    'waits for a known wallet balance before accepting a session %s',
    async (kind) => {
      requestTrust.mockResolvedValue('trusted');
      jest.mocked(realBlockchainInfo.beginConnect).mockResolvedValue({
        qrUri: '',
        skipQr: true,
        finalize: async () => {},
      });
      jest.mocked(realBlockchainInfo.isConnected).mockReturnValue(true);
      jest.mocked(realBlockchainInfo.isReadyForPlay).mockReturnValue(true);
      jest.replaceProperty(realBlockchainInfo, 'requestGapMs', 0);
      jest.spyOn(realBlockchainInfo, 'getWalletOfferProvider').mockReturnValue({
        capability: 'best-effort',
        scope: { provider: 'walletconnect', fingerprint: '123', chainId: 'chia:mainnet' },
        beginCreation: jest.fn(),
        cancel: jest.fn(),
      });
      jest.spyOn(realBlockchainInfo, 'getHeightInfo').mockResolvedValue(10n);
      const interval = jest.spyOn(BlockchainPoller.prototype, 'setBalanceInterval');
      const balanceInterest = jest.spyOn(BlockchainPoller.prototype, 'startBalanceInterest');
      let resolveBalance!: (balance: bigint) => void;
      jest.spyOn(realBlockchainInfo, 'getBalance').mockReturnValue(
        new Promise((resolve) => {
          resolveBalance = resolve;
        }),
      );
      await storageRepository.claimApplicationState();
      const save = baseSave({
        blockchainType: 'walletconnect',
        hubUrl: 'https://hub.example.test',
        activeTab: 'game',
        channelStatus: { state: 'ResolvedClean' },
        coinsOfInterest: [],
        terminalIStarted: true,
        activeGameIds: [],
        currentHandGameIds: [],
        gameInstances: {},
      });
      await storageRepository.write(storageRepository.patchApplicationState(() => save));
      markSavedSession();
      releaseLeaseIfOwner();
      storageRepository._resetForTests();
      const application = createApplication();
      act(() => {
        renderer = create(React.createElement(Shell, { application }));
        stop = application.start();
      });
      await waitForText(renderer!, 'Clean shutdown successful');
      for (let n = 0; n < 30 && !mockHub; n++) await flushEffects();
      await act(async () => {
        if (kind === 'advisory') {
          mockHub!.emit({
            type: 'advisory-start',
            params: {
              peer_id: '22'.repeat(16),
              peer_alias: 'Clyde',
              my_amount: '1000',
              their_amount: '1000',
            },
          });
        } else {
          const frames: Uint8Array[] = [];
          const peer = new PeerSession('11'.repeat(16), '33'.repeat(16), {
            sendToPeer: (_peerId: string, frame: Uint8Array) => {
              frames.push(frame);
              return true;
            },
          } as unknown as HubConnection);
          peer.sendMessage(
            1,
            encodePeerAppMessage({
              type: 'session_proposal',
              proposer_amount: '1000',
              responder_amount: '1000',
              network: storageRepository.query('network'),
            }),
          );
          mockHub!.emit({
            type: 'peer-message',
            fromId: '22'.repeat(16),
            fromAlias: 'Clyde',
            payload: frames[0],
          });
          peer.destroy();
        }
        expect(mockHub!.getPresence().busy).toBe(true);
        expect(mockSetBusy).toHaveBeenLastCalledWith(expect.objectContaining({ busy: true }));
        await storageRepository.inspect();
      });
      await waitForText(renderer!, 'New Session');
      const presence = {
        busy: true,
        reasons: kind === 'proposal' ? ['restoring', 'starting'] : ['starting'],
      };
      expect(mockHub!.getPresence()).toEqual(presence);
      expect(mockSetBusy).toHaveBeenLastCalledWith(presence);
      expect(application.snapshot().walletView.balance).toBeUndefined();
      await waitForText(renderer!, 'Checking wallet balance');
      expect(interval).toHaveBeenLastCalledWith(TOP_UP_BALANCE_POLL_INTERVAL_MS);
      act(() => balanceInterest.mock.calls.at(-1)![1].onError!(new Error('Wallet unavailable')));
      await waitForText(renderer!, 'Unable to load wallet balance: Wallet unavailable');
      expect(application.snapshot().consentShortfall).toBe(0n);
      expect(interval).toHaveBeenLastCalledWith(TOP_UP_BALANCE_POLL_INTERVAL_MS);
      expect(renderer!.root.findByProps({ children: 'Accept' }).props.disabled).toBe(true);
      await act(async () => {
        await application.dispatch({ type: 'accept-session' });
      });
      expect(application.snapshot().transition).toEqual({ kind: 'idle' });
      expect(renderer!.root.findByProps({ children: 'New Session' })).toBeDefined();
      await act(async () => {
        resolveBalance(1_000_000_000_000n);
      });
      for (let n = 0; n < 30 && application.snapshot().walletView.balance === undefined; n++)
        await flushEffects();
      expect(application.snapshot().walletView.balance).toBe(1_000_000_000_000n);
      expect(application.snapshot().walletView.balanceError).toBeNull();
      expect(renderer!.root.findByProps({ children: 'Accept' }).props.disabled).toBe(false);
    },
  );

  it('routes lazy CLVM diagnostics to a controller created after the application starts', async () => {
    requestTrust.mockResolvedValue('trusted');
    // Install a controller stub at the production creation boundary.
    const session = stubApplicationSession(
      createSessionModel({
        channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Handshaking' } },
        restore: { status: 'restored', error: null },
      }),
    );
    const record = jest.fn(() => true);
    session.controller.recordClvmDiagnostic = record;
    jest.mocked(sessionHost.createSessionController).mockReturnValue(session.controller);
    await storageRepository.claimApplicationState();
    await storageRepository.write(
      storageRepository.patchApplicationState(() =>
        activeSave({
          blockchainType: 'walletconnect',
          hubUrl: 'https://hub.example.test',
          sessionPeerId: 'p_' + '22'.repeat(16),
          gameSessionId: '33'.repeat(16),
        }),
      ),
    );
    markSavedSession();
    releaseLeaseIfOwner();
    storageRepository._resetForTests();
    const application = createApplication();
    act(() => {
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    expect(sessionHost.createSessionController).not.toHaveBeenCalled();
    await waitForAutoResume(application);
    for (let n = 0; n < 10; n++) await flushEffects();
    expect(sessionHost.createSessionController).toHaveBeenCalled();
    await act(async () => log('[clvm-diagnostic token=late-controller] stack'));
    expect(record).toHaveBeenCalledWith(
      expect.stringContaining('[clvm-diagnostic token=late-controller]'),
    );
  });

  it("keeps the saved theme after a reload, and saves only the player's choice", async () => {
    await storageRepository.claimApplicationState();
    await storageRepository.updatePreference({ key: 'theme', value: 'dark' });
    releaseLeaseIfOwner();
    storageRepository._resetForTests();

    const application = createApplication();
    act(() => {
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    await waitForAutoResume(application);
    await flushEffects();

    expect(storageRepository.query('theme')).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    const toggle = renderer!.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'toggle theme',
    );
    act(() => toggle.props.onClick());
    await flushEffects();
    expect(storageRepository.query('theme')).toBe('light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('remembers an automatically connected hub after disconnect', async () => {
    requestTrust.mockResolvedValue('trusted');
    await storageRepository.claimApplicationState();
    await storageRepository.updateCommon({
      preferences: { hubUrl: 'http://localhost:3003' },
    });
    expect(storageRepository.query('lastHubUrl')).toBeUndefined();
    releaseLeaseIfOwner();
    storageRepository._resetForTests();

    const application = createApplication();
    act(() => {
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    for (let n = 0; n < 30 && !mockHub; n++) await flushEffects();
    expect(mockHub).not.toBeNull();

    await act(async () => {
      await application.dispatch({ type: 'hub-disconnect' });
    });
    await flushEffects();

    expect(storageRepository.query('hubUrl')).toBeUndefined();
    expect(storageRepository.query('lastHubUrl')).toBe('http://localhost:3003');
    expect(
      renderer!.root.find((node) => node.type === 'input' && node.props.role === 'combobox').props
        .value,
    ).toBe('http://localhost:3003');
  });

  it.each(
    (['pre-handshake', 'live'] as const).flatMap((phase) =>
      (['proposal-received', 'outbound-reject', 'inbound-reject'] as const).map((disposition) => ({
        phase,
        disposition,
      })),
    ),
  )('finishes auto-resume for $phase / $disposition', async ({ phase, disposition }) => {
    await storageRepository.claimApplicationState();
    const save = (phase === 'live' ? activeSave : baseSave)({
      blockchainType: 'walletconnect',
      hubUrl: 'https://hub.example.test',
      pairingToken: 'saved-pairing',
      gameSessionId: '33'.repeat(16),
      myContribution: '1000',
      theirContribution: '1000',
      perGameAmount: '100',
      iStarted: false,
      transportDisposition: disposition,
      sessionPeerId: 'p_' + '22'.repeat(16),
      opponentAlias: 'Saved peer',
    });
    await storageRepository.write(storageRepository.patchApplicationState(() => save));
    releaseLeaseIfOwner();
    storageRepository._resetForTests();
    const application = createApplication();
    act(() => {
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    for (
      let attempt = 0;
      attempt < 30 && application.snapshot().bootState.kind !== 'ready';
      attempt++
    ) {
      await flushEffects();
    }

    expect(application.snapshot()).toMatchObject({
      bootState: { kind: 'ready' },
      restoreStatus: 'restored',
      sessionConfig: null,
      sessionFrontend: null,
    });
    expect(renderer!.root.findAllByProps({ children: 'Restoring your session…' })).toHaveLength(0);
    expect(renderer!.root.findByProps({ children: 'Connect to Hub' })).toBeDefined();
    if (phase === 'pre-handshake' && disposition === 'proposal-received') {
      expect(renderer!.root.findByProps({ children: 'Saved peer' })).toBeDefined();
      expect(renderer!.root.findByProps({ children: 'Accept' }).props.disabled).toBe(true);
      expect(renderer!.root.findByProps({ children: 'Decline' }).props.disabled).toBeFalsy();
    }
    expect(sessionHost.createSessionController).not.toHaveBeenCalled();
    expect(realBlockchainInfo.beginConnect).toHaveBeenCalledTimes(1);
    expect(unhandledRejections).toEqual([]);
  });

  it('keeps auto-resume pending while an active live session is restoring', async () => {
    const model = createSessionModel({
      channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Handshaking' } },
      restore: { status: 'restoring', error: null },
    });
    const session = stubApplicationSession(model);
    jest.mocked(sessionHost.createSessionController).mockReturnValue(session.controller);
    await storageRepository.claimApplicationState();
    const save = activeSave({
      blockchainType: 'walletconnect',
      hubUrl: 'https://hub.example.test',
      sessionPeerId: 'p_' + '22'.repeat(16),
    });
    await storageRepository.write(storageRepository.patchApplicationState(() => save));
    releaseLeaseIfOwner();
    storageRepository._resetForTests();
    const application = createApplication();
    act(() => {
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    for (let attempt = 0; attempt < 30 && !application.snapshot().sessionConfig; attempt++) {
      await flushEffects();
    }
    expect(application.snapshot()).toMatchObject({
      bootState: { kind: 'autoResuming' },
      restoreStatus: 'restoring',
      sessionConfig: { restoring: true },
    });
    act(() => {
      session.publish({ ...model, restore: { status: 'restored', error: null } });
    });
    expect(application.snapshot()).toMatchObject({
      bootState: { kind: 'ready' },
      restoreStatus: 'restored',
    });
  });

  it('keeps the hub connection opened during auto-resume once the session is revealed', async () => {
    const hubConnection = jest.mocked(HubConnection);
    hubConnection.mockClear();
    mockHub = null;
    requestTrust.mockResolvedValue('trusted');
    const model = createSessionModel({
      channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Handshaking' } },
      restore: { status: 'restoring', error: null },
    });
    const session = stubApplicationSession(model);
    jest.mocked(sessionHost.createSessionController).mockReturnValue(session.controller);
    await storageRepository.claimApplicationState();
    const save = activeSave({
      blockchainType: 'walletconnect',
      hubUrl: 'https://hub.example.test',
      sessionPeerId: 'p_' + '22'.repeat(16),
    });
    await storageRepository.write(storageRepository.patchApplicationState(() => save));
    releaseLeaseIfOwner();
    storageRepository._resetForTests();
    const application = createApplication();
    act(() => {
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    for (
      let attempt = 0;
      attempt < 30 && (!application.snapshot().sessionConfig || !mockHub);
      attempt++
    ) {
      await flushEffects();
    }
    expect(application.snapshot().bootState).toEqual({ kind: 'autoResuming' });
    expect(hubConnection).toHaveBeenCalledTimes(1);

    act(() => {
      session.publish({ ...model, restore: { status: 'restored', error: null } });
    });
    // Any later publication must not restart the hub lifecycle.
    await act(async () => {
      await application.dispatch({ type: 'theme', theme: 'dark' });
    });
    for (let n = 0; n < 5; n++) await flushEffects();

    expect(application.snapshot().bootState).toEqual({ kind: 'ready' });
    expect(hubConnection).toHaveBeenCalledTimes(1);
    expect(hubConnection.mock.results[0].value.disconnect).not.toHaveBeenCalled();
  });

  it('shows the finished-session save warning while the Hub tab is active', () => {
    const application = createApplication();
    jest.spyOn(application, 'snapshot').mockReturnValue({
      ...application.snapshot(),
      bootState: { kind: 'ready' },
      activeTab: 'hub',
      terminalPresentation: {
        model: createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedClean' } },
        }),
        iStarted: true,
        saveFailed: true,
      },
    });

    act(() => {
      renderer = create(React.createElement(Shell, { application }));
    });

    const warning = renderer!.root.find(
      (node) =>
        node.props.role === 'alert' &&
        typeof node.props.children === 'string' &&
        node.props.children.startsWith('We couldn’t save the finished session.'),
    );
    const gamePanel = renderer!.root.findByProps({ id: 'panel-game' });
    expect(gamePanel.props.style.visibility).toBe('hidden');
    expect(gamePanel.findAllByProps({ role: 'alert' })).not.toContain(warning);
  });

  it.each([
    { saveFailed: true, expectedTab: 'game' },
    { saveFailed: false, expectedTab: 'hub' },
  ] as const)(
    'selects $expectedTab after a clean finish (save failed: $saveFailed)',
    async ({ saveFailed, expectedTab }) => {
      const save = activeSave({ activeTab: 'game', channelStatus: { state: 'Active' } });
      const liveModel = createSessionModel({
        channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Active' } },
        restore: { status: 'restored', error: null },
      });
      const terminalModel = createSessionModel({
        channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedClean' } },
        restore: liveModel.restore,
      });
      const session = stubApplicationSession(liveModel);
      session.controller.getWalletProviderScope = () => save.walletContext!;
      session.controller.quiesceAndSealForTerminalFinalization = async () => ({
        model: terminalModel,
        coinsOfInterest: [],
      });
      jest.mocked(sessionHost.createSessionController).mockReturnValue(session.controller);
      await storageRepository.claimApplicationState();
      await storageRepository.write(storageRepository.patchApplicationState(() => save));
      markSavedSession();
      releaseLeaseIfOwner();
      storageRepository._resetForTests();

      const application = createApplication();
      act(() => {
        renderer = create(React.createElement(Shell, { application }));
        stop = application.start();
      });
      await waitForAutoResume(application);
      expect(application.snapshot().sessionPhase).toBe('off-chain');

      const write = storageRepository.write.bind(storageRepository);
      jest.spyOn(storageRepository, 'write').mockImplementation(async (snapshot) => {
        if (saveFailed && snapshot.session?.phase === 'terminal') {
          throw new Error('Terminal save failed');
        }
        await write(snapshot);
      });
      act(() => session.publish(terminalModel, 'resolved'));
      await waitForText(renderer!, 'Clean shutdown successful');

      expect(application.snapshot().terminalFinalizationBlocker).toBeNull();
      expect(application.snapshot().sessionPhase).toBe('resolved');
      expect(application.snapshot().terminalPresentation?.saveFailed).toBe(saveFailed);
      expect(application.snapshot().activeTab).toBe(expectedTab);
    },
  );

  it('can select another Cloud vault after reloading a resolved channel', async () => {
    const first = { id: 'first', name: 'First vault', address: null };
    const second = { id: 'second', name: 'Second vault', address: null };
    jest.spyOn(cloudBlockchainInfo, 'beginConnect').mockResolvedValue({
      qrUri: '',
      skipQr: true,
      finalize: async () => {},
    });
    jest.spyOn(cloudBlockchainInfo, 'listWallets').mockResolvedValue([first, second]);
    const identity = jest.spyOn(cloudBlockchainInfo, 'getWalletIdentity').mockReturnValue(first);
    const select = jest.spyOn(cloudBlockchainInfo, 'selectWallet').mockImplementation(async () => {
      identity.mockReturnValue(second);
    });

    await storageRepository.claimApplicationState();
    const save = baseSave({
      blockchainType: 'cloud',
      channelStatus: { state: 'ResolvedClean' },
      coinsOfInterest: [],
      terminalIStarted: true,
    });
    await storageRepository.write(storageRepository.patchApplicationState(() => save));
    markSavedSession();
    releaseLeaseIfOwner();
    storageRepository._resetForTests();

    const application = createApplication();
    act(() => {
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    await waitForText(renderer!, 'Clean shutdown successful');
    expect(application.snapshot().walletView.walletIdentity).toEqual(first);
    expect(application.snapshot().walletSwitchAllowed).toBe(true);
    await act(async () => {
      await application.dispatch({ type: 'wallet-switch', walletId: second.id });
    });
    expect(select).toHaveBeenCalledTimes(1);
    expect(application.snapshot().walletView.walletIdentity).toEqual(second);
    expect(storageRepository.loadState().session?.phase).toBe('terminal');
  });

  it.each([false, true])(
    'preserves the saved tab after restoring a cleanly closed channel with live save=%s',
    async (live) => {
      await storageRepository.claimApplicationState();
      const fields = {
        activeTab: 'history',
        channelStatus: { state: 'ResolvedClean' as const },
      };
      const save = live
        ? liveSave(fields)
        : baseSave({ ...fields, coinsOfInterest: [], terminalIStarted: true });
      await storageRepository.write(storageRepository.patchApplicationState(() => save));
      markSavedSession();
      releaseLeaseIfOwner();
      storageRepository._resetForTests();

      const application = createApplication();
      act(() => {
        renderer = create(React.createElement(Shell, { application }));
        stop = application.start();
      });
      await waitForAutoResume(application);

      expect(application.snapshot().activeTab).toBe('history');
      expect(storageRepository.query('activeTab')).toBe('history');
      if (live) expect(application.snapshot().sessionConfig?.restoring).toBe(true);
      else expect(application.snapshot().sessionPhase).toBe('resolved');
    },
  );

  it('presents locally restored game state while wallet and hub promises stay unresolved', async () => {
    await storageRepository.claimApplicationState();
    const save = baseSave({
      blockchainType: 'walletconnect',
      hubUrl: 'https://hub.example.test',
      activeTab: 'game',
      channelStatus: { state: 'ResolvedClean' },
      coinsOfInterest: [],
      terminalIStarted: true,
      activeGameIds: [],
      currentHandGameIds: ['game-1'],
      currentHandOrigin: 'local',
      lastDisplayedGameId: 'game-1',
      activeGameType: 'calpoker',
      gameInstances: { 'game-1': TERMINAL_INSTANCE },
      handState: calpokerStateCodec.encode({
        perPlayerStake: 20n,
        playerHand: [],
        opponentHand: [],
        moveNumber: 0n,
        isPlayerTurn: true,
        iStarted: false,
        settlementOutcome: null,
      }),
    });
    await storageRepository.write(storageRepository.patchApplicationState(() => save));
    markSavedSession();
    releaseLeaseIfOwner();
    storageRepository._resetForTests();

    act(() => {
      const application = createApplication();
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    expect(renderer!.root.findByProps({ children: 'Loading Chia Gaming…' })).toBeDefined();

    await waitForText(renderer!, 'Clean shutdown successful');

    expect(
      renderer!.root.findByProps({ 'data-testid': 'finished-session-game-view' }),
    ).toBeDefined();
    expect(renderer!.root.findByProps({ 'aria-label': 'Wallet, connecting' })).toBeDefined();
    expect(renderer!.root.findByProps({ 'aria-label': 'Hub, disconnected' })).toBeDefined();
    expect(renderer!.root.findByProps({ children: 'Preparing connection…' })).toBeDefined();
    expect(renderer!.root.findAllByProps({ children: 'Setting up connection.' })).toHaveLength(0);
    expect(renderer!.root.findByProps({ children: 'Connect to Hub' })).toBeDefined();
    expect(renderer!.root.findByProps({ children: 'Done' }).props.disabled).toBe(true);
    expect(realBlockchainInfo.beginConnect).toHaveBeenCalledTimes(1);
    expect(requestTrust).toHaveBeenCalledWith('https://hub.example.test');
    await flushEffects();
    expect(unhandledRejections).toEqual([]);
  });

  it('keeps a failed live restore retired across later application publications', async () => {
    jest.mocked(sessionHost.createSessionController).mockRestore();
    const createController = jest.spyOn(sessionHost, 'createSessionController');
    jest.mocked(wasmInit.ensureWasmLoaded).mockResolvedValue({} as typeof mockWasmConnection);
    const restore = jest
      .mocked(sessionHost.restoreSession)
      .mockRejectedValueOnce(new Error('saved cradle cannot be decoded'))
      .mockImplementation(() => new Promise<never>(() => {}));
    requestTrust.mockResolvedValue('trusted');
    await storageRepository.claimApplicationState();
    const save = activeSave({
      blockchainType: 'walletconnect',
      hubUrl: 'https://hub.example.test',
      sessionPeerId: 'p_' + '22'.repeat(16),
      gameSessionId: '33'.repeat(16),
    });
    await storageRepository.write(storageRepository.patchApplicationState(() => save));
    markSavedSession();
    releaseLeaseIfOwner();
    storageRepository._resetForTests();
    expectConsoleError('[sessionController] restoreSession error:');
    const application = createApplication();
    act(() => {
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    for (let n = 0; n < 10; n++) await flushEffects();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(createController).toHaveBeenCalledTimes(1);
    await waitForText(renderer!, 'Restore failed');
    expect(application.snapshot()).toMatchObject({
      restoreStatus: 'failed',
      restoreError: 'saved cradle cannot be decoded',
      sessionFrontend: null,
    });
    await act(async () => {
      await application.dispatch({ type: 'theme', theme: 'dark' });
      await application.dispatch({ type: 'fee', fee: 7n });
      mockHub!.emit({ type: 'registered', playerId: 'p_' + '11'.repeat(16) });
      await application.dispatch({ type: 'wallet-cancel' });
      await storageRepository.checkpointDomainMutations();
    });
    await flushEffects();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(createController).toHaveBeenCalledTimes(1);
    expect(storageRepository.loadState().session).toEqual(save.session);
    expect(unhandledRejections).toEqual([]);
  });

  it('shows a preparing message instead of approval guidance before the QR code exists', async () => {
    const application = createApplication();
    act(() => {
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    await waitForText(renderer!, 'Link Wallet');
    await act(async () => {
      void application.dispatch({ type: 'wallet-connect', wallet: 'walletconnect', fresh: true });
      await Promise.resolve();
    });
    await waitForText(renderer!, 'Preparing connection…');
    expect(renderer!.root.findAllByProps({ children: 'Setting up connection.' })).toHaveLength(0);
    expect(
      renderer!.root.findAllByProps({
        children: 'You may have to approve some operations in your wallet.',
      }),
    ).toHaveLength(0);
    expect(renderer!.root.findByProps({ children: 'Cancel' })).toBeDefined();
  });

  it('replaces an expired QR with a refresh action that starts a fresh pairing', async () => {
    let expire!: (error: Error) => void;
    const pending = new Promise<void>((_resolve, reject) => {
      expire = reject;
    });
    const begin = jest
      .mocked(realBlockchainInfo.beginConnect)
      .mockResolvedValueOnce({ qrUri: 'wc:old', finalize: () => pending })
      .mockResolvedValueOnce({ qrUri: 'wc:new', finalize: () => new Promise(() => {}) });
    const application = createApplication();
    act(() => {
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    await waitForText(renderer!, 'Link Wallet');
    let connecting!: Promise<void>;
    await act(async () => {
      connecting = application.dispatch({
        type: 'wallet-connect',
        wallet: 'walletconnect',
        fresh: true,
      });
    });
    await waitForText(renderer!, 'Connecting wallet…');
    await act(async () => {
      expire(new WalletConnectProposalExpiredError());
      await connecting;
    });
    await waitForText(renderer!, 'QR code expired');
    expect(renderer!.root.findAllByProps({ value: 'wc:old' })).toHaveLength(0);
    await act(async () => {
      renderer!.root.findByProps({ children: 'Generate new QR code' }).props.onClick();
    });
    await waitForText(renderer!, 'Connecting wallet…');
    expect(begin.mock.calls.at(-1)?.[1]).toBe(true);
    expect(
      renderer!.root.findAll((node) => node.type === 'textarea' && node.props.value === 'wc:new'),
    ).toHaveLength(1);
    expect(renderer!.root.findAllByProps({ children: 'QR code expired' })).toHaveLength(0);
    await act(async () => {
      await application.dispatch({ type: 'wallet-cancel' });
    });
    await waitForText(renderer!, 'Link Wallet');
  });

  const feeInput = () =>
    renderer!.root.find((node) => node.type === 'input' && node.props.inputMode === 'decimal');
  const setFeeButton = () =>
    renderer!.root.find((node) => node.type === 'button' && node.props.children === 'Set fee');
  const typeFee = (value: string) => act(() => feeInput().props.onChange({ target: { value } }));

  const feeKey = (key: string) => act(() => feeInput().props.onKeyDown({ key, nativeEvent: {} }));

  async function restoreWallet(defaultFee = 500_000_000n) {
    jest.mocked(realBlockchainInfo.beginConnect).mockResolvedValue({
      qrUri: '',
      skipQr: true,
      finalize: async () => {},
    });
    jest.mocked(realBlockchainInfo.isConnected).mockReturnValue(true);
    jest.spyOn(realBlockchainInfo, 'getHeightInfo').mockReturnValue(new Promise(() => {}));
    jest.spyOn(realBlockchainInfo, 'getBalance').mockReturnValue(new Promise(() => {}));
    const interest = jest.spyOn(BlockchainPoller.prototype, 'startBalanceInterest');
    await storageRepository.claimApplicationState();
    const save = baseSave({ blockchainType: 'walletconnect', defaultFee });
    await storageRepository.write(storageRepository.patchApplicationState(() => save));
    markSavedSession();
    releaseLeaseIfOwner();
    storageRepository._resetForTests();
    const application = createApplication();
    act(() => {
      renderer = create(<Shell application={application} />);
      stop = application.start();
    });
    await waitForText(renderer!, 'Connected');
    return { application, poll: interest.mock.calls.at(-1)![1] };
  }

  it('shows the restored fee and lets the player reset it directly to the default', async () => {
    await restoreWallet(20_000_000_000n);
    expect(storageRepository.query('defaultFee')).toBe(20_000_000_000n);
    expect(feeInput().props.value).toBe('0.02');
    typeFee('0.0005');
    feeKey('Enter');
    expect(storageRepository.query('defaultFee')).toBe(500_000_000n);
    expect(feeInput().props.value).toBe('0.0005');
    // The saved amount in other words needs no Set; Enter tidies the text.
    typeFee('0.00050');
    expect(renderer!.root.findAll((node) => node.props.children === 'Set fee')).toHaveLength(0);
    feeKey('Enter');
    expect(feeInput().props.value).toBe('0.0005');
  });

  it('does not ask an empty wallet to confirm a fee up to the default', async () => {
    const { poll } = await restoreWallet();
    act(() => poll.onBalance(0n));
    typeFee('0.0004');
    expect(renderer!.root.findAllByProps({ 'data-slot': 'amount-warning' })).toHaveLength(0);
    feeKey('Enter');
    expect(storageRepository.query('defaultFee')).toBe(400_000_000n);
    typeFee('0.0005');
    expect(setFeeButton().props.disabled).toBe(false);
    typeFee('0.011');
    expect(setFeeButton().props.disabled).toBe(true);
    await waitForText(renderer!, 'more than 0.01');
  });

  it('redisplays a cleared fee as zero after Enter', async () => {
    await restoreWallet();
    typeFee('');
    feeKey('Enter');
    expect(storageRepository.query('defaultFee')).toBe(0n);
    expect(feeInput().props.value).toBe('0');
  });

  it('keeps the share warning through a balance poll error and checks Enter', async () => {
    const { poll } = await restoreWallet();
    act(() => poll.onBalance(10_000_000_000n));
    typeFee('0.001');
    expect(setFeeButton().props.disabled).toBe(false);
    typeFee('0.002');
    expect(setFeeButton().props.disabled).toBe(true);
    await waitForText(renderer!, '10%');
    act(() => poll.onError!(new Error('offline')));
    feeKey('Enter');
    expect(storageRepository.query('defaultFee')).toBe(500_000_000n);
    expect(setFeeButton().props.disabled).toBe(true);
    act(() => renderer!.root.findByProps({ 'data-slot': 'checkbox' }).props.onCheckedChange(true));
    feeKey('Escape');
    expect(feeInput().props.value).toBe('0.0005');
    typeFee('0.002');
    expect(setFeeButton().props.disabled).toBe(true);
    act(() => poll.onBalance(100_000_000_000n));
    expect(setFeeButton().props.disabled).toBe(false);
    feeKey('Enter');
    expect(storageRepository.query('defaultFee')).toBe(2_000_000_000n);
    act(() => poll.onBalance(10_000_000_000n));
    await waitForText(renderer!, '10%');
    expect(renderer!.root.findAllByProps({ 'data-slot': 'checkbox' })).toHaveLength(0);
  });

  it('keeps wallet setup visibly pending after pairing until approvals finish', async () => {
    let paired!: () => void;
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    jest.mocked(realBlockchainInfo.beginConnect).mockResolvedValue({
      qrUri: 'wc:test-pairing',
      finalize: (_values, onPaired) => {
        paired = onPaired!;
        return pending;
      },
    });
    jest.spyOn(realBlockchainInfo, 'getHeightInfo').mockReturnValue(new Promise(() => {}));
    jest.spyOn(realBlockchainInfo, 'getBalance').mockReturnValue(new Promise(() => {}));
    const application = createApplication();
    act(() => {
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    await waitForText(renderer!, 'Link Wallet');
    let connecting!: Promise<void>;
    await act(async () => {
      connecting = application.dispatch({
        type: 'wallet-connect',
        wallet: 'walletconnect',
        fresh: true,
      });
      await Promise.resolve();
    });
    await waitForText(renderer!, 'Connecting wallet…');
    expect(renderer!.root.findByProps({ 'aria-label': 'Wallet, connecting' })).toBeDefined();
    expect(renderer!.root.findAllByProps({ children: 'Link Wallet' })).toHaveLength(0);
    typeFee('0.0003');
    act(() => {
      paired();
    });
    await waitForText(renderer!, 'Setting up connection.');
    expect(renderer!.root.findAllByProps({ children: 'Connecting wallet…' })).toHaveLength(0);
    expect(renderer!.root.findByProps({ 'aria-label': 'Wallet, connecting' })).toBeDefined();
    expect(renderer!.root.findAllByProps({ children: 'Link Wallet' })).toHaveLength(0);
    await act(async () => {
      finish();
      await connecting;
      await storageRepository.checkpointDomainMutations();
    });
    expect(renderer!.root.findByProps({ 'aria-label': 'Wallet, connected' })).toBeDefined();
    expect(feeInput().props.value).toBe('0.0003');
    expect(storageRepository.query('defaultFee')).toBe(500_000_000n);
  });

  it.each([
    { state: 'ResolvedUnrolled', restored: false },
    { state: 'ResolvedStale', restored: false },
    { state: 'ResolvedUnrolled', restored: true },
    { state: 'ResolvedStale', restored: true },
  ] as const)(
    'matures abandonment while the game payout is pending in $state (restored=$restored)',
    async ({ state, restored }) => {
      const initialState = restored ? state : 'Active';
      const pendingPayout = {
        ...ACTIVE_INSTANCE,
        presentation: 'finishing-spending' as const,
        terminal: INITIAL_GAME_TERMINAL_MODEL,
      };
      const model = createSessionModel({
        channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: initialState } },
        restore: { status: 'restored', error: null },
        game: {
          activeIds: ['game-1'],
          currentHandIds: ['game-1'],
          currentHandOrigin: 'local',
          instances: { 'game-1': pendingPayout },
        },
      });
      const session = stubApplicationSession(model);
      session.controller.abandon = jest.fn();
      jest.mocked(sessionHost.createSessionController).mockReturnValue(session.controller);
      await storageRepository.claimApplicationState();
      const save = activeSave({
        blockchainType: 'walletconnect',
        hubUrl: 'https://hub.example.test',
        activeTab: 'game',
        sessionPeerId: 'p_' + '22'.repeat(16),
        channelStatus: { state: initialState },
        gameInstances: { 'game-1': pendingPayout },
        waitingStateEnteredAt: restored ? BigInt(Date.now()) - 120_000n : null,
      });
      await storageRepository.write(storageRepository.patchApplicationState(() => save));
      markSavedSession();
      releaseLeaseIfOwner();
      storageRepository._resetForTests();
      const application = createApplication();
      act(() => {
        renderer = create(React.createElement(Shell, { application }));
        stop = application.start();
      });
      await waitForAutoResume(application);

      expect(storageRepository.getPlayerId()).toBe(save.identity.playerId);
      expect(jest.mocked(sessionHost.createSessionController).mock.calls.at(-1)?.[2]).toBe(
        save.identity.playerId,
      );
      expect(jest.mocked(realBlockchainInfo.beginConnect).mock.calls.at(-1)?.[0]).toBe(
        save.identity.playerId,
      );

      if (!restored) {
        jest.useFakeTimers();
        act(() => {
          session.publish({
            ...model,
            channel: { ...model.channel, status: { ...model.channel.status, state: 'Unrolling' } },
          });
          session.publish({
            ...model,
            channel: { ...model.channel, status: { ...model.channel.status, state } },
          });
        });
        act(() => jest.advanceTimersByTime(119_999));
        expect(renderer!.root.findByProps({ children: 'Waiting' }).props.disabled).toBe(true);
        act(() => jest.advanceTimersByTime(1));
      }

      const abandon = renderer!.root.findByProps({ children: 'Abandon' });
      expect(abandon.props.disabled).toBe(false);
      act(() => abandon.props.onClick());
      expect(renderer!.root.findByProps({ children: 'Abandon session?' })).toBeDefined();
      expect(session.controller.abandon).not.toHaveBeenCalled();
      act(() => {
        const buttons = renderer!.root.findAll(
          (node) => node.type === 'button' && node.props.children === 'Abandon',
        );
        buttons[buttons.length - 1].props.onClick();
      });
      expect(session.controller.abandon).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { peerId: undefined, ready: true, busy: false, presence: { busy: false } },
    {
      peerId: 'p_' + '22'.repeat(16),
      ready: true,
      busy: true,
      presence: { busy: true, reasons: ['restoring', 'starting'] },
    },
    {
      peerId: undefined,
      ready: false,
      busy: true,
      presence: { busy: true, reasons: ['blockchain-not-ready'] },
    },
  ])(
    'reports restored consent presence peer=$peerId ready=$ready busy=$busy',
    async ({ peerId, ready, presence }) => {
      requestTrust.mockResolvedValue('trusted');
      jest.mocked(realBlockchainInfo.beginConnect).mockResolvedValue({
        qrUri: '',
        skipQr: true,
        finalize: async () => {},
      });
      jest.mocked(realBlockchainInfo.isConnected).mockReturnValue(true);
      jest.mocked(realBlockchainInfo.isReadyForPlay).mockReturnValue(ready);
      jest
        .spyOn(realBlockchainInfo, 'getHeightInfo')
        .mockImplementation(() => new Promise<never>(() => {}));
      jest
        .spyOn(realBlockchainInfo, 'getBalance')
        .mockImplementation(() => new Promise<never>(() => {}));
      await storageRepository.claimApplicationState();
      const save = baseSave({
        blockchainType: 'walletconnect',
        hubUrl: 'https://hub.example.test',
        pairingToken: 'cancelled-pairing',
        gameSessionId: '33'.repeat(16),
        myContribution: '1000',
        theirContribution: '1000',
        perGameAmount: '100',
        iStarted: false,
        transportDisposition: 'proposal-received',
        sessionPeerId: peerId,
      });
      await storageRepository.write(storageRepository.patchApplicationState(() => save));
      markSavedSession();
      releaseLeaseIfOwner();
      storageRepository._resetForTests();
      act(() => {
        const application = createApplication();
        renderer = create(React.createElement(Shell, { application }));
        stop = application.start();
      });
      for (let n = 0; n < 30 && !mockHub; n++) await flushEffects();
      await flushEffects();
      expect(mockHub).not.toBeNull();
      expect(mockHub!.getPresence()).toEqual(presence);
      mockSetBusy.mockClear();
      act(() => {
        mockHub!.emit({ type: 'registered', playerId: 'p_' + '11'.repeat(16) });
      });
      expect(mockSetBusy).toHaveBeenLastCalledWith(presence);
    },
  );

  it('keeps automatic wallet recovery quiet and makes terminal connection loss actionable', async () => {
    requestTrust.mockResolvedValue('trusted');
    jest.mocked(realBlockchainInfo.beginConnect).mockResolvedValue({
      qrUri: '',
      skipQr: true,
      finalize: async () => {},
    });
    jest.mocked(realBlockchainInfo.isConnected).mockReturnValue(true);
    jest.mocked(realBlockchainInfo.isReadyForPlay).mockReturnValue(true);
    jest
      .spyOn(realBlockchainInfo, 'getHeightInfo')
      .mockImplementation(() => new Promise<never>(() => {}));
    jest
      .spyOn(realBlockchainInfo, 'getBalance')
      .mockImplementation(() => new Promise<never>(() => {}));
    let connectionChanged!: (connected: boolean, recovering?: boolean) => void;
    jest.mocked(realBlockchainInfo.onConnectionChange).mockImplementation((cb) => {
      connectionChanged = cb;
      return () => {};
    });
    await storageRepository.claimApplicationState();
    const save = baseSave({
      blockchainType: 'walletconnect',
      hubUrl: 'https://hub.example.test',
      pairingToken: 'cancelled-pairing',
      gameSessionId: '33'.repeat(16),
      myContribution: '1000',
      theirContribution: '1000',
      perGameAmount: '100',
      iStarted: false,
      transportDisposition: 'proposal-received',
      sessionPeerId: 'p_' + '22'.repeat(16),
    });
    await storageRepository.write(storageRepository.patchApplicationState(() => save));
    markSavedSession();
    releaseLeaseIfOwner();
    storageRepository._resetForTests();
    act(() => {
      const application = createApplication();
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    for (let n = 0; n < 30 && !mockHub; n++) await flushEffects();
    await flushEffects();
    const walletTab = () => renderer!.root.findByProps({ 'aria-label': 'Wallet, connected' });
    const selectTab = (id: string) =>
      renderer!.root
        .findAll(
          (node) =>
            node.props['data-slot'] === 'tabs' && typeof node.props.onValueChange === 'function',
        )[0]
        .props.onValueChange(id);
    expect(walletTab()).toBeDefined();
    act(() => connectionChanged(false, true));
    expect(walletTab()).toBeDefined();
    expect(storageRepository.query('walletAlert')).toBe(false);
    expect(mockSetBusy).toHaveBeenLastCalledWith(expect.objectContaining({ busy: true }));
    expect(walletTab()).toBeDefined();
    act(() => selectTab('wallet'));
    await waitForText(renderer!, 'Connected');
    // Total fees are preferences, not a fixed network admission threshold.
    // In particular, a nonzero amount below the default is still valid input.
    expect(feeInput().props.value).toBe('0.0005');
    for (const [fee, feeText] of [
      [1n, '0.000000000001'],
      [100_000_000n, '0.0001'],
      [0n, '0'],
    ] as const) {
      typeFee('-1');
      expect(setFeeButton().props.disabled).toBe(true);
      typeFee(feeText);
      expect(setFeeButton().props.disabled).toBe(false);
      await act(async () => setFeeButton().props.onClick());
      expect(storageRepository.query('defaultFee')).toBe(fee);
    }
    // A fee above 0.01 XCH needs explicit confirmation before it is saved.
    // Cancelling forgets the confirmation.
    const tickConfirmation = () =>
      act(() =>
        renderer!.root
          .find((node) => node.props['data-slot'] === 'checkbox')
          .props.onCheckedChange(true),
      );
    typeFee('0.02');
    tickConfirmation();
    expect(setFeeButton().props.disabled).toBe(false);
    act(() =>
      renderer!.root
        .find((node) => node.type === 'button' && node.props.children === 'Cancel')
        .props.onClick(),
    );
    typeFee('0.02');
    expect(renderer!.root.findAllByProps({ 'data-slot': 'amount-warning' })).toHaveLength(1);
    expect(setFeeButton().props.disabled).toBe(true);
    tickConfirmation();
    expect(setFeeButton().props.disabled).toBe(false);
    await act(async () => setFeeButton().props.onClick());
    expect(storageRepository.query('defaultFee')).toBe(20_000_000_000n);
    expect(renderer!.root.findAllByProps({ children: 'Reconnect' })).toHaveLength(0);
    act(() => connectionChanged(true, false));
    expect(walletTab()).toBeDefined();
    expect(storageRepository.query('walletAlert')).toBe(false);
    // Failure of automatic recovery, including session deletion, is actionable.
    expect(renderer!.root.findByProps({ 'aria-label': 'Hub, disconnected' })).toBeDefined();
    act(() => selectTab('hub'));
    act(() => connectionChanged(false, true));
    act(() => connectionChanged(false, false));
    expect(storageRepository.query('walletAlert')).toBe(true);
    expect(renderer!.root.findByProps({ 'aria-label': 'Wallet, disconnected' })).toBeDefined();
    act(() => selectTab('wallet'));
    await waitForText(renderer!, 'Connection was lost');
    expect(renderer!.root.findAllByProps({ children: 'Reconnect' }).length).toBeGreaterThan(0);
  });

  it('replaces Handshaking with a setup failure when the peer fails before our offer', async () => {
    initializeAcceptedSessionWasm();
    jest.mocked(sessionHost.createSessionController).mockRestore();
    jest.mocked(sessionHost.configSessionController).mockRestore();
    jest.mocked(wasmInit.ensureWasmLoaded).mockResolvedValue(realWasm);
    requestTrust.mockResolvedValue('trusted');
    jest.mocked(realBlockchainInfo.beginConnect).mockResolvedValue({
      qrUri: '',
      skipQr: true,
      finalize: async () => {},
    });
    jest.mocked(realBlockchainInfo.isConnected).mockReturnValue(true);
    jest.mocked(realBlockchainInfo.isReadyForPlay).mockReturnValue(true);
    jest.replaceProperty(realBlockchainInfo, 'requestGapMs', 0);
    jest.spyOn(realBlockchainInfo, 'getAddress').mockResolvedValue({ puzzleHash: '05'.repeat(32) });
    jest.spyOn(realBlockchainInfo, 'getHeightInfo').mockResolvedValue(10n);
    jest.spyOn(realBlockchainInfo, 'getBalance').mockResolvedValue(1_000_000_000n);
    await storageRepository.claimApplicationState();
    const peerId = 'p_' + '22'.repeat(16);
    const gameSessionId = '33'.repeat(16);
    const save = baseSave({
      blockchainType: 'walletconnect',
      hubUrl: 'https://hub.example.test',
      activeTab: 'game',
      pairingToken: 'pre-offer-handshake',
      gameSessionId,
      sessionPeerId: peerId,
      myContribution: '1000',
      theirContribution: '1000',
      perGameAmount: '100',
      iStarted: true,
      transportDisposition: 'active',
    });
    await storageRepository.write(storageRepository.patchApplicationState(() => save));
    markSavedSession();
    releaseLeaseIfOwner();
    storageRepository._resetForTests();
    act(() => {
      const application = createApplication();
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    await waitForText(renderer!, 'Handshaking');
    act(() => mockHub!.emit({ type: 'registered', playerId: 'p_' + '11'.repeat(16) }));
    const remote = new PeerSession(peerId, gameSessionId, {
      sendToPeer: (_peerId, payload) => {
        mockHub!.emit({ type: 'peer-message', fromId: peerId, fromAlias: 'Clyde', payload });
        return true;
      },
    });
    await act(async () => {
      remote.sendMessage(1, encodePeerAppMessage({ type: 'session_reject', phase: 'handshake' }));
      remote.destroy();
    });
    await waitForText(renderer!, 'Session setup failed');
    expect(renderer!.root.findAllByProps({ children: 'Handshaking' })).toHaveLength(0);
    expect(storageRepository.loadState().session).toBeNull();
    expect(mockSetBusy).toHaveBeenLastCalledWith({ busy: false });
    act(() => renderer!.root.findByProps({ children: 'OK' }).props.onClick());
    expect(renderer!.root.findAllByProps({ children: 'Session setup failed' })).toHaveLength(0);
    await waitForText(renderer!, 'No Session');
  });

  it('lets a restored handshake be cancelled when its peer remains unavailable', async () => {
    requestTrust.mockResolvedValue('trusted');
    jest.mocked(realBlockchainInfo.beginConnect).mockResolvedValue({
      qrUri: '',
      skipQr: true,
      finalize: async () => {},
    });
    jest.mocked(realBlockchainInfo.isConnected).mockReturnValue(true);
    jest.mocked(realBlockchainInfo.isReadyForPlay).mockReturnValue(true);
    jest
      .spyOn(realBlockchainInfo, 'getHeightInfo')
      .mockImplementation(() => new Promise<never>(() => {}));
    jest
      .spyOn(realBlockchainInfo, 'getBalance')
      .mockImplementation(() => new Promise<never>(() => {}));
    await storageRepository.claimApplicationState();
    const save = baseSave({
      blockchainType: 'walletconnect',
      hubUrl: 'https://hub.example.test',
      pairingToken: 'stale-handshake',
      gameSessionId: '33'.repeat(16),
      sessionPeerId: 'p_' + '22'.repeat(16),
      myContribution: '1000',
      theirContribution: '1000',
      perGameAmount: '100',
      iStarted: true,
      transportDisposition: 'active',
    });
    await storageRepository.write(storageRepository.patchApplicationState(() => save));
    markSavedSession();
    releaseLeaseIfOwner();
    storageRepository._resetForTests();
    let finishPeerLoad!: () => void;
    const peerLoading = new Promise<void>((resolve) => {
      finishPeerLoad = resolve;
    });
    const peerLoader = jest
      .spyOn(wasmInit, 'ensurePeerProtocolLoaded')
      .mockReturnValue(peerLoading);
    act(() => {
      const application = createApplication();
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    for (let n = 0; n < 30 && !peerLoader.mock.calls.length; n++) await flushEffects();
    expect(peerLoader).toHaveBeenCalled();
    expect(renderer!.root.findAllByProps({ children: 'Handshaking' })).toHaveLength(0);
    peerLoader.mockRestore();
    await act(async () => {
      finishPeerLoad();
    });
    await waitForText(renderer!, 'Handshaking');
    for (let n = 0; n < 30 && !mockHub; n++) await flushEffects();
    act(() => {
      mockHub!.emit({ type: 'registered', playerId: 'p_' + '11'.repeat(16) });
      mockHub!.emit({ type: 'peer-unavailable', playerId: 'p_' + '22'.repeat(16) });
    });
    expect(mockSetBusy).toHaveBeenLastCalledWith(expect.objectContaining({ busy: true }));
    expect(storageRepository.loadState().session?.phase).toBe('pre-handshake');
    mockSendToPeer.mockClear();
    const cancel = renderer!.root.findByProps({ children: 'Cancel' });
    expect(cancel.props.disabled).toBe(false);
    await act(async () => {
      cancel.props.onClick();
      await storageRepository.inspect();
    });
    await waitForText(renderer!, 'No Session');
    expect(storageRepository.loadState().session).toBeNull();
    expect(storageRepository.loadState().rejectionTransports).toHaveLength(1);
    await act(async () => {
      mockHub!.emit({ type: 'peer-available', playerId: 'p_' + '22'.repeat(16) });
      await new Promise((resolve) => setTimeout(resolve, 0));
      for (let n = 0; n < 30 && mockSendToPeer.mock.calls.length === 0; n++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      await storageRepository.inspect();
    });
    expect(
      mockSendToPeer.mock.calls
        .map(([, payload]) => decodeReliableFrame(payload))
        .filter((frame) => frame?.tag === 0x01)
        .map((frame) => decodePeerAppMessage(frame!.data)),
    ).toContainEqual({ type: 'session_reject' });
    expect(mockSetBusy).toHaveBeenLastCalledWith({ busy: false });
  });

  it.each([false, true])(
    'clears failed peer consent during Accept=%s and admits a new attempt',
    async (accepting) => {
      requestTrust.mockResolvedValue('trusted');
      jest.mocked(realBlockchainInfo.beginConnect).mockResolvedValue({
        qrUri: '',
        skipQr: true,
        finalize: async () => {},
      });
      jest.mocked(realBlockchainInfo.isConnected).mockReturnValue(true);
      jest.mocked(realBlockchainInfo.isReadyForPlay).mockReturnValue(true);
      jest.replaceProperty(realBlockchainInfo, 'requestGapMs', 0);
      jest.spyOn(realBlockchainInfo, 'getHeightInfo').mockResolvedValue(10n);
      jest.spyOn(realBlockchainInfo, 'getBalance').mockResolvedValue(1_000_000_000_000n);
      jest.spyOn(realBlockchainInfo, 'getWalletOfferProvider').mockReturnValue({
        capability: 'best-effort',
        scope: { provider: 'walletconnect', fingerprint: '123', chainId: 'chia:mainnet' },
        beginCreation: jest.fn(),
        cancel: jest.fn(),
      });
      await storageRepository.claimApplicationState();
      const save = baseSave({
        blockchainType: 'walletconnect',
        hubUrl: 'https://hub.example.test',
        activeTab: 'game',
        channelStatus: { state: 'ResolvedClean' },
        coinsOfInterest: [],
        terminalIStarted: true,
        activeGameIds: [],
        currentHandGameIds: [],
        gameInstances: {},
      });
      await storageRepository.write(storageRepository.patchApplicationState(() => save));
      markSavedSession();
      releaseLeaseIfOwner();
      storageRepository._resetForTests();
      act(() => {
        const application = createApplication();
        renderer = create(React.createElement(Shell, { application }));
        stop = application.start();
      });
      await waitForText(renderer!, 'Clean shutdown successful');
      for (let n = 0; n < 30 && !mockHub; n++) await flushEffects();
      expect(mockHub).not.toBeNull();
      const frames: Uint8Array[] = [];
      const carrier = {
        sendToPeer: (_peerId: string, frame: Uint8Array) => {
          frames.push(frame);
          return true;
        },
      } as unknown as HubConnection;
      const firstAttempt = new PeerSession('11'.repeat(16), '33'.repeat(16), carrier);
      const secondAttempt = new PeerSession('11'.repeat(16), '44'.repeat(16), carrier);
      const proposal = encodePeerAppMessage({
        type: 'session_proposal',
        proposer_amount: '1000',
        responder_amount: '1000',
        network: storageRepository.query('network'),
      });
      act(() => {
        firstAttempt.sendMessage(1, proposal);
        secondAttempt.sendMessage(1, proposal);
      });
      await act(async () => {
        mockHub!.emit({
          type: 'peer-message',
          fromId: '22'.repeat(16),
          fromAlias: 'Clyde',
          payload: frames[0],
        });
        await storageRepository.inspect();
      });
      await waitForText(renderer!, 'New Session');
      let releaseCheckpoint = () => {};
      if (accepting) {
        let checkpointCommitted!: () => void;
        const reachedCheckpoint = new Promise<void>((resolve) => {
          checkpointCommitted = resolve;
        });
        const checkpointGate = new Promise<void>((resolve) => {
          releaseCheckpoint = resolve;
        });
        storageRepository.holdNextCheckpointAfterCommitForTests(
          checkpointGate,
          checkpointCommitted,
        );
        await act(async () => {
          renderer!.root.findByProps({ children: 'Accept' }).props.onClick();
          await reachedCheckpoint;
        });
      }
      expectConsoleError('[Shell] invalid provisional reliable session');
      await act(async () => {
        mockHub!.emit({
          type: 'peer-message',
          fromId: '22'.repeat(16),
          fromAlias: 'Clyde',
          payload: frames[1],
        });
        releaseCheckpoint();
        await storageRepository.inspect();
      });
      expect(renderer!.root.findAllByProps({ children: 'Accept' })).toHaveLength(0);
      await waitForText(renderer!, 'Clean shutdown successful');
      // Cancellation keeps the lobby busy until the pending checkpoint drains.
      for (let attempt = 0; attempt < 30 && mockHub!.getPresence().busy; attempt++) {
        await flushEffects();
      }
      expect(mockHub!.getPresence().busy).toBe(false);
      expect(storageRepository.loadState().session).toBeNull();
      await act(async () => {
        mockHub!.emit({
          type: 'peer-message',
          fromId: '22'.repeat(16),
          fromAlias: 'Clyde',
          payload: frames[1],
        });
        await storageRepository.inspect();
      });
      await waitForText(renderer!, 'New Session');
      expect(storageRepository.loadState().session).toMatchObject({
        phase: 'pre-handshake',
        pairing: { gameSessionId: '44'.repeat(16) },
      });
      await act(async () => {
        firstAttempt.destroy();
        secondAttempt.destroy();
        await storageRepository.inspect();
      });
    },
  );

  it.each(['cancel', 'failure'] as const)(
    'keeps a restored session when wallet reconnect ends in %s',
    async (outcome) => {
      await storageRepository.claimApplicationState();
      const save = activeSave({
        blockchainType: 'walletconnect',
        pairingToken: 'survives-wallet-setup',
      });
      await storageRepository.write(storageRepository.patchApplicationState(() => save));
      markSavedSession();
      releaseLeaseIfOwner();
      storageRepository._resetForTests();
      jest.spyOn(realBlockchainInfo, 'disconnect').mockResolvedValue();
      const application = createApplication();
      act(() => {
        renderer = create(React.createElement(Shell, { application }));
        stop = application.start();
      });
      await waitForAutoResume(application);
      await flushEffects();
      const controller = jest.mocked(sessionHost.createSessionController).mock.results[0].value;
      const session = application.snapshot().sessionPresentation;
      expect(session).not.toBeNull();
      await act(async () => {
        await application.dispatch({ type: 'wallet-disconnect' });
      });
      if (outcome === 'failure') {
        jest
          .mocked(realBlockchainInfo.beginConnect)
          .mockRejectedValueOnce(new Error('reconnect failed'));
        expectConsoleError('reconnect failed');
      } else {
        jest.mocked(realBlockchainInfo.beginConnect).mockResolvedValueOnce({
          skipQr: true,
          fields: [{ key: 'wallet', label: 'Wallet', type: 'text' }],
          finalize: jest.fn(),
        } as any);
      }
      await act(async () => {
        await application.dispatch({ type: 'wallet-connect', wallet: 'walletconnect' });
        if (outcome === 'cancel') await application.dispatch({ type: 'wallet-cancel' });
      });
      await flushEffects();
      expect(controller.cleanup).not.toHaveBeenCalled();
      expect(sessionHost.createSessionController).toHaveBeenCalledTimes(1);
      expect(application.snapshot().sessionPresentation).toBe(session);
      expect(storageRepository.loadState().session).toEqual(save.session);
    },
  );

  it('checkpoints a fresh proposal before replacing the terminal display and sending', async () => {
    requestTrust.mockResolvedValue('trusted');
    jest.mocked(realBlockchainInfo.beginConnect).mockResolvedValue({
      qrUri: '',
      skipQr: true,
      finalize: async () => {},
    });
    jest.mocked(realBlockchainInfo.isConnected).mockReturnValue(true);
    jest.mocked(realBlockchainInfo.isReadyForPlay).mockReturnValue(true);
    jest.replaceProperty(realBlockchainInfo, 'requestGapMs', 0);
    jest.spyOn(realBlockchainInfo, 'getHeightInfo').mockResolvedValue(10n);
    jest.spyOn(realBlockchainInfo, 'getBalance').mockResolvedValue(1_000_000_000_000n);
    jest.spyOn(realBlockchainInfo, 'getWalletOfferProvider').mockReturnValue({
      capability: 'best-effort',
      scope: { provider: 'walletconnect', fingerprint: '123', chainId: 'chia:mainnet' },
      beginCreation: jest.fn(),
      cancel: jest.fn(),
    });
    await storageRepository.claimApplicationState();
    const save = baseSave({
      blockchainType: 'walletconnect',
      hubUrl: 'https://hub.example.test',
      activeTab: 'game',
      channelStatus: { state: 'ResolvedClean' },
      coinsOfInterest: [],
      terminalIStarted: true,
      activeGameIds: [],
      currentHandGameIds: [],
      gameInstances: {},
    });
    await storageRepository.write(storageRepository.patchApplicationState(() => save));
    markSavedSession();
    releaseLeaseIfOwner();
    storageRepository._resetForTests();
    const application = createApplication();
    act(() => {
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    await waitForText(renderer!, 'Clean shutdown successful');
    for (let n = 0; n < 30 && !mockHub; n++) await flushEffects();
    await flushEffects();
    expect(mockHub).not.toBeNull();

    let releaseCheckpoint!: () => void;
    const checkpointGate = new Promise<void>((resolve) => {
      releaseCheckpoint = resolve;
    });
    let checkpointStarted = false;
    const write = storageRepository.write.bind(storageRepository);
    jest.spyOn(storageRepository, 'write').mockImplementation(async (snapshot) => {
      if (snapshot.session?.phase === 'pre-handshake') {
        checkpointStarted = true;
        await checkpointGate;
      }
      await write(snapshot);
    });
    mockSendToPeer.mockClear();
    try {
      act(() => {
        mockHub!.emit({
          type: 'advisory-start',
          params: {
            peer_id: '22'.repeat(16),
            peer_alias: 'Clyde',
            my_amount: '1000',
            their_amount: '1000',
          },
        });
      });
      await waitForText(renderer!, 'New Session');
      await act(async () => {
        renderer!.root.findByProps({ children: 'Accept' }).props.onClick();
      });
      // Run the automatic transport timer while the first write is still blocked.
      await flushEffects();
      expect(checkpointStarted).toBe(true);
      const pending = storageRepository.loadState().session;
      if (pending?.phase !== 'pre-handshake') throw new Error('Missing fresh checkpoint');
      const remote = new PeerSession('11'.repeat(16), pending.pairing.gameSessionId, {
        sendToPeer: (_peerId: string, frame: Uint8Array) => {
          mockHub!.emit({
            type: 'peer-message',
            fromId: '22'.repeat(16),
            fromAlias: 'Clyde',
            payload: frame,
          });
          return true;
        },
      } as unknown as HubConnection);
      act(() => {
        mockHub!.emit({ type: 'disconnected' });
        mockHub!.emit({ type: 'reconnected' });
        mockHub!.emit({ type: 'peer-available', playerId: '22'.repeat(16) });
        remote.sendAck(1);
        remote.sendMessage(1, Uint8Array.of(0x01));
        remote.sendKeepalive();
        remote.destroy();
      });
      await flushEffects();
      expect(mockSendToPeer).not.toHaveBeenCalled();
      expect((await storageRepository.inspect()).applicationState?.session?.phase).toBe('terminal');
      expect(sessionHost.createSessionController).not.toHaveBeenCalled();
      expect(application.snapshot().dashboardSessionModel?.channel.status.state).toBe(
        'ResolvedClean',
      );

      await act(async () => {
        releaseCheckpoint();
      });
      await waitForText(renderer!, 'Handshaking');
      expect(sessionHost.createSessionController).toHaveBeenCalledTimes(1);
      expect(mockSendToPeer).toHaveBeenCalledTimes(1);
      const frame = decodeReliableFrame(mockSendToPeer.mock.calls[0][1]);
      const saved = (await storageRepository.inspect()).applicationState;
      expect(saved?.session?.phase).toBe('pre-handshake');
      if (saved?.session?.phase !== 'pre-handshake' || frame?.tag !== 0x01) {
        throw new Error('Fresh session did not persist and emit its proposal');
      }
      expect(frame.sessionId).toBe(saved.session.pairing.gameSessionId);
      expect(saved.session.transport.unackedMessages).toEqual([{ msgno: 1n, msg: frame.data }]);
      expect(unhandledRejections).toEqual([]);
    } finally {
      await act(async () => {
        releaseCheckpoint();
        await storageRepository.inspect();
      });
    }
  });

  it('retires the live protocol owner before starting destructive storage reset', async () => {
    await storageRepository.claimApplicationState();
    await storageRepository.write(
      storageRepository.patchApplicationState(() =>
        activeSave({
          blockchainType: 'walletconnect',
        }),
      ),
    );
    markSavedSession();
    releaseLeaseIfOwner();
    storageRepository._resetForTests();

    const order: string[] = [];
    const controller = jest.mocked(sessionHost.createSessionController).getMockImplementation()!();
    jest.mocked(controller.cleanup).mockImplementation(() => {
      order.push('controller');
    });
    const hardReset = jest.spyOn(storageRepository, 'hardReset').mockImplementation(async () => {
      order.push('storage');
      return { success: true };
    });

    const application = createApplication();
    act(() => {
      renderer = create(React.createElement(Shell, { application }));
      stop = application.start();
    });
    await waitForAutoResume(application);
    await flushEffects();
    const unloadVetoed = () => {
      const event = { preventDefault: jest.fn(), returnValue: undefined };
      for (const [type, listener] of jest.mocked(window.addEventListener).mock.calls) {
        if (type === 'beforeunload') (listener as (event: unknown) => void)(event);
      }
      return event.preventDefault.mock.calls.length > 0;
    };
    expect(unloadVetoed()).toBe(true);
    await act(async () => {
      await application.dispatch({ type: 'reset' });
    });
    expect(application.snapshot().confirmDialog?.confirmLabel).toBe('Erase local data');
    expect(hardReset).not.toHaveBeenCalled();
    await act(async () => {
      await application.dispatch({ type: 'confirm' });
    });

    expect(controller.cleanup).toHaveBeenCalledTimes(1);
    expect(hardReset).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['controller', 'storage']);
    // The reset's own reload must not be vetoed by the live-session warning.
    expect(unloadVetoed()).toBe(false);
  });
});
