import { decodeDurableApplicationState } from '../session/persistence';
import { decodeChannelFundingEntry } from '../session/channelFundingValidation';
import type { DurableApplicationState } from '../session/saveEnvelope';
import type { ChannelFundingEntry } from '../session/channelFundingStore';
import type { FeeAttachment } from '../session/feeAttachmentStore';
import { activeSave, baseSave, TERMINAL_INSTANCE } from './session_save_envelope.fixtures';

const scope = {
  provider: 'walletconnect' as const,
  fingerprint: '123',
  chainId: 'chia:testnet11',
};

const obligation: ChannelFundingEntry = {
  owner: {
    installationPlayerId: 'player',
    peerSessionId: 'peer-session',
    providerScope: scope,
  },
  purpose: { kind: 'funding', operationId: 'funding-1' },
  stage: 'awaiting-channel',
  providerReservationId: 'trade-1',
  request: {
    kind: 'funding',
    canonical: { amount: '100', fee: '0', conditions: [] },
  },
  reason: '',
};

const creatingFee: FeeAttachment = {
  owner: {
    installationPlayerId: 'player',
    peerSessionId: 'peer-session',
    providerScope: scope,
  },
  submissionId: 'fee-creating',
  stage: 'creating',
  disposition: 'active',
  recoveryId: 'recovery-1',
  request: {
    kind: 'fee',
    uniqueId: 'submission-1',
    fee: 10n,
    concurrentSpendCoinId: '01'.repeat(32),
  },
  reason: '',
};

const uncertainCancellation: FeeAttachment = {
  owner: {
    installationPlayerId: 'player',
    peerSessionId: 'peer-session',
    providerScope: scope,
  },
  submissionId: 'fee-cancelling',
  stage: 'best-effort-cancellation-uncertain',
  providerReservationId: 'trade-cancelling',
  lastAttemptEpoch: 3n,
  reason: 'response-lost',
};

const fundingRequest = {
  kind: 'funding' as const,
  canonical: { amount: '100', fee: '0', conditions: [] },
};

const walletStageFixtures: Array<{
  slice: 'channelFundingOperations' | 'feeAttachments';
  entry: ChannelFundingEntry | FeeAttachment;
}> = [
  {
    slice: 'channelFundingOperations',
    entry: {
      owner: obligation.owner,
      purpose: { kind: 'funding', operationId: 'funding-creating' },
      stage: 'creating',
      disposition: 'active',
      recoveryId: 'funding-recovery',
      request: fundingRequest,
      reason: '',
    },
  },
  {
    slice: 'channelFundingOperations',
    entry: {
      owner: obligation.owner,
      purpose: { kind: 'funding', operationId: 'funding-uncertain' },
      stage: 'best-effort-uncertain',
      disposition: 'active',
      request: fundingRequest,
      lastAttemptEpoch: 2n,
      reason: '',
    },
  },
  { slice: 'feeAttachments', entry: creatingFee },
  {
    slice: 'feeAttachments',
    entry: {
      owner: obligation.owner,
      submissionId: 'fee-uncertain',
      stage: 'best-effort-uncertain',
      disposition: 'active',
      request: creatingFee.request,
      lastAttemptEpoch: 2n,
      reason: 'response-lost',
    },
  },
  { slice: 'channelFundingOperations', entry: obligation },
  {
    slice: 'feeAttachments',
    entry: {
      owner: obligation.owner,
      submissionId: 'fee-reserved',
      stage: 'reserved',
      providerReservationId: 'trade-reserved',
      reason: '',
    },
  },
  {
    slice: 'feeAttachments',
    entry: {
      owner: obligation.owner,
      submissionId: 'fee-replay',
      stage: 'retained-for-replay',
      providerReservationId: 'trade-replay',
      reason: '',
    },
  },
  {
    slice: 'channelFundingOperations',
    entry: {
      owner: obligation.owner,
      purpose: { kind: 'funding', operationId: 'funding-cancel' },
      stage: 'cancel-required',
      providerReservationId: 'trade-cancel',
      reason: obligation.reason,
    },
  },
  {
    slice: 'channelFundingOperations',
    entry: {
      owner: obligation.owner,
      purpose: { kind: 'funding', operationId: 'funding-cancellation-uncertain' },
      stage: 'best-effort-cancellation-uncertain',
      providerReservationId: 'trade-funding-cancellation-uncertain',
      lastAttemptEpoch: 3n,
      reason: '',
    },
  },
  {
    slice: 'feeAttachments',
    entry: {
      owner: obligation.owner,
      submissionId: 'fee-cancel-required',
      stage: 'cancel-required',
      providerReservationId: 'trade-fee-cancel-required',
      reason: '',
    },
  },
  { slice: 'feeAttachments', entry: uncertainCancellation },
  {
    slice: 'channelFundingOperations',
    entry: {
      owner: obligation.owner,
      purpose: { kind: 'funding', operationId: 'funding-cancelling' },
      stage: 'cancelling',
      providerReservationId: 'trade-cancelling-exact',
      recoveryId: 'recovery-cancelling',
      reason: obligation.reason,
    },
  },
  {
    slice: 'feeAttachments',
    entry: {
      owner: obligation.owner,
      submissionId: 'fee-cancelling-exact',
      stage: 'cancelling',
      providerReservationId: 'trade-fee-cancelling-exact',
      recoveryId: 'recovery-fee-cancelling',
      reason: '',
    },
  },
];

