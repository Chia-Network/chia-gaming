import type { GameIntent, LiveGamePort } from '@games/host';
import type { CoinOfInterestEntry, SessionPhase } from '../../types/ChiaGaming';
import type { RegisteredGameHand } from '../gameRegistry';
import type { SessionMachineEvent } from './sessionMachineTypes';
import type { SessionModel } from './types';

export type SessionIntent = Extract<
  SessionMachineEvent,
  {
    type:
      | 'choose-same-terms'
      | 'reject-current-proposal'
      | 'open-compose'
      | 'set-compose-timeout'
      | 'select-compose-game'
      | 'submit-compose'
      | 'accept-review'
      | 'reject-review'
      | 'start-clean-shutdown'
      | 'go-on-chain'
      | 'dismiss-channel'
      | 'retry-channel'
      | 'dismiss-game-notification';
  }
>;

export interface SessionPresentation {
  model: SessionModel;
  phase: Exclude<SessionPhase, 'none'>;
  hand: RegisteredGameHand | null;
  coins: CoinOfInterestEntry[];
  channelReady: boolean;
  feeWalletCoinId?: string | null;
}

/**
 * Whether games may exchange ephemeral frames: only during off-chain play on
 * an activated channel. Once play goes on chain, frames stop in both
 * directions for good.
 */
export function ephemeralFramesOpen(
  presentation: Pick<SessionPresentation, 'phase' | 'channelReady'>,
): boolean {
  return presentation.channelReady && presentation.phase === 'off-chain';
}

/** `port` with only its play methods, for a game whose ephemeral frames are closed. */
export function withoutEphemeralFrames(port: LiveGamePort): LiveGamePort {
  return {
    isChannelReady: () => port.isChannelReady(),
    dispatch: (intent) => port.dispatch(intent),
  };
}

export type SessionFrontendEvent =
  | { type: 'batch-complete'; presentation: SessionPresentation }
  | { type: 'fee-wallet-wait'; coinId: string | null }
  | { type: 'terminal-retry' }
  | { type: 'publishing-policy'; nerfed: boolean }
  | { type: 'readiness'; ready: boolean };

/** View attachment has no ownership of the running session or its resources. */
export interface SessionFrontend {
  snapshot(): SessionPresentation;
  subscribe(listener: (event: SessionFrontendEvent) => void): () => void;
  dispatch(intent: SessionIntent): void;
  readonly game: LiveGamePort;
}

export type { GameIntent };

export interface TerminalSessionPresentation {
  model: SessionModel;
  myName?: string;
  opponentName?: string;
  iStarted: boolean;
  saveFailed?: boolean;
}
