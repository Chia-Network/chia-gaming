import {
  acceptedHandNeedsGameTabAttention,
  channelStateNeedsGameTabAttention,
  documentTitleFor,
  gameModelNeedsGameTabAttention,
  peerProposalIdNeedsGameTabAttention,
  sessionAwaitsOurMove,
} from '../gameTabAttention';
import { EMPTY_GAME_TERMINAL_MODEL, type GameProtocolPresentation } from '../session/types';
import { createSessionModel, INITIAL_CHANNEL_STATUS_MODEL } from '../session/model';
import type { ChannelStatus } from '../../types/ChiaGaming';

function gameWith(
  presentation: 'off-chain-my-turn' | 'off-chain-their-turn',
  handState: object,
  outcome: 'accept_settlement' | 'we_accepted' | 'settled_cleanly' | null = null,
) {
  const game = createSessionModel().game;
  return {
    ...game,
    handState: handState as never,
    instances: {
      '1': {
        id: '1',
        amount: '50',
        coinHex: null,
        presentation,
        terminal: { ...EMPTY_GAME_TERMINAL_MODEL, outcome },
      },
    },
  };
}

describe('gameTabAttention', () => {
  it('marks becoming our turn as attention without requiring a hand-state change', () => {
    const handState = {};
    expect(
      gameModelNeedsGameTabAttention(
        gameWith('off-chain-their-turn', handState),
        gameWith('off-chain-my-turn', handState),
      ),
    ).toBe(true);
  });

  it('marks a newly accepted hand without exposing it as a gameplay event', () => {
    expect(acceptedHandNeedsGameTabAttention(3, 4, ['7'])).toBe(true);
    expect(acceptedHandNeedsGameTabAttention(4, 4, ['7'])).toBe(false);
    expect(acceptedHandNeedsGameTabAttention(3, 4, [])).toBe(false);
  });

  it('marks settlement accepts as attention', () => {
    expect(
      gameModelNeedsGameTabAttention(
        gameWith('off-chain-their-turn', {}),
        gameWith('off-chain-their-turn', {}, 'accept_settlement'),
      ),
    ).toBe(true);
    expect(
      gameModelNeedsGameTabAttention(
        gameWith('off-chain-their-turn', {}),
        gameWith('off-chain-their-turn', {}, 'we_accepted'),
      ),
    ).toBe(true);
  });

  it('skips messages, rejections, and non-accept settlements', () => {
    expect(
      gameModelNeedsGameTabAttention(
        gameWith('off-chain-their-turn', {}),
        gameWith('off-chain-their-turn', {}),
      ),
    ).toBe(false);
    expect(
      gameModelNeedsGameTabAttention(
        gameWith('off-chain-their-turn', {}),
        gameWith('off-chain-their-turn', {}, 'settled_cleanly'),
      ),
    ).toBe(false);
  });

  it('marks shutdown and on-chain channel states as attention', () => {
    expect(channelStateNeedsGameTabAttention('ShuttingDown')).toBe(true);
    expect(channelStateNeedsGameTabAttention('ShutdownTransactionPending')).toBe(true);
    expect(channelStateNeedsGameTabAttention('GoingOnChain')).toBe(true);
    expect(channelStateNeedsGameTabAttention('Unrolling')).toBe(true);
    expect(channelStateNeedsGameTabAttention('Active')).toBe(false);
    expect(channelStateNeedsGameTabAttention('ResolvedClean')).toBe(false);
  });

  it('marks new or replaced peer proposal ids as attention', () => {
    expect(peerProposalIdNeedsGameTabAttention(null, '5')).toBe(true);
    expect(peerProposalIdNeedsGameTabAttention('5', '7')).toBe(true);
    expect(peerProposalIdNeedsGameTabAttention('5', '5')).toBe(false);
    expect(peerProposalIdNeedsGameTabAttention('5', null)).toBe(false);
    expect(peerProposalIdNeedsGameTabAttention(null, null)).toBe(false);
  });
});

describe('sessionAwaitsOurMove', () => {
  function modelWith(
    presentation: GameProtocolPresentation,
    state: ChannelStatus = 'Active',
    options: { active?: boolean; ended?: boolean } = {},
  ) {
    return createSessionModel({
      channel: { status: { ...INITIAL_CHANNEL_STATUS_MODEL, state } },
      game: {
        activeIds: options.active === false ? [] : ['1'],
        currentHandIds: ['1'],
        instances: {
          '1': {
            id: '1',
            amount: '50',
            coinHex: null,
            presentation,
            terminal: options.ended
              ? { ...EMPTY_GAME_TERMINAL_MODEL, type: 'settled' as const }
              : EMPTY_GAME_TERMINAL_MODEL,
          },
        },
      },
    });
  }

  it('is true when an active game waits for our move off-chain or on-chain', () => {
    expect(sessionAwaitsOurMove(modelWith('off-chain-my-turn'))).toBe(true);
    expect(sessionAwaitsOurMove(modelWith('on-chain-my-turn', 'ResolvedUnrolled'))).toBe(true);
  });

  it('is false on their turn, with no active game, or once the game has ended', () => {
    expect(sessionAwaitsOurMove(modelWith('off-chain-their-turn'))).toBe(false);
    expect(sessionAwaitsOurMove(modelWith('playing-move'))).toBe(false);
    expect(sessionAwaitsOurMove(modelWith('off-chain-my-turn', 'Active', { active: false }))).toBe(
      false,
    );
    expect(sessionAwaitsOurMove(modelWith('off-chain-my-turn', 'Active', { ended: true }))).toBe(
      false,
    );
  });

  it('ignores turns while the unroll is still in flight', () => {
    expect(sessionAwaitsOurMove(modelWith('off-chain-my-turn', 'GoingOnChain'))).toBe(false);
    expect(sessionAwaitsOurMove(modelWith('on-chain-my-turn', 'Unrolling'))).toBe(false);
  });
});

describe('documentTitleFor', () => {
  it('prefixes the title only while a move is waiting', () => {
    expect(documentTitleFor('Chia Gaming', true)).toBe('(1) Your move \u00b7 Chia Gaming');
    expect(documentTitleFor('Chia Gaming', false)).toBe('Chia Gaming');
  });
});