function completeAggregate(): DurableApplicationState {
  return activeSave({
    walletProviderScope: scope,
    channelFundingOperations: [obligation],
    feeAttachments: [creatingFee, uncertainCancellation],
    rejectionTransports: [
      {
        kind: 'outbound-reject',
        peerId: 'peer',
        sessionId: 'ab'.repeat(16),
        messageNumber: 2n,
        remoteNumber: 1n,
        unackedMessages: [{ msgno: 2n, msg: new Uint8Array([1, 2]) }],
        createdAt: 1,
      },
    ],
  });
}

function expectWholeRootRejection(
  mutate: (state: any) => void,
  source: DurableApplicationState = completeAggregate(),
): void {
  const state: any = structuredClone(source);
  mutate(state);
  expect(() => decodeDurableApplicationState(state)).toThrow();
}

describe('DurableApplicationState strict validation', () => {
  it('accepts a funding input with a variable-length encoded coin amount', () => {
    const input = {
      coin_name: 'aa'.repeat(32),
      coin_string: 'bb'.repeat(32) + 'cc'.repeat(32) + '16cb4b6dec',
    };
    const entry: ChannelFundingEntry = {
      ...obligation,
      request: {
        ...obligation.request,
        canonical: { ...obligation.request.canonical, max_height: '5006111' },
      },
      inputs: [input],
    };
    expect(decodeChannelFundingEntry(entry)).toEqual(entry);
  });

  it('round-trips no-session state as the same aggregate root', () => {
    const state = baseSave();
    expect(decodeDurableApplicationState(state).save).toEqual(state);
  });

  it('round-trips session, split channel funding operations, and rejection transports exactly', () => {
    const state = completeAggregate();
    expect(decodeDurableApplicationState(state).save).toEqual(state);
  });

  it.each([
    ['root version', (state: any) => (state.version = 0n)],
    ['common identity', (state: any) => (state.identity.playerId = 7)],
    ['session payload', (state: any) => (state.session.live.messageNumber = -1n)],
    ['funding operation', (state: any) => (state.channelFundingOperations[0].stage = 'unknown')],
    ['rejection transport', (state: any) => (state.rejectionTransports[0].sessionId = 'bad')],
  ])('rejects corruption in %s as whole-root corruption', (_label, corrupt) => {
    expectWholeRootRejection(corrupt);
  });

  it.each([
    [
      'membership outside the current hand',
      (state: any) => (state.session.presentation.currentHandGameIds = []),
      /active game game-1 is not in currentHandGameIds/,
    ],
    [
      'a missing keyed instance',
      (state: any) => delete state.session.presentation.gameInstances['game-1'],
      /game game-1 is missing its keyed instance/,
    ],
    [
      'an unrelated keyed instance',
      (state: any) => {
        state.session.presentation.gameInstances.unrelated = {
          ...state.session.presentation.gameInstances['game-1'],
          id: 'unrelated',
        };
      },
      /game unrelated is an unrelated keyed instance/,
    ],
    [
      'terminal and presentation disagreement',
      (state: any) => (state.session.presentation.gameInstances['game-1'].presentation = 'ended'),
      /presentation and terminal state disagree/,
    ],
    [
      'a live hand without package state',
      (state: any) => (state.session.presentation.handState = null),
      /current hand is missing handState/,
    ],
    [
      'package-owned hand state that cannot restore',
      (state: any) => (state.session.presentation.handState.state = { malformed: true }),
      /handState cannot be restored/,
    ],
  ])('rejects %s in the current presentation format', (_label, corrupt, error) => {
    const state: any = structuredClone(activeSave());
    corrupt(state);
    expect(() => decodeDurableApplicationState(state)).toThrow(error);
  });

  it('rejects a terminal current hand without package state', () => {
    const state = baseSave({
      channelStatus: { state: 'ResolvedClean' },
      coinsOfInterest: [],
      currentHandGameIds: ['game-1'],
      currentHandOrigin: 'local',
      lastDisplayedGameId: 'game-1',
      activeGameType: 'calpoker',
      gameInstances: { 'game-1': TERMINAL_INSTANCE },
      handState: null,
    });

    expect(() => decodeDurableApplicationState(state)).toThrow(/current hand is missing handState/);
  });

  it.each([
    ['aggregate root', (state: any) => (state.unexpected = true)],
    ['identity', (state: any) => (state.identity.unexpected = true)],
    ['preferences', (state: any) => (state.preferences.unexpected = true)],
    ['history', (state: any) => (state.history.unexpected = true)],
    ['session wrapper', (state: any) => (state.session.unexpected = true)],
    ['pairing', (state: any) => (state.session.pairing.unexpected = true)],
    ['live', (state: any) => (state.session.live.unexpected = true)],
    ['presentation', (state: any) => (state.session.presentation.unexpected = true)],
    ['rejection', (state: any) => (state.rejectionTransports[0].unexpected = true)],
  ])('rejects an unknown key in %s at the whole-root boundary', (_label, mutate) => {
    expectWholeRootRejection(mutate);
  });

  it('keeps card decks only for games that offer them', () => {
    const state: any = structuredClone(completeAggregate());
    state.preferences.cardDecks = {
      calpoker: 'pixel',
      spacepoker: 'pixel',
      krunk: 'icons',
      'not-a-game': 'pixel',
    };
    expect(decodeDurableApplicationState(state).save.preferences.cardDecks).toEqual({
      calpoker: 'pixel',
    });
  });

  it('keeps saved card decks, including ones the app no longer ships', () => {
    const source = completeAggregate();
    expect(source.preferences).not.toHaveProperty('cardDecks');
    expect(decodeDurableApplicationState(source).save.preferences.cardDecks).toBeUndefined();
    const state: any = structuredClone(source);
    state.preferences.cardDecks = { calpoker: 'removed-deck' };
    expect(decodeDurableApplicationState(state).save.preferences.cardDecks).toEqual({
      calpoker: 'removed-deck',
    });
  });

  it.each([
    ['a list', ['pixel']],
    ['a non-string deck', { calpoker: 7 }],
    ['an oversized deck id', { calpoker: 'x'.repeat(65) }],
    ['an empty deck id', { calpoker: '' }],
    ['a deck id that is not a slug', { calpoker: 'pixel deck' }],
    ['a game type that is not a slug', { 'cal poker': 'pixel' }],
  ])('rejects card decks given as %s', (_label, cardDecks) => {
    expectWholeRootRejection((state) => (state.preferences.cardDecks = cardDecks));
  });

  it('rejects an unknown terminal key at the whole-root boundary', () => {
    const terminal = baseSave({
      channelStatus: {
        state: 'ResolvedClean',
        advisory: null,
        coin: null,
        our_balance: null,
        their_balance: null,
        game_allocated: null,
      },
      coinsOfInterest: [],
    });
    expect(decodeDurableApplicationState(terminal).save).toEqual(terminal);
    expectWholeRootRejection((state) => (state.session.terminal.unexpected = true), terminal);
  });

  it.each(walletStageFixtures.map(({ slice, entry }) => [entry.stage, slice, entry] as const))(
    'rejects an unknown %s provider-operation key at the whole-root boundary',
    (_stage, slice, entry) => {
      const state = activeSave({
        walletProviderScope: scope,
        channelFundingOperations: slice === 'channelFundingOperations' ? [entry] : [],
        feeAttachments: slice === 'feeAttachments' ? [entry] : [],
      });
      expect(decodeDurableApplicationState(state).save).toEqual(state);
      expectWholeRootRejection((corrupt) => (corrupt[slice][0].unexpected = true), state);
    },
  );

  it('rejects duplicate rejection identities', () => {
    const duplicateRejection = completeAggregate();
    duplicateRejection.rejectionTransports.push(
      structuredClone(duplicateRejection.rejectionTransports[0]),
    );
    expect(() => decodeDurableApplicationState(duplicateRejection)).toThrow(/duplicate/);
  });

  it('rejects operations stored in the wrong durable slice', () => {
    const fundingInFees = completeAggregate();
    fundingInFees.feeAttachments.push(fundingInFees.channelFundingOperations.pop()!);
    expect(() => decodeDurableApplicationState(fundingInFees)).toThrow(/invalid/);
  });

  it.each([
    ['channel funding', 'channelFundingOperations', obligation],
    [
      'fee attachment',
      'feeAttachments',
      {
        owner: obligation.owner,
        submissionId: 'fee-duplicate',
        stage: 'reserved',
        providerReservationId: 'fee-duplicate-reservation',
        reason: '',
      } satisfies FeeAttachment,
    ],
  ] as const)('rejects duplicate provider reservation ids within %s', (_label, slice, entry) => {
    const state = activeSave({
      walletProviderScope: scope,
      channelFundingOperations: slice === 'channelFundingOperations' ? [entry, entry] : [],
      feeAttachments: slice === 'feeAttachments' ? [entry, entry] : [],
    });
    expect(() => decodeDurableApplicationState(state)).toThrow(/duplicate/);
  });

  it('rejects duplicate provider reservation ids across durable slices', () => {
    const state = completeAggregate();
    state.feeAttachments.push({
      ...uncertainCancellation,
      providerReservationId: obligation.providerReservationId,
    });
    expect(() => decodeDurableApplicationState(state)).toThrow(/duplicate/);
  });

  it('preserves prior-wallet operations when the current session uses a different wallet', () => {
    const state = structuredClone(completeAggregate());
    state.walletContext = { provider: 'cloud', walletId: 'new-wallet' };
    expect(decodeDurableApplicationState(state).save).toEqual(state);
  });

  it.each([scope, { provider: 'cloud' as const, walletId: 'replacement' }])(
    'round-trips a replacement fee alongside its original-wallet cleanup with %j',
    (providerScope) => {
      const fees: FeeAttachment[] = [
        { ...creatingFee, disposition: 'cancel-on-create' },
        {
          owner: creatingFee.owner,
          submissionId: creatingFee.submissionId,
          stage: 'cancel-required',
          providerReservationId: 'late-old-fee',
          reason: 'superseded',
        },
        {
          owner: { ...creatingFee.owner, providerScope },
          submissionId: creatingFee.submissionId,
          stage: 'reserved',
          providerReservationId: 'replacement-fee',
          reason: '',
        },
      ];
      const state = activeSave({ walletProviderScope: providerScope, feeAttachments: fees });
      expect(decodeDurableApplicationState(state).save).toEqual(state);
    },
  );

  it.each([scope, { provider: 'cloud' as const, walletId: 'replacement' }])(
    'rejects two live fee owners for the same submission with %j',
    (providerScope) => {
      const state = activeSave({
        walletProviderScope: providerScope,
        feeAttachments: [
          creatingFee,
          {
            owner: { ...creatingFee.owner, providerScope },
            submissionId: creatingFee.submissionId,
            stage: 'reserved',
            providerReservationId: 'competing-live-fee',
            reason: '',
          },
        ],
      });
      expect(() => decodeDurableApplicationState(state)).toThrow(/duplicate/);
    },
  );

  it('keeps distinct retired fee requests separate from the current request', () => {
    const retired = { ...creatingFee, disposition: 'cancel-on-create' as const };
    const state = activeSave({
      walletProviderScope: scope,
      feeAttachments: [
        retired,
        { ...retired, recoveryId: 'another-old-request' },
        { ...creatingFee, recoveryId: 'current-request' },
      ],
    });
    expect(decodeDurableApplicationState(state).save).toEqual(state);
    state.feeAttachments.push(structuredClone(retired));
    expect(() => decodeDurableApplicationState(state)).toThrow(/duplicate/);
  });

  it('permits no session with unresolved channel funding operations', () => {
    const state = completeAggregate();
    state.session = null;
    expect(decodeDurableApplicationState(state).save).toEqual(state);
  });
});
