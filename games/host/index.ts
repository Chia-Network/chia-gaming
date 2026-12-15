import type { ReactElement, Ref } from 'react';
import type { Program } from 'clvm-lib';

/** Compact settlement outcome ids (snake_case; match Rust `SettlementOutcome`). */
export type SettlementOutcome =
  | 'accept_settlement'
  | 'settled_cleanly'
  | 'opponent_timed_out'
  | 'forfeited_skipped_reveal'
  | 'lost'
  | 'forfeited_we_accepted'
  | 'we_accepted'
  | 'attempt_to_move_failed'
  | 'timed_out_waiting_for_our_move'
  | 'slashed_opponent'
  | 'opponent_slashed_us'
  | 'opponent_cheated';

const ALL_OUTCOMES: ReadonlySet<string> = new Set<SettlementOutcome>([
  'accept_settlement',
  'settled_cleanly',
  'opponent_timed_out',
  'forfeited_skipped_reveal',
  'lost',
  'forfeited_we_accepted',
  'we_accepted',
  'attempt_to_move_failed',
  'timed_out_waiting_for_our_move',
  'slashed_opponent',
  'opponent_slashed_us',
  'opponent_cheated',
]);

export function isSettlementOutcome(value: unknown): value is SettlementOutcome {
  return typeof value === 'string' && ALL_OUTCOMES.has(value);
}
export interface HandProposalBase {
  senderIsPlayerA: boolean;
  gameTimeout: bigint;
  parameters: ProposalParameterValue;
}

export type HandProposal = HandProposalBase & {
  gameType: string;
};

export interface PersistedGameState<T = unknown> {
  gameType: string;
  state: T;
}

export type ProposalParameterValue =
  null | boolean | bigint | string | Uint8Array | readonly ProposalParameterValue[];

/** Untrusted Bencodex proposal parameters → game-owned parameter record. */
export interface ProposalParameterCodec<TParams> {
  decode(value: unknown): TParams | null;
  encode(params: TParams): ProposalParameterValue;
}

export type GameIntent =
  | { type: 'state-changed' }
  | { type: 'make-move'; memberIndex: number; readable: Program | null }
  | { type: 'accept-settlement'; memberIndex: number }
  | { type: 'cheat'; memberIndex: number; moverShare: bigint };

export interface GameHandInitialization {
  members: readonly {
    playerAContribution: bigint;
    playerBContribution: bigint;
    ourTurn: boolean;
    readableParameters: Program;
  }[];
}

export interface GameActionRejection {
  tag: string;
  message: string;
}

export type GameUpdate =
  | {
      type: 'move-readable';
      memberIndex: number;
      readable: Program;
      moverShare: bigint;
    }
  | { type: 'message-readable'; memberIndex: number; readable: Program }
  | { type: 'move-rejected'; memberIndex: number }
  | { type: 'hand-ended'; memberIndex: number; outcome: SettlementOutcome | null };

export interface GameHandState<TState> {
  getState(): TState;
}

export interface GameHand<TState> extends GameHandState<TState> {
  receive(update: GameUpdate): void;
}

export type GameProposalFormResult<TParams> =
  | {
      ok: true;
      parameters: TParams;
    }
  | { ok: false; error: string };

export interface GameProposalFormHandle<TParams> {
  getProposal(): GameProposalFormResult<TParams>;
}

export interface GameProposalFormInitialValues<TParams> {
  parameters: TParams;
}

export interface HandProposalFormProps<TParams> {
  ref?: Ref<GameProposalFormHandle<TParams>>;
  disabled: boolean;
  maxPerHandMojos: bigint | null;
  currencyTicker?: string;
  defaultContribution: bigint;
  initialValues: GameProposalFormInitialValues<TParams> | null;
  onSubmit: () => void;
}

export interface LiveGamePort {
  isChannelReady(): boolean;
  dispatch(intent: GameIntent): GameActionRejection | void;
  /**
   * Best-effort data for the opponent's screen, at most 64 bytes. It is not
   * signed, saved or retried, so it must never affect play. The opponent and
   * the hub can read it: never send anything secret.
   *
   * Ephemeral frames exist only during off-chain play. Once the game goes on
   * chain, the host mounts a new port without `sendEphemeral` and
   * `onEphemeral`, and stops delivering frames in both directions. A game
   * should key its ephemeral effects on the port, and clear anything it shows
   * from them when the port changes.
   *
   * Returns false when the frame could not be sent.
   */
  sendEphemeral?(body: Uint8Array): boolean;
  /** Subscribes to the opponent's ephemeral frames; see `sendEphemeral`. */
  onEphemeral?(listener: (body: Uint8Array) => void): () => void;
}

export interface GameMountNames {
  myName?: string;
  opponentName?: string;
}

interface GameMountViewBase<THand extends GameHandState<unknown>> extends GameMountNames {
  hand: THand;
  /** Present exactly for packages that declare `cardDeckIds`. */
  cardDeck?: CardDeckChoice;
}

/**
 * The player's card deck for this game. The host saves it as a per-game
 * preference that lasts across hands and sessions; the game draws the cards and
 * offers the picker.
 */
export interface CardDeckChoice {
  /** One of the package's `cardDeckIds`, or undefined until the player picks one. */
  readonly id: string | undefined;
  /** Saves `id` for this game. Throws unless it is one of the package's `cardDeckIds`. */
  choose(id: string): void;
}

export type GameMountView<THand extends GameHandState<unknown>> =
  | (GameMountViewBase<THand> & {
      frozen: false;
      port: LiveGamePort;
      appendGameLog: (line: string) => void;
    })
  | (GameMountViewBase<THand> & { frozen: true });

export function requireLiveGameMount<THand extends GameHandState<unknown>>(
  view: GameMountView<THand>,
): Extract<GameMountView<THand>, { frozen: false }> {
  if (view.frozen) {
    throw new Error('Protocol commands require a live game mount');
  }
  return view;
}

export interface GameMountRegistration<THand extends GameHandState<unknown>> {
  render(view: GameMountView<THand>): ReactElement;
}

export interface GamePackageRegistration<
  TState,
  THand extends GameHand<TState>,
  TParams = unknown,
> {
  readonly displayName: string;
  /**
   * Ids of the card decks the player can choose between. The host saves the
   * choice for this game only and passes it to the mount as `cardDeck`.
   */
  readonly cardDeckIds?: readonly [string, ...string[]];
  createHand(init: GameHandInitialization): THand;
  restoreHand(savedState: unknown): THand;
  readonly proposalParameters: ProposalParameterCodec<TParams>;
  describeHandProposal(handProposal: HandProposal): string;
}
