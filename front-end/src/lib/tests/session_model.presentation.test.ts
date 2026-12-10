import {
  createSessionModel,
  decodeDurableApplicationState,
  channelStatusModelFromPayload,
  INITIAL_CHANNEL_STATUS_MODEL,
  INITIAL_GAME_TERMINAL_MODEL,
  isChannelAbandonable,
  selectGameDashboardView,
  selectStatusBarBalances,
  selectGameSessionView,
  selectGameSpecificView,
  selectSessionPhase,
  nextGameInstanceAfterLocalTurn,
} from '../session/model';
import { validateChannelStatus } from '../session/persistencePayloads';
import { type DurableApplicationState } from '../session/saveEnvelope';
import { baseSave, liveSave } from './session_save_envelope.fixtures';

function liveEnvelope(fields: Partial<DurableApplicationState>): DurableApplicationState {
  return liveSave({
    myContribution: '100',
    theirContribution: '100',
    perGameAmount: '10',
    ...(fields as unknown as Record<string, unknown>),
  });
}

describe('session model dashboard and on-chain presentation contracts', () => {
  it('shows wallet and peer waits during setup and confirmation after submission', () => {
    const dashboard = (state: 'Handshaking' | 'OurWalletMakingOffer' | 'TransactionPending') =>
      selectGameDashboardView(
        createSessionModel({ channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state } } }),
      );

    expect(dashboard('Handshaking').wait?.label).toBe('Waiting for the peer to set up the game');
    expect(dashboard('OurWalletMakingOffer')).toMatchObject({
      channelStatusLabel: 'Our Wallet Making Offer',
      wait: { label: 'Approve in your wallet', needsAction: true },
    });
    expect(dashboard('TransactionPending')).toMatchObject({
      modeLabel: 'Setting up',
      wait: { label: 'Waiting for the blockchain to confirm the channel' },
    });
  });

  it('distinguishes an in-flight close and unsuccessful endings from completed play', () => {
    const dashboard = (
      state: 'ShutdownTransactionPending' | 'Failed' | 'ResolvedClean',
      sessionFinalized: boolean,
      sessionDisposition: 'Abandoned' | null = null,
      feeWalletCoinId: string | null = null,
    ) =>
      selectGameDashboardView(
        createSessionModel({
          channel: {
            status: { ...INITIAL_CHANNEL_STATUS_MODEL, state, sessionDisposition },
          },
        }),
        { sessionFinalized, feeWalletCoinId },
      );

    expect(dashboard('ShutdownTransactionPending', false)).toMatchObject({
      modeLabel: 'Closing session',
      wait: { label: 'Waiting for the blockchain to confirm the close' },
    });
    for (const [state, disposition] of [
      ['Failed', null],
      ['ResolvedClean', 'Abandoned'],
    ] as const) {
      expect(dashboard(state, false, disposition, 'abcd')).toMatchObject({
        modeLabel: null,
        wait: { label: 'Waiting for your wallet', needsAction: true },
      });
      expect(dashboard(state, true, disposition, 'abcd')).toMatchObject({
        modeLabel: null,
        wait: null,
      });
    }
    expect(dashboard('ResolvedClean', true, 'Abandoned')).toMatchObject({
      modeLabel: null,
      wait: null,
    });
    expect(dashboard('ResolvedClean', true)).toMatchObject({
      modeLabel: 'Session complete',
      wait: null,
    });
  });

  it('shows independent wait reasons for two on-chain hands', () => {
    const game = {
      activeIds: ['1', '2'],
      currentHandIds: ['1', '2'],
      instances: {
        '1': {
          id: '1',
          amount: '100',
          coinHex: null,
          presentation: 'finishing-waiting-timeout' as const,
          terminal: INITIAL_GAME_TERMINAL_MODEL,
        },
        '2': {
          id: '2',
          amount: '100',
          coinHex: null,
          presentation: 'playing-move' as const,
          terminal: INITIAL_GAME_TERMINAL_MODEL,
        },
      },
    };
    const model = createSessionModel({
      channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedUnrolled' } },
      game,
    });
    const coins = [
      {
        label: 'Game 1 coin',
        id: 'abcd',
        game_id: '1',
        game_coin_kind: 'current' as const,
        timeout_blocks_remaining: 3,
      },
    ];
    const view = selectGameDashboardView(model, { coins });
    expect(view.wait).toBeNull();
    expect(view.lifecycleRows).toMatchObject([
      {
        label: 'Hand 1',
        wait: { label: 'Waiting for the timeout', detail: '3 blocks until timeout' },
      },
      { label: 'Hand 2', wait: { label: 'Waiting for the blockchain' } },
    ]);
    const feeWait = selectGameDashboardView(model, { coins, feeWalletCoinId: 'abcd' });
    expect(feeWait.wait).toMatchObject({ label: 'Waiting for your wallet', needsAction: true });
    expect(feeWait.lifecycleRows.map((row) => row.wait.label)).toEqual([
      'Waiting for your wallet',
      'Waiting for the blockchain',
    ]);

    const unrolling = createSessionModel({
      channel: {
        status: {
          ...INITIAL_CHANNEL_STATUS_MODEL,
          state: 'Unrolling',
          semanticPhase: 'finishing_waiting_timeout',
        },
      },
    });
    expect(
      selectGameDashboardView(unrolling, {
        coins: [{ label: 'Unroll coin', id: '1234', timeout_blocks_remaining: 1 }],
      }).wait,
    ).toEqual({
      label: 'Waiting for the channel timeout',
      detail: '1 block until timeout',
    });
  });

  it('keeps an acknowledged terminal handoff session live until Rust abandons it', () => {
    const model = createSessionModel({
      channel: {
        status: {
          ...INITIAL_CHANNEL_STATUS_MODEL,
          state: 'ResolvedClean',
          sessionDisposition: 'AwaitOutboundTerminal',
        },
      },
    });

    expect(selectSessionPhase(model)).toBe('off-chain');
    expect(selectGameDashboardView(model)).toMatchObject({
      channelStatusLabel: 'Waiting for Peer',
      actionLabel: 'Waiting',
      actionEnabled: false,
      actionKind: 'none',
    });
  });

  it('uses the existing dashboard action across the setup commitment boundary', () => {
    expect(selectGameDashboardView(null, { setupPending: true })).toMatchObject({
      bannerTone: 'playing',
      channelStatusLabel: 'Setting Up',
      actionLabel: 'Cancel',
      actionEnabled: true,
      actionKind: 'cancel',
    });

    // Accepting after a finished freeze keeps the terminal model until
    // retireTerminalDisplay; setupPending must still expose Cancel.
    const finishedFreeze = createSessionModel({
      channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedClean' } },
    });
    expect(selectGameDashboardView(finishedFreeze)).toMatchObject({
      bannerTone: 'ended',
      actionLabel: 'Done',
      actionEnabled: false,
      actionKind: 'none',
    });
    expect(selectGameDashboardView(finishedFreeze, { setupPending: true })).toMatchObject({
      channelStatusLabel: 'Setting Up',
      actionLabel: 'Cancel',
      actionEnabled: true,
      actionKind: 'cancel',
    });

    // Once a live handshake model exists, core labels must show even if a
    // caller incorrectly left setupPending set (Shell should clear it).
    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Handshaking' } },
        }),
      ),
    ).toMatchObject({
      channelStatusLabel: 'Handshaking',
      actionKind: 'cancel',
    });

    for (const state of [
      'Handshaking',
      'WaitingForHeightToOffer',
      'WaitingForHeightToAccept',
      'OurWalletMakingOffer',
      'OurWalletMakingOfferAcceptance',
    ] as const) {
      expect(
        selectGameDashboardView(
          createSessionModel({
            channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state } },
          }),
        ).actionKind,
      ).toBe('cancel');
    }

    for (const state of ['OfferSent', 'TransactionPending'] as const) {
      expect(
        selectGameDashboardView(
          createSessionModel({
            channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state } },
          }),
        ),
      ).toMatchObject({
        actionLabel: 'Waiting',
        actionEnabled: false,
        actionKind: 'none',
      });
    }
  });

  it('derives banner tone from session mode and peer liveness', () => {
    expect(selectGameDashboardView(null)).toMatchObject({ bannerTone: 'idle' });
    expect(selectGameDashboardView(null, { setupPending: true })).toMatchObject({
      bannerTone: 'playing',
    });
    expect(
      selectGameDashboardView(null, { setupPending: true, peerLiveness: 'degraded' }),
    ).toMatchObject({ bannerTone: 'playing' });

    const active = createSessionModel({
      channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Active' } },
    });
    expect(selectGameDashboardView(active)).toMatchObject({ bannerTone: 'playing' });
    expect(selectGameDashboardView(active, { peerLiveness: 'connected' })).toMatchObject({
      bannerTone: 'playing',
    });
    expect(selectGameDashboardView(active, { peerLiveness: 'degraded' })).toMatchObject({
      bannerTone: 'pings-bad',
    });

    const handshaking = createSessionModel({
      channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Handshaking' } },
    });
    expect(selectGameDashboardView(handshaking, { peerLiveness: null })).toMatchObject({
      bannerTone: 'playing',
    });
    expect(selectGameDashboardView(handshaking, { peerLiveness: 'degraded' })).toMatchObject({
      bannerTone: 'playing',
    });

    const waitingForSignature = createSessionModel({
      channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ShuttingDown' } },
    });
    expect(
      selectGameDashboardView(waitingForSignature, { peerLiveness: 'degraded' }),
    ).toMatchObject({
      bannerTone: 'pings-bad',
    });
    const waitingForChain = createSessionModel({
      channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ShutdownTransactionPending' } },
    });
    expect(selectGameDashboardView(waitingForChain, { peerLiveness: 'degraded' })).toMatchObject({
      bannerTone: 'playing',
    });

    const unrolling = createSessionModel({
      channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Unrolling' } },
    });
    expect(selectGameDashboardView(unrolling)).toMatchObject({ bannerTone: 'on-chain' });
    expect(selectGameDashboardView(unrolling, { peerLiveness: 'degraded' })).toMatchObject({
      bannerTone: 'on-chain',
    });

    const resolvedUnrolledLive = createSessionModel({
      channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedUnrolled' } },
      game: { activeIds: ['1'] },
    });
    expect(selectGameDashboardView(resolvedUnrolledLive)).toMatchObject({ bannerTone: 'on-chain' });

    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedClean' } },
        }),
      ),
    ).toMatchObject({ bannerTone: 'ended' });
  });

  it('derives dashboard actions for no-session, waiting, active, and terminal states', () => {
    expect(selectGameDashboardView(null)).toMatchObject({
      bannerTone: 'idle',
      channelStatusLabel: 'No Session',
      handStatusLabel: 'No hand',
      actionLabel: 'No Session',
      actionEnabled: false,
      actionKind: 'none',
    });

    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'OurWalletMakingOffer' } },
        }),
      ),
    ).toMatchObject({
      actionLabel: 'Cancel',
      actionEnabled: true,
      actionKind: 'cancel',
    });

    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'OfferSent' } },
        }),
      ),
    ).toMatchObject({
      actionLabel: 'Waiting',
      actionEnabled: false,
      actionKind: 'none',
    });

    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Active' } },
          game: { activeIds: [] },
        }),
      ),
    ).toMatchObject({
      channelStatusLabel: 'Active',
      handStatusLabel: 'No hand',
      actionLabel: 'Clean Shutdown',
      actionEnabled: true,
      actionKind: 'clean-shutdown',
    });
    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: {
            status: {
              ...INITIAL_CHANNEL_STATUS_MODEL,
              state: 'Active',
              stateNumber: 7n,
              havePotato: true,
            },
          },
          game: { activeIds: [] },
        }),
      ),
    ).toMatchObject({
      channelStatusLabel: 'Active',
      channelDetail: 'state 7',
      havePotato: true,
    });
    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: {
            status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Active', havePotato: true },
          },
          game: { activeIds: [] },
        }),
      ),
    ).toMatchObject({ channelStatusLabel: 'Active', havePotato: true });
    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Active' } },
          game: { activeIds: [] },
        }),
        { cleanShutdownGraceActive: true },
      ),
    ).toMatchObject({
      actionLabel: 'Waiting',
      actionEnabled: false,
      actionKind: 'none',
    });

    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Active' } },
          game: { activeIds: ['7'] },
        }),
      ),
    ).toMatchObject({
      handStatusLabel: 'Active',
      actionLabel: 'Go On-Chain',
      actionEnabled: true,
      actionKind: 'go-on-chain',
    });

    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: {
            status: {
              ...INITIAL_CHANNEL_STATUS_MODEL,
              state: 'ResolvedClean',
              ourBalance: '60',
              theirBalance: '40',
            },
          },
        }),
      ),
    ).toMatchObject({
      channelStatusLabel: 'Finalizing clean shutdown',
      actionLabel: 'Done',
      actionEnabled: false,
      actionKind: 'none',
      channelDetail: null,
    });
    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: {
            status: {
              ...INITIAL_CHANNEL_STATUS_MODEL,
              state: 'ResolvedUnrolled',
            },
          },
          game: { activeIds: ['7'] },
        }),
      ),
    ).toMatchObject({
      actionLabel: 'Waiting',
      actionEnabled: false,
      actionKind: 'none',
    });
    // Resolved display keeps Me/Opp balances (not wiped to "No Session").
    expect(
      selectStatusBarBalances(
        createSessionModel({
          channel: {
            status: {
              ...INITIAL_CHANNEL_STATUS_MODEL,
              state: 'ResolvedClean',
              ourBalance: '60',
              theirBalance: '40',
            },
          },
        }),
      ),
    ).toEqual([
      { label: 'Me', value: '60' },
      { label: 'Opp', value: '40' },
    ]);
  });

  it.each([
    ['ResolvedClean', 'Finalizing clean shutdown', 'Clean shutdown successful', null],
    ['ResolvedUnrolled', 'Unrolled to chain', 'All games complete', null],
    ['ResolvedStale', 'Unrolled to chain', 'All games complete', 'Stale channel state'],
  ] as const)(
    'distinguishes channel resolution from session finalization for %s',
    (state, waiting, complete, channelDetail) => {
      const channel = { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state } };
      const awaitingFinalization = createSessionModel({
        channel,
        game: { activeIds: state === 'ResolvedClean' ? [] : ['7'] },
      });
      expect(selectGameDashboardView(awaitingFinalization)).toMatchObject({
        channelStatusLabel: waiting,
        channelDetail,
      });

      const finalized = createSessionModel({ channel, game: { activeIds: [] } });
      expect(selectGameDashboardView(finalized).channelStatusLabel).toBe(waiting);
      expect(selectGameDashboardView(finalized, { sessionFinalized: true })).toMatchObject({
        channelStatusLabel: complete,
        channelDetail,
      });
    },
  );

  it('normalizes Rust channel status once for persistence and presentation', async () => {
    expect(
      channelStatusModelFromPayload({
        state: 'ShuttingDown',
        advisory: 'closing',
        coin: null,
        our_balance: { Amount: '0' },
        their_balance: { Amount: '100' },
        game_allocated: { Amount: '0' },
        have_potato: true,
        zero_payout: true,
        unroll_initiator: 'opponent',
        semantic_phase: 'finishing_waiting_timeout',
        state_number: 4n,
        unrolling_state_number: 3n,
        preempting_state_number: 5n,
      }),
    ).toMatchObject({
      state: 'ShuttingDown',
      advisory: 'closing',
      ourBalance: '0',
      theirBalance: '100',
      gameAllocated: '0',
      havePotato: true,
      zeroPayout: true,
      unrollInitiator: 'opponent',
      semanticPhase: 'finishing_waiting_timeout',
      stateNumber: 4n,
      unrollingStateNumber: 3n,
      preemptingStateNumber: 5n,
    });
  });

  it('shows both confirmed direct rewards after a stale unroll', () => {
    const coin = new Uint8Array(65);
    coin[64] = 60;
    const status = channelStatusModelFromPayload({
      state: 'ResolvedStale',
      coin,
      our_balance: { Amount: '90' },
      their_balance: { Amount: '25' },
    });
    expect(selectStatusBarBalances(createSessionModel({ channel: { status } }))).toEqual([
      { label: 'Me', value: '60' },
      { label: 'Opp', value: '25' },
    ]);
  });

  it('owns WASM channel coin bytes across memory growth', () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const wasmCoin = new Uint8Array(memory.buffer, 0, 72);
    wasmCoin.set(Array.from({ length: wasmCoin.length }, (_, index) => index));
    const status = channelStatusModelFromPayload({
      state: 'ShuttingDown',
      advisory: null,
      coin: wasmCoin,
      our_balance: { Amount: '100' },
      their_balance: { Amount: '101' },
      game_allocated: { Amount: '0' },
    });

    memory.grow(1);

    expect(wasmCoin.byteLength).toBe(0);
    expect(status.coin).toBeInstanceOf(Uint8Array);
    expect(status.coin).toHaveLength(72);
    expect(status.coin?.[71]).toBe(71);
  });

  it('rejects number state numbers at the model event boundary', () => {
    expect(() =>
      validateChannelStatus({
        state: 'Active',
        advisory: null,
        coin: null,
        our_balance: null,
        their_balance: null,
        game_allocated: null,
        state_number: 0,
        unrolling_state_number: 2,
        preempting_state_number: 3,
      }),
    ).toThrow('channelStatus.state_number');
  });

  it('names unroll, preempt, and finish-unroll actions with the relevant state numbers', () => {
    const view = (status: Partial<typeof INITIAL_CHANNEL_STATUS_MODEL>) =>
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, ...status } },
        }),
      );

    expect(
      view({
        state: 'GoingOnChain',
        semanticPhase: 'unrolling',
        stateNumber: 7n,
        unrollingStateNumber: 7n,
      }),
    ).toMatchObject({
      channelStatusLabel: 'Unrolling',
      channelDetail: 'to state 7',
    });

    expect(
      view({
        state: 'GoingOnChain',
        semanticPhase: 'unrolling',
        stateNumber: 7n,
        unrollingStateNumber: 6n,
      }),
    ).toMatchObject({
      channelStatusLabel: 'Unrolling',
      channelDetail: 'to state 6',
    });

    expect(
      view({
        state: 'GoingOnChain',
        semanticPhase: 'finding_state',
        unrollInitiator: 'opponent',
      }),
    ).toMatchObject({
      channelStatusLabel: 'Opponent unrolled',
      channelDetail: 'finding state',
    });

    expect(
      view({
        state: 'GoingOnChain',
        semanticPhase: 'finding_state',
        stateNumber: 7n,
      }),
    ).toMatchObject({
      channelStatusLabel: 'Unrolled',
      channelDetail: 'finding state',
    });

    expect(
      view({
        state: 'Unrolling',
        semanticPhase: 'finishing_waiting_timeout',
        unrollingStateNumber: 7n,
      }),
    ).toMatchObject({
      channelStatusLabel: 'Finishing unroll',
      channelDetail: 'waiting for timeout state 7',
    });

    expect(
      view({
        state: 'Unrolling',
        semanticPhase: 'finishing_spending',
        unrollingStateNumber: 7n,
      }),
    ).toMatchObject({
      channelStatusLabel: 'Finishing unroll',
      channelDetail: 'spending state 7',
    });

    expect(
      view({
        state: 'Unrolling',
        semanticPhase: 'preempting',
        unrollingStateNumber: 2n,
        preemptingStateNumber: 5n,
      }),
    ).toMatchObject({
      channelStatusLabel: 'Preempting',
      channelDetail: 'from 2 to 5',
    });

    expect(
      view({
        state: 'Unrolling',
        semanticPhase: 'finishing_waiting_timeout',
        unrollInitiator: 'opponent',
        unrollingStateNumber: 2n,
        advisory: 'The observed spend needs manual review',
      }),
    ).toMatchObject({
      channelStatusLabel: 'Finishing opponent unroll',
      channelDetail: 'waiting for timeout state 2: The observed spend needs manual review',
    });

    expect(
      view({
        state: 'Unrolling',
        semanticPhase: 'finishing_spending',
        unrollInitiator: 'opponent',
        unrollingStateNumber: 2n,
      }),
    ).toMatchObject({
      channelStatusLabel: 'Finishing opponent unroll',
      channelDetail: 'spending state 2',
    });

    expect(
      view({
        state: 'ShutdownTransactionPending',
        semanticPhase: 'submitting_channel_spend',
      }),
    ).toMatchObject({
      channelStatusLabel: 'Shutting Down',
      channelDetail: 'Submitting channel spend',
    });
  });

  it('prioritizes terminal disposition details over stale semantic progress', () => {
    const abandoned = selectGameDashboardView(
      createSessionModel({
        channel: {
          status: {
            ...INITIAL_CHANNEL_STATUS_MODEL,
            state: 'Unrolling',
            sessionDisposition: 'Abandoned',
            semanticPhase: 'finishing_waiting_timeout',
            advisory: 'Local session was abandoned',
          },
        },
      }),
    );
    expect(abandoned).toMatchObject({
      channelStatusLabel: 'Abandoned',
      channelDetail: 'Local session was abandoned',
    });

    const awaitingPeer = selectGameDashboardView(
      createSessionModel({
        channel: {
          status: {
            ...INITIAL_CHANNEL_STATUS_MODEL,
            state: 'Unrolling',
            sessionDisposition: 'AwaitOutboundTerminal',
            semanticPhase: 'finishing_spending',
            advisory: null,
          },
        },
      }),
    );
    expect(awaitingPeer).toMatchObject({
      channelStatusLabel: 'Waiting for Peer',
      channelDetail: 'Waiting for peer to acknowledge close',
    });
  });

  it('uses the canonical channel-status normalization when restoring saves', () => {
    const coin = new Uint8Array(65);
    coin[64] = 42;
    const channelStatus = {
      state: 'ResolvedUnrolled' as const,
      advisory: 'resolved',
      coin,
      our_balance: { Amount: '999' },
      their_balance: { Amount: '58' },
      game_allocated: { Amount: '0' },
      have_potato: false,
      zero_payout: false,
      unroll_initiator: 'us' as const,
      semantic_phase: 'finishing_spending' as const,
    };
    const restored = decodeDurableApplicationState(
      baseSave({
        version: 22n,
        playerId: 'p1',
        activeGameIds: [],
        channelStatus,
        coinsOfInterest: [],
      }),
    ).model;

    expect(restored.channel.status).toEqual(channelStatusModelFromPayload(channelStatus));
    expect(restored.channel.status.ourBalance).toBe('42');
    expect(restored.channel.status).toMatchObject({
      unrollInitiator: 'us',
      semanticPhase: 'finishing_spending',
    });
  });

  it('restores pre-progress saves with unknown progress fields', () => {
    const restored = decodeDurableApplicationState(
      liveEnvelope({
        activeGameIds: [],
        channelStatus: {
          state: 'Unrolling',
          advisory: null,
          coin: null,
          our_balance: null,
          their_balance: null,
          game_allocated: null,
        },
      }),
    ).model;

    expect(restored.channel.status).toMatchObject({
      unrollInitiator: null,
      semanticPhase: null,
      stateNumber: null,
      unrollingStateNumber: null,
      preemptingStateNumber: null,
    });
  });

  it('uses a clean-shutdown grace window before offering go-on-chain escalation', () => {
    const shuttingDown = createSessionModel({
      channel: {
        status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ShuttingDown' },
        cleanShutdownStarted: true,
      },
    });

    expect(selectGameDashboardView(shuttingDown, { cleanShutdownGraceActive: true })).toMatchObject(
      {
        actionLabel: 'Waiting',
        actionEnabled: false,
        actionKind: 'none',
      },
    );
    expect(
      selectGameDashboardView(shuttingDown, { cleanShutdownGraceActive: false }),
    ).toMatchObject({
      actionLabel: 'Go On-Chain',
      actionEnabled: true,
      actionKind: 'go-on-chain',
    });

    const zeroPayoutShutdown = createSessionModel({
      channel: {
        status: {
          ...INITIAL_CHANNEL_STATUS_MODEL,
          state: 'ShuttingDown',
          zeroPayout: true,
        },
        cleanShutdownStarted: true,
      },
    });
    expect(
      selectGameDashboardView(zeroPayoutShutdown, { cleanShutdownGraceActive: true }),
    ).toMatchObject({
      actionLabel: 'Abandon',
      actionEnabled: true,
      actionKind: 'abandon',
    });
    expect(isChannelAbandonable(zeroPayoutShutdown.channel.status, false)).toBe(true);
    expect(isChannelAbandonable(shuttingDown.channel.status, true)).toBe(false);
  });

  it('enables abandon action after timeout for waiting states', () => {
    const waitingStates = [
      'OfferSent',
      'TransactionPending',
      'ShutdownTransactionPending',
      'GoingOnChain',
      'Unrolling',
    ] as const;

    for (const state of waitingStates) {
      const model = createSessionModel({
        channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state } },
      });

      expect(selectGameDashboardView(model, { abandonEnabled: false })).toMatchObject({
        actionLabel: 'Waiting',
        actionEnabled: false,
        actionKind: 'none',
      });

      expect(selectGameDashboardView(model, { abandonEnabled: true })).toMatchObject({
        actionLabel: 'Abandon',
        actionEnabled: true,
        actionKind: 'abandon',
      });
    }
  });

  it.each(['ResolvedUnrolled', 'ResolvedStale'] as const)(
    'allows abandoning unfinished on-chain games after the %s waiting timeout',
    (state) => {
      const model = createSessionModel({
        channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state } },
        game: { activeIds: ['7', '8'] },
      });

      expect(selectGameDashboardView(model, { abandonEnabled: false })).toMatchObject({
        actionLabel: 'Waiting',
        actionEnabled: false,
        actionKind: 'none',
      });
      expect(selectGameDashboardView(model, { abandonEnabled: true })).toMatchObject({
        actionLabel: 'Abandon',
        actionEnabled: true,
        actionKind: 'abandon',
      });
      expect(isChannelAbandonable(model.channel.status, false, true)).toBe(false);
      expect(isChannelAbandonable(model.channel.status, true, true)).toBe(true);
      expect(isChannelAbandonable(model.channel.status, true, false)).toBe(false);
      expect(
        selectGameDashboardView(
          { ...model, game: { ...model.game, activeIds: [] } },
          { abandonEnabled: true },
        ),
      ).toMatchObject({ actionLabel: 'Done', actionEnabled: false, actionKind: 'none' });

      const awaitingPeer = createSessionModel({
        ...model,
        channel: {
          status: { ...model.channel.status, sessionDisposition: 'AwaitOutboundTerminal' },
        },
      });
      expect(selectGameDashboardView(awaitingPeer, { abandonEnabled: true })).toMatchObject({
        actionLabel: 'Waiting',
        actionEnabled: false,
        actionKind: 'none',
      });
      expect(isChannelAbandonable(awaitingPeer.channel.status, true, true)).toBe(false);
      expect(
        isChannelAbandonable(
          { ...model.channel.status, sessionDisposition: 'Abandoned' },
          true,
          true,
        ),
      ).toBe(false);
    },
  );

  it('allows chain-submitting dashboard actions even while the blockchain is offline', () => {
    const cleanShutdown = selectGameDashboardView(
      createSessionModel({
        channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Active' } },
        game: { activeIds: [] },
      }),
    );
    expect(cleanShutdown).toMatchObject({
      actionLabel: 'Clean Shutdown',
      actionEnabled: true,
      actionKind: 'clean-shutdown',
    });

    const goOnChain = selectGameDashboardView(
      createSessionModel({
        channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Active' } },
        game: { activeIds: ['7'] },
      }),
    );
    expect(goOnChain).toMatchObject({
      actionLabel: 'Go On-Chain',
      actionEnabled: true,
      actionKind: 'go-on-chain',
    });
  });

  it('blocks dashboard actions while session restore is unresolved', () => {
    const active = createSessionModel({
      channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Active' } },
      game: { activeIds: ['7'] },
    });

    expect(selectGameDashboardView(active, { actionsBlocked: true })).toMatchObject({
      actionLabel: 'Waiting',
      actionEnabled: false,
      actionKind: 'none',
    });
    expect(
      selectGameDashboardView(null, { setupPending: true, actionsBlocked: true }),
    ).toMatchObject({
      actionLabel: 'Waiting',
      actionEnabled: false,
      actionKind: 'none',
    });
  });

  it('stops showing hand state after the last game finishes', () => {
    const terminal = createSessionModel({
      channel: {
        status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedUnrolled' },
      },
      game: {
        currentHandIds: ['7'],
        instances: {
          '7': {
            id: '7',
            amount: '20',
            coinHex: null,
            presentation: 'ended',
            terminal: {
              type: 'settled',
              outcome: 'forfeited_skipped_reveal',
              label: 'Forfeited',
              myReward: '20',
              rewardCoinHex: null,
            },
          },
        },
        lastDisplayedId: '7',
      },
    });
    expect(selectGameDashboardView(terminal)).toMatchObject({
      channelDetail: null,
      handStatusLabel: 'No hand',
      handDetail: null,
      lifecycleRows: [],
    });

    const failed = createSessionModel({
      channel: {
        status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Failed', advisory: 'funding expired' },
      },
      restore: { error: 'restore failed' },
    });
    expect(selectGameDashboardView(failed)).toMatchObject({
      channelDetail: 'funding expired',
      handDetail: null,
    });
  });

  it('uses hand terminology for the collapsed hand status', () => {
    const view = selectGameDashboardView(
      createSessionModel({
        channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Active' } },
        game: {
          activeIds: ['7'],
          currentHandIds: ['7'],
          instances: {
            '7': {
              id: '7',
              amount: '100',
              coinHex: 'abcd',
              presentation: 'playing-move',
              terminal: INITIAL_GAME_TERMINAL_MODEL,
            },
          },
          lastDisplayedId: '7',
        },
      }),
    );

    expect(view.handStatusLabel).toBe('Active');
    expect(view.handDetail).toBeNull();
  });

  it('keeps hands active until unrolling completes', () => {
    const game = (
      turnState:
        | 'their-turn'
        | 'playing-on-chain'
        | 'replaying'
        | 'finishing'
        | 'finishing-waiting-timeout'
        | 'finishing-spending'
        | 'opponent-illegal-move',
      coinHex: string | null,
    ) => {
      const presentation = {
        'their-turn': 'off-chain-their-turn',
        'playing-on-chain': 'playing-move',
        replaying: 'replaying-move',
        finishing: 'finishing',
        'finishing-waiting-timeout': 'finishing-waiting-timeout',
        'finishing-spending': 'finishing-spending',
        'opponent-illegal-move': 'illegal-move',
      }[turnState] as const;
      return {
        activeIds: ['7'],
        currentHandIds: ['7'],
        instances: {
          '7': {
            id: '7',
            amount: '100',
            coinHex,
            presentation,
            terminal: INITIAL_GAME_TERMINAL_MODEL,
          },
        },
        lastDisplayedId: '7',
      };
    };
    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Active' } },
          game: game('their-turn', 'abcd'),
        }),
      ).handStatusLabel,
    ).toBe('Active');

    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Unrolling' } },
          game: game('their-turn', null),
        }),
      ).handStatusLabel,
    ).toBe('Active');

    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Unrolling' } },
          game: game('their-turn', 'abcd'),
        }),
      ).handStatusLabel,
    ).toBe('Active');

    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Unrolling' } },
          game: game('playing-on-chain', 'abcd'),
        }),
      ).handStatusLabel,
    ).toBe('Active');

    // The resolved-unroll state is the authoritative boundary even while
    // deriving the game coin's hex asynchronously.
    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedUnrolled' } },
          game: game('replaying', null),
        }),
      ).handStatusLabel,
    ).toBe('Replaying move');

    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedUnrolled' } },
          game: game('finishing', 'abcd'),
        }),
      ).handStatusLabel,
    ).toBe('Finishing');

    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedUnrolled' } },
          game: game('finishing-waiting-timeout', 'abcd'),
        }),
      ).handStatusLabel,
    ).toBe('Finalizing waiting for timeout');

    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedUnrolled' } },
          game: game('finishing-spending', 'abcd'),
        }),
      ).handStatusLabel,
    ).toBe('Finalizing spending');

    // Detecting the opponent's illegal on-chain move puts us in the slash flow;
    // the bar should say so explicitly instead of a generic "Your turn".
    const slashing = selectGameDashboardView(
      createSessionModel({
        channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedUnrolled' } },
        game: game('opponent-illegal-move', null),
      }),
    );
    expect(slashing.handStatusLabel).toBe('Slashing cheater');
  });

  it('omits lifecycle rows off-chain and shows one row per game on-chain', () => {
    const instances = {
      '7': {
        id: '7',
        amount: '100',
        coinHex: 'aaaa',
        presentation: 'on-chain-my-turn' as const,
        terminal: INITIAL_GAME_TERMINAL_MODEL,
      },
      '9': {
        id: '9',
        amount: '100',
        coinHex: 'bbbb',
        presentation: 'on-chain-their-turn' as const,
        terminal: INITIAL_GAME_TERMINAL_MODEL,
      },
    };
    const game = {
      activeIds: ['7', '9'],
      currentHandIds: ['7', '9'],
      instances,
    };

    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Active' } },
          game,
        }),
      ).lifecycleRows,
    ).toEqual([]);

    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'Unrolling' } },
          game,
        }),
      ).lifecycleRows,
    ).toEqual([]);

    expect(
      selectGameDashboardView(
        createSessionModel({
          channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedUnrolled' } },
          game,
        }),
      ).lifecycleRows,
    ).toEqual([
      {
        id: '7',
        label: 'Hand 1',
        statusLabel: 'Your turn',
        detail: null,
        wait: { label: 'Your move', needsAction: true },
      },
      {
        id: '9',
        label: 'Hand 2',
        statusLabel: 'Their turn',
        detail: null,
        wait: { label: 'Waiting for the peer to move' },
      },
    ]);
  });

  it('waits for authoritative on-chain status after a local turn change', () => {
    const makeInstance = (id: string, handStatus: 'our-turn' | 'their-turn') => ({
      id,
      amount: '100',
      coinHex: `${id}${id}`,
      presentation:
        handStatus === 'our-turn'
          ? ('on-chain-my-turn' as const)
          : ('on-chain-their-turn' as const),
      terminal: INITIAL_GAME_TERMINAL_MODEL,
    });
    const first = makeInstance('7', 'our-turn');
    const second = makeInstance('9', 'their-turn');
    const updated = {
      '7': nextGameInstanceAfterLocalTurn(first, false, 'Unrolling'),
      '9': second,
    };

    expect(updated['7']).toBe(first);
    expect(updated['9']).toBe(second);
    expect(nextGameInstanceAfterLocalTurn(first, true, 'Active')).toBe(first);

    const singleton = selectGameDashboardView(
      createSessionModel({
        channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedUnrolled' } },
        game: { activeIds: ['7'], currentHandIds: ['7'], instances: { '7': updated['7'] } },
      }),
    );
    const multiple = selectGameDashboardView(
      createSessionModel({
        channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedUnrolled' } },
        game: { activeIds: ['7', '9'], currentHandIds: ['7', '9'], instances: updated },
      }),
    );
    expect(singleton.lifecycleRows[0]).toMatchObject({
      label: 'Hand',
      statusLabel: 'Your turn',
    });
    expect(multiple.lifecycleRows).toEqual([
      {
        id: '7',
        label: 'Hand 1',
        statusLabel: 'Your turn',
        detail: null,
        wait: { label: 'Your move', needsAction: true },
      },
      {
        id: '9',
        label: 'Hand 2',
        statusLabel: 'Their turn',
        detail: null,
        wait: { label: 'Waiting for the peer to move' },
      },
    ]);
  });

  it('keeps an active Krunk member displayed when its sibling settles', () => {
    const settled = {
      id: 'picker',
      amount: '100',
      coinHex: null,
      presentation: 'ended' as const,
      terminal: {
        type: 'settled' as const,
        outcome: 'settled_cleanly' as const,
        label: 'Settled cleanly',
        myReward: '100',
        rewardCoinHex: null,
      },
    };
    const active = {
      id: 'guesser',
      amount: '100',
      coinHex: null,
      presentation: 'on-chain-their-turn' as const,
      terminal: INITIAL_GAME_TERMINAL_MODEL,
    };
    const model = createSessionModel({
      channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state: 'ResolvedUnrolled' } },
      game: {
        activeIds: ['guesser'],
        currentHandIds: ['picker', 'guesser'],
        instances: { picker: settled, guesser: active },
        lastDisplayedId: 'picker',
      },
    });

    expect(selectGameDashboardView(model)).toMatchObject({
      handStatusLabel: 'Their turn',
      handDetail: null,
      lifecycleRows: [{ id: 'guesser', label: 'Hand 2', statusLabel: 'Their turn', detail: null }],
    });
    expect(selectGameSessionView(model).gameTerminal).toEqual(INITIAL_GAME_TERMINAL_MODEL);
    expect(selectGameSpecificView(model)).toMatchObject({
      displayGameId: 'guesser',
      turnState: 'their-turn',
      terminal: INITIAL_GAME_TERMINAL_MODEL,
    });
  });

  it('derives status-bar balances across phases', () => {
    const pending = (id: string) => ({
      id,
      amount: '100',
      coinHex: null,
      presentation: 'off-chain-my-turn' as const,
      terminal: INITIAL_GAME_TERMINAL_MODEL,
    });
    const ended = (id: string, myReward: string) => ({
      ...pending(id),
      presentation: 'ended' as const,
      terminal: {
        type: 'settled' as const,
        outcome: 'settled_cleanly' as const,
        label: 'Settled cleanly',
        myReward,
        rewardCoinHex: null,
      },
    });

    const active = selectStatusBarBalances(
      createSessionModel({
        channel: {
          status: {
            ...INITIAL_CHANNEL_STATUS_MODEL,
            state: 'Active',
            ourBalance: '70',
            theirBalance: '30',
            gameAllocated: '20',
          },
        },
        game: {
          activeIds: ['game-1', 'game-2'],
          currentHandIds: ['game-1', 'game-2'],
          instances: {
            'game-1': pending('game-1'),
            'game-2': pending('game-2'),
          },
        },
      }),
    );
    expect(active).toEqual([
      { label: 'Me', value: '70' },
      { label: 'Opp', value: '30' },
      { label: 'Hand 1', value: '100' },
      { label: 'Hand 2', value: '100' },
    ]);

    const partiallyResolvedGroup = selectStatusBarBalances(
      createSessionModel({
        channel: {
          status: {
            ...INITIAL_CHANNEL_STATUS_MODEL,
            state: 'Active',
            ourBalance: '85',
            theirBalance: '15',
            gameAllocated: '20',
          },
        },
        game: {
          activeIds: ['game-2'],
          currentHandIds: ['game-1', 'game-2'],
          instances: {
            'game-1': ended('game-1', '80'),
            'game-2': pending('game-2'),
          },
        },
      }),
    );
    expect(partiallyResolvedGroup).toEqual([
      { label: 'Me', value: '85' },
      { label: 'Opp', value: '15' },
      { label: 'Hand 2', value: '100' },
    ]);

    const bothResolved = selectStatusBarBalances(
      createSessionModel({
        channel: {
          status: {
            ...INITIAL_CHANNEL_STATUS_MODEL,
            state: 'Active',
            ourBalance: '85',
            theirBalance: '15',
            gameAllocated: '0',
          },
        },
        game: {
          currentHandIds: ['game-1', 'game-2'],
          instances: {
            'game-1': ended('game-1', '80'),
            'game-2': ended('game-2', '20'),
          },
        },
      }),
    );
    expect(bothResolved).toEqual([
      { label: 'Me', value: '85' },
      { label: 'Opp', value: '15' },
    ]);

    const onChainSplits = selectStatusBarBalances(
      createSessionModel({
        channel: {
          status: {
            ...INITIAL_CHANNEL_STATUS_MODEL,
            state: 'Unrolling',
            ourBalance: '85',
            theirBalance: '15',
            gameAllocated: '0',
          },
        },
        game: {
          activeIds: [],
          currentHandIds: ['game-1', 'game-2'],
          instances: {
            'game-1': ended('game-1', '80'),
            'game-2': ended('game-2', '20'),
          },
        },
      }),
    );
    expect(onChainSplits).toEqual([
      { label: 'Me', value: '85' },
      { label: 'Opp', value: '15' },
      { label: 'Hand 1', value: '80', value2: '20' },
      { label: 'Hand 2', value: '20', value2: '80' },
    ]);

    const stale = selectStatusBarBalances(
      createSessionModel({
        channel: {
          status: {
            ...INITIAL_CHANNEL_STATUS_MODEL,
            state: 'ResolvedStale',
            ourBalance: '60',
            theirBalance: '40',
          },
        },
        game: {
          activeIds: ['game-1'],
          currentHandIds: ['game-1', 'game-2'],
          instances: {
            'game-1': pending('game-1'),
            'game-2': {
              ...pending('game-2'),
              presentation: 'ended',
              terminal: {
                type: 'game-error',
                outcome: null,
                label: 'Missing from stale unroll',
                myReward: null,
                rewardCoinHex: null,
              },
            },
          },
        },
      }),
    );
    expect(stale).toEqual([
      { label: 'Me', value: '60' },
      { label: 'Opp', value: '40' },
      { label: 'Hand 1', value: '100' },
    ]);

    const malformedReward = selectStatusBarBalances(
      createSessionModel({
        channel: {
          status: {
            ...INITIAL_CHANNEL_STATUS_MODEL,
            state: 'Active',
            ourBalance: '85',
            theirBalance: '15',
            gameAllocated: '0',
          },
        },
        game: {
          currentHandIds: ['game-1'],
          instances: { 'game-1': ended('game-1', '101') },
        },
      }),
    );
    expect(malformedReward).toEqual([
      { label: 'Me', value: '85' },
      { label: 'Opp', value: '15' },
    ]);

    const clean = selectStatusBarBalances(
      createSessionModel({
        channel: {
          status: {
            ...INITIAL_CHANNEL_STATUS_MODEL,
            state: 'ResolvedClean',
            ourBalance: '60',
            theirBalance: '40',
          },
        },
      }),
    );
    expect(clean).toEqual([
      { label: 'Me', value: '60' },
      { label: 'Opp', value: '40' },
    ]);

    const errored = selectStatusBarBalances(
      createSessionModel({
        channel: {
          status: {
            ...INITIAL_CHANNEL_STATUS_MODEL,
            state: 'Failed',
            ourBalance: '60',
            theirBalance: '40',
          },
        },
      }),
    );
    expect(errored).toEqual([
      { label: 'Me', value: '0' },
      { label: 'Opp', value: '?' },
    ]);
  });
});
