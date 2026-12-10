import type {
  ChannelStatus,
  ChannelStatusPayload,
  CoinOfInterestEntry,
  PeerLiveness,
  SessionPhase,
} from '../../types/ChiaGaming';
import { sessionAwaitsOurMove } from '../gameTabAttention';
import type { PersistedGameState } from '@games/host';
import {
  DEFAULT_GAME_COIN_MODEL,
  INITIAL_GAME_TERMINAL_MODEL,
  ON_CHAIN_CHANNEL_STATES,
  gameInstanceView,
  unrollActionDetail,
  unrollActionLabel,
} from './presentation';
import { RESOLVED_CHANNEL_STATES, WINDING_DOWN_CHANNEL_STATES } from './normalization';
import type {
  BannerTone,
  BetweenHandModeModel,
  ChannelStatusModel,
  DashboardWait,
  GameCoinModel,
  GameDashboardViewModel,
  GameInstanceViewModel,
  GameTerminalModel,
  GameTurnState,
  HandStatus,
  PendingProposalModel,
  PendingProposalLifecycle,
  QueuedNotificationModel,
  RegisteredGameType,
  SessionModel,
  StatusBarBalanceSegment,
} from './types';
import { proposalOrigin } from './sessionMachineProposals';

/** Shared empty dashboard fields; setupPending / no-session override labels + action. */
export const EMPTY_DASHBOARD_VIEW_BASE: Omit<
  GameDashboardViewModel,
  'bannerTone' | 'channelStatusLabel' | 'actionLabel' | 'actionEnabled' | 'actionKind'
> = {
  modeLabel: null,
  wait: null,
  channelDetail: null,
  havePotato: false,
  handStatusLabel: 'No hand',
  handDetail: null,
  lifecycleRows: [],
};

export function selectPendingProposal(
  model: SessionModel,
  id: string,
): PendingProposalModel | null {
  return model.betweenHand.pendingProposals.find((proposal) => proposal.id === id) ?? null;
}

export function selectProposalByLifecycle(
  model: SessionModel,
  lifecycle: PendingProposalLifecycle,
): PendingProposalModel | null {
  return (
    model.betweenHand.pendingProposals.find((proposal) => proposal.lifecycle === lifecycle) ?? null
  );
}

export function selectIncomingProposal(model: SessionModel): PendingProposalModel | null {
  return (
    selectProposalByLifecycle(model, 'peer-review') ??
    selectProposalByLifecycle(model, 'peer-cached') ??
    selectProposalByLifecycle(model, 'peer-accept-queued') ??
    null
  );
}

export function selectIProposedHand(model: SessionModel): boolean {
  if (model.game.currentHandOrigin !== null) {
    return model.game.currentHandOrigin === 'local';
  }
  if (model.game.currentHandIds.length > 0) {
    throw new Error('Game model invariant broken: current hand is missing its origin');
  }
  const proposal =
    selectProposalByLifecycle(model, 'peer-review') ??
    selectProposalByLifecycle(model, 'peer-cached') ??
    selectProposalByLifecycle(model, 'peer-accept-queued') ??
    selectProposalByLifecycle(model, 'local-outgoing') ??
    selectProposalByLifecycle(model, 'local-cancel-queued');
  return proposal ? proposalOrigin(proposal) === 'local' : false;
}

/**
 * Per-game on-chain classifications become authoritative only once the unroll
 * result can no longer be preempted. This branch reports that boundary as a
 * resolved unroll, not as a separate "done unrolling" lifecycle state.
 */
const UNROLL_COMPLETED_HAND_STATES = new Set<ChannelStatus>(['ResolvedUnrolled', 'ResolvedStale']);

export const PRE_ACTIVE_CHANNEL_STATES = new Set<ChannelStatus>([
  'Handshaking',
  'WaitingForHeightToOffer',
  'WaitingForHeightToAccept',
  'OurWalletMakingOffer',
  'OurWalletMakingOfferAcceptance',
  'OfferSent',
  'TransactionPending',
]);

type TerminalChannelSnapshot =
  | Pick<ChannelStatusModel, 'state' | 'sessionDisposition'>
  | {
      state: ChannelStatusPayload['state'];
      session_disposition?: ChannelStatusPayload['session_disposition'];
    };

export function isTerminalChannelSnapshot(
  status: TerminalChannelSnapshot | null | undefined,
): boolean {
  const sessionDisposition =
    status &&
    ('sessionDisposition' in status ? status.sessionDisposition : status.session_disposition);
  return (
    sessionDisposition !== 'AwaitOutboundTerminal' &&
    (sessionDisposition === 'Abandoned' ||
      (status !== null && status !== undefined && RESOLVED_CHANNEL_STATES.has(status.state)))
  );
}

export function isPreActiveChannelStatus(state: string | null | undefined): boolean {
  return (
    state === null || state === undefined || PRE_ACTIVE_CHANNEL_STATES.has(state as ChannelStatus)
  );
}

// States before the funding-commitment boundary: the local wallet has not yet
// sent its signed OFFER_MOD offer, so no funds can be committed and a peer that
// becomes unreachable can safely cancel the attempt. Once `OfferSent` /
// `TransactionPending` is reached the channel may form regardless of the peer
// link (see `dashboardActionFor`, which projects Waiting/Abandon rather than
// Cancel for those states), so a delivery_failure there must degrade, not
// cancel. This is deliberately narrower than `PRE_ACTIVE_CHANNEL_STATES`.
export const PRE_COMMITMENT_CHANNEL_STATES = new Set<ChannelStatus>([
  'Handshaking',
  'WaitingForHeightToOffer',
  'WaitingForHeightToAccept',
  'OurWalletMakingOffer',
  'OurWalletMakingOfferAcceptance',
]);

export function isPreCommitmentChannelStatus(state: string | null | undefined): boolean {
  return (
    state === null ||
    state === undefined ||
    PRE_COMMITMENT_CHANNEL_STATES.has(state as ChannelStatus)
  );
}

const CHANNEL_STATUS_LABELS: Record<ChannelStatus, string> = {
  Handshaking: 'Handshaking',
  WaitingForHeightToOffer: 'Waiting For Height To Offer',
  WaitingForHeightToAccept: 'Waiting For Height To Accept',
  OurWalletMakingOffer: 'Our Wallet Making Offer',
  OurWalletMakingOfferAcceptance: 'Our Wallet Making Offer Acceptance',
  OfferSent: 'Offer Sent',
  TransactionPending: 'Making Channel',
  Active: 'Active',
  ShuttingDown: 'Shutting Down',
  ShutdownTransactionPending: 'Shutting Down',
  GoingOnChain: 'Going On Chain',
  Unrolling: 'Unrolling',
  ResolvedClean: 'Finalizing clean shutdown',
  ResolvedUnrolled: 'Unrolled to chain',
  ResolvedStale: 'Unrolled to chain',
  Failed: 'Failed',
};

const HAND_STATUS_LABELS: Record<HandStatus, string> = {
  none: 'No hand',
  active: 'Active',
  'their-turn': 'Their turn',
  'our-turn': 'Your turn',
  'playing-move': 'Playing move',
  'replaying-move': 'Replaying move',
  slashing: 'Slashing cheater',
  'submitting-timeout': 'Submitting timeout claim',
  finishing: 'Finishing',
  'finishing-waiting-timeout': 'Finalizing waiting for timeout',
  'finishing-spending': 'Finalizing spending',
  ended: 'Ended',
};

export function isWindingDownChannelStatus(state: ChannelStatus): boolean {
  return WINDING_DOWN_CHANNEL_STATES.has(state);
}

export function selectSessionPhase(
  model: SessionModel,
  hostOnChain = false,
): Exclude<SessionPhase, 'none'> {
  if (model.channel.status.sessionDisposition === 'Abandoned') return 'resolved';
  if (model.channel.status.sessionDisposition === 'AwaitOutboundTerminal') return 'off-chain';
  if (
    (model.channel.status.state === 'ResolvedUnrolled' ||
      model.channel.status.state === 'ResolvedStale') &&
    model.game.activeIds.length > 0
  ) {
    return 'on-chain';
  }
  if (isTerminalChannelSnapshot(model.channel.status)) return 'resolved';
  // `go_on_chain` reports success synchronously, but the authoritative
  // GoingOnChain notification follows through the asynchronous event queue.
  // The controller-only result prevents that gap from downgrading Shell back
  // to off-chain; it is intentionally never persisted.
  if (hostOnChain) return 'on-chain';
  if (model.channel.status.state === 'ShutdownTransactionPending') return 'off-chain';
  if (isWindingDownChannelStatus(model.channel.status.state)) {
    return 'on-chain';
  }
  return 'off-chain';
}

export function selectRestoreBlocked(model: SessionModel): boolean {
  return model.restore.restoring && model.restore.status !== 'restored';
}

export function selectShouldAdvertiseAvailable(model: SessionModel, phase: SessionPhase): boolean {
  return !selectRestoreBlocked(model) && (phase === 'none' || phase === 'resolved');
}

export function selectDisplayGameId(model: SessionModel): string | null {
  return model.game.activeIds[0] ?? model.game.lastDisplayedId;
}

export function selectDisplayedGameInstance(model: SessionModel): GameInstanceViewModel | null {
  const id = selectDisplayGameId(model);
  const instance = id === null ? null : model.game.instances[id];
  return instance ? gameInstanceView(instance) : null;
}

export function selectBetweenHands(model: SessionModel): boolean {
  return model.game.handKey > 0 && model.game.activeIds.length === 0;
}

export function selectDashboardCoins(
  model: SessionModel,
  coins: readonly CoinOfInterestEntry[],
): CoinOfInterestEntry[] {
  return coins.flatMap((coin) => {
    const gameId = coin.game_id;
    if (!gameId || !coin.game_coin_kind) return [{ ...coin }];
    const handIndex = model.game.currentHandIds.indexOf(gameId);
    if (handIndex < 0) return [{ ...coin }];
    const inputSuffix = coin.label.endsWith(' (input)') ? ' (input)' : '';
    const expectedPrefix = coin.label.startsWith('Expected output from ')
      ? 'Expected output from '
      : '';
    return [
      {
        ...coin,
        label: `${expectedPrefix}Hand ${handIndex + 1} ${coin.game_coin_kind === 'reward' ? 'reward coin' : 'coin'}${inputSuffix}`,
      },
    ];
  });
}

/**
 * A compose/review dialog leaves the completed hand mounted beneath it so the
 * terminal presentation remains visible and preserves its local state. The
 * background must be inert while the modal owns interaction and focus.
 */
export function selectInertGameInterfaceForBetweenHandDialog(
  betweenHands: boolean,
  betweenHandMode: BetweenHandModeModel,
  hasReviewPeerProposal: boolean,
  overlayIsActive: boolean,
): boolean {
  return (
    overlayIsActive &&
    betweenHands &&
    (betweenHandMode === 'compose-proposal' ||
      (betweenHandMode === 'review-incoming-proposal' && hasReviewPeerProposal))
  );
}

export interface ShellViewModel {
  restoreBlocked: boolean;
  canAdvertiseAvailable: boolean;
  sessionError: boolean;
}

export function selectShellView(model: SessionModel, phase: SessionPhase): ShellViewModel {
  const restoreBlocked = selectRestoreBlocked(model);
  return {
    restoreBlocked,
    canAdvertiseAvailable: selectShouldAdvertiseAvailable(model, phase),
    sessionError: model.restore.status === 'failed',
  };
}

/** True while a cooperative close is in flight (not yet terminal). */
export function isCleanShutdownInProgress(model: SessionModel | null): boolean {
  if (!model) return false;
  const state = model.channel.status.state;
  return (
    model.channel.cleanShutdownStarted ||
    state === 'ShuttingDown' ||
    state === 'ShutdownTransactionPending'
  );
}

/**
 * Game-tab pipe mark. A live session counts as connected, including handshake
 * before the first keepalive (`peerLiveness === null`). Degraded pings stay
 * connected; `dead` or no/resolved session is disconnected.
 */
export function selectGameTabConnected(args: {
  sessionPhase: SessionPhase;
  peerLiveness: PeerLiveness;
}): boolean {
  const { sessionPhase, peerLiveness } = args;
  if (sessionPhase === 'none' || sessionPhase === 'resolved') return false;
  if (peerLiveness === 'dead') return false;
  return true;
}

export interface GameDashboardSelectorOptions {
  hasSession?: boolean;
  sessionFinalized?: boolean;
  setupPending?: boolean;
  actionsBlocked?: boolean;
  cleanShutdownGraceActive?: boolean;
  abandonEnabled?: boolean;
  peerLiveness?: PeerLiveness;
  sessionConsentPending?: boolean;
  feeWalletCoinId?: string | null;
  coins?: readonly CoinOfInterestEntry[];
}

function isOnChainBanner(model: SessionModel): boolean {
  const state = model.channel.status.state;
  if (state === 'GoingOnChain' || state === 'Unrolling') return true;
  return (
    (state === 'ResolvedUnrolled' || state === 'ResolvedStale') && model.game.activeIds.length > 0
  );
}

function selectBannerTone(
  model: SessionModel | null,
  options: GameDashboardSelectorOptions,
): BannerTone {
  if (options.setupPending) {
    return 'playing';
  }
  if (!model || options.hasSession === false) return 'idle';
  if (isOnChainBanner(model)) return 'on-chain';
  if (isTerminalChannelSnapshot(model.channel.status)) return 'ended';
  // Initial consent can wait without a peer keepalive sender. A signed close
  // waiting for chain confirmation no longer needs peer cooperation.
  if (
    model.channel.status.state === 'Handshaking' ||
    model.channel.status.state === 'ShutdownTransactionPending'
  )
    return 'playing';
  if (options.peerLiveness === 'degraded') return 'pings-bad';
  return 'playing';
}

function channelStatusLabel(channel: ChannelStatusModel, sessionFinalized: boolean): string {
  if (channel.sessionDisposition === 'Abandoned') return 'Abandoned';
  if (channel.sessionDisposition === 'AwaitOutboundTerminal') return 'Waiting for Peer';
  if (sessionFinalized) {
    if (channel.state === 'ResolvedClean') return 'Clean shutdown successful';
    if (UNROLL_COMPLETED_HAND_STATES.has(channel.state)) return 'All games complete';
  }
  return unrollActionLabel(channel) ?? CHANNEL_STATUS_LABELS[channel.state];
}

function channelStatusDetail(model: SessionModel): string | null {
  const channel = model.channel.status;
  if (channel.sessionDisposition === 'Abandoned') {
    return channel.advisory ?? 'Session abandoned';
  }
  if (channel.sessionDisposition === 'AwaitOutboundTerminal') {
    return channel.advisory ?? 'Waiting for peer to acknowledge close';
  }
  const unrollDetail = unrollActionDetail(channel);
  if (unrollDetail) {
    return channel.advisory ? `${unrollDetail}: ${channel.advisory}` : unrollDetail;
  }
  switch (channel.state) {
    case 'Active':
      if (channel.stateNumber != null) {
        const stateDetail = `state ${channel.stateNumber}`;
        return channel.advisory ? `${stateDetail}: ${channel.advisory}` : stateDetail;
      }
      return channel.advisory;
    case 'ResolvedStale':
      return channel.advisory ? `Stale channel state: ${channel.advisory}` : 'Stale channel state';
    case 'Failed':
      return channel.advisory ?? model.restore.error ?? 'Channel failed';
    default:
      return channel.advisory;
  }
}

function selectHandStatus(model: SessionModel): HandStatus {
  if (model.game.activeIds.length === 0) {
    return 'none';
  }
  const displayed = selectDisplayedGameInstance(model);
  const terminal = displayed?.terminal ?? INITIAL_GAME_TERMINAL_MODEL;
  const coin = displayed?.coin ?? DEFAULT_GAME_COIN_MODEL;
  if (terminal.type !== 'none' || coin.turnState === 'ended') {
    return 'ended';
  }
  // The unroll commitment can still be preempted while GoingOnChain or
  // Unrolling. Per-game coin/turn classifications are not authoritative until
  // the unroll coin resolves, irrespective of asynchronous coin-id enrichment.
  if (!UNROLL_COMPLETED_HAND_STATES.has(model.channel.status.state)) {
    return 'active';
  }
  if (ON_CHAIN_CHANNEL_STATES.has(model.channel.status.state)) {
    switch (coin.turnState) {
      case 'my-turn':
        return 'our-turn';
      // We detected the opponent's illegal on-chain move and are now resolving
      // the slash; surface that explicitly rather than a generic "our turn".
      case 'opponent-illegal-move':
        return 'slashing';
      case 'submitting-timeout':
        return 'submitting-timeout';
      case 'their-turn':
        return 'their-turn';
      case 'playing-on-chain':
        return 'playing-move';
      case 'replaying':
        return 'replaying-move';
      case 'finishing':
        return 'finishing';
      case 'finishing-waiting-timeout':
        return 'finishing-waiting-timeout';
      case 'finishing-spending':
        return 'finishing-spending';
    }
  }
  return 'active';
}

function collapsedHandStatusLabel(model: SessionModel): string {
  return HAND_STATUS_LABELS[selectHandStatus(model)];
}

function collapsedHandDetail(model: SessionModel): string | null {
  if (model.game.activeIds.length === 0) {
    return null;
  }
  const terminal = selectDisplayedGameInstance(model)?.terminal ?? INITIAL_GAME_TERMINAL_MODEL;
  if (terminal.type === 'none') {
    return null;
  }
  return terminal.label;
}

function instanceHandStatus(instance: GameInstanceViewModel): HandStatus {
  if (instance.terminal.type !== 'none' || instance.coin.turnState === 'ended') {
    return 'ended';
  }
  return instance.handStatus;
}

function instanceTerminalDetail(instance: GameInstanceViewModel): string | null {
  const terminal = instance.terminal;
  if (terminal.type === 'none') {
    return null;
  }
  return terminal.label;
}

function timeoutDetail(remaining: number | undefined): string | undefined {
  if (remaining === undefined) return undefined;
  return remaining === 1 ? '1 block until timeout' : `${remaining} blocks until timeout`;
}

function selectHandWait(status: HandStatus, remaining: number | undefined): DashboardWait {
  switch (status) {
    case 'our-turn':
      return { label: 'Your move', needsAction: true };
    case 'their-turn':
      return { label: 'Waiting for the peer to move', detail: timeoutDetail(remaining) };
    case 'finishing-waiting-timeout':
      return { label: 'Waiting for the timeout', detail: timeoutDetail(remaining) };
    default:
      return { label: 'Waiting for the blockchain' };
  }
}

function selectLifecycleRows(
  model: SessionModel,
  options: GameDashboardSelectorOptions,
): GameDashboardViewModel['lifecycleRows'] {
  if (!UNROLL_COMPLETED_HAND_STATES.has(model.channel.status.state)) {
    return [];
  }
  const multiple = model.game.currentHandIds.length > 1;
  return model.game.currentHandIds.flatMap((id, index) => {
    const stored = model.game.instances[id];
    if (!stored) return [];
    const instance = gameInstanceView(stored);
    if (instance.terminal.type !== 'none' || instance.coin.turnState === 'ended') {
      return [];
    }
    const status = instanceHandStatus(instance);
    const coin = options.coins?.find(
      (entry) =>
        entry.game_id === id &&
        entry.game_coin_kind === 'current' &&
        entry.timeout_blocks_remaining !== undefined,
    );
    const waitingForFeeWallet = options.coins?.some(
      (entry) =>
        entry.id === options.feeWalletCoinId &&
        entry.game_id === id &&
        entry.game_coin_kind === 'current',
    );
    return [
      {
        id,
        label: multiple ? `Hand ${index + 1}` : 'Hand',
        statusLabel: HAND_STATUS_LABELS[status],
        detail: instanceTerminalDetail(instance),
        wait: waitingForFeeWallet
          ? FEE_WALLET_WAIT
          : selectHandWait(status, coin?.timeout_blocks_remaining),
      },
    ];
  });
}

export const ABANDON_WAITING_STATES = new Set<ChannelStatus>([
  'OfferSent',
  'TransactionPending',
  'ShutdownTransactionPending',
  'GoingOnChain',
  'Unrolling',
  'ResolvedUnrolled',
  'ResolvedStale',
]);

export function isChannelAbandonable(
  status: ChannelStatusModel | null | undefined,
  abandonEnabled: boolean,
  hasActiveGames = false,
): boolean {
  return (
    status?.sessionDisposition !== 'AwaitOutboundTerminal' &&
    status?.sessionDisposition !== 'Abandoned' &&
    ((status?.state === 'ShuttingDown' && status.zeroPayout === true) ||
      (abandonEnabled &&
        status !== null &&
        status !== undefined &&
        ABANDON_WAITING_STATES.has(status.state) &&
        (!UNROLL_COMPLETED_HAND_STATES.has(status.state) || hasActiveGames)))
  );
}

function dashboardActionFor(
  model: SessionModel,
  cleanShutdownGraceActive: boolean,
  abandonEnabled: boolean,
): Pick<GameDashboardViewModel, 'actionLabel' | 'actionEnabled' | 'actionKind'> {
  if (
    (model.channel.status.state === 'ResolvedUnrolled' ||
      model.channel.status.state === 'ResolvedStale') &&
    model.game.activeIds.length > 0
  ) {
    if (isChannelAbandonable(model.channel.status, abandonEnabled, true)) {
      return { actionLabel: 'Abandon', actionEnabled: true, actionKind: 'abandon' };
    }
    return { actionLabel: 'Waiting', actionEnabled: false, actionKind: 'none' };
  }
  if (isTerminalChannelSnapshot(model.channel.status)) {
    return { actionLabel: 'Done', actionEnabled: false, actionKind: 'none' };
  }
  if (model.channel.status.sessionDisposition === 'AwaitOutboundTerminal') {
    return { actionLabel: 'Waiting', actionEnabled: false, actionKind: 'none' };
  }
  switch (model.channel.status.state) {
    case 'Handshaking':
    case 'WaitingForHeightToOffer':
    case 'WaitingForHeightToAccept':
    case 'OurWalletMakingOffer':
    case 'OurWalletMakingOfferAcceptance':
      return { actionLabel: 'Cancel', actionEnabled: true, actionKind: 'cancel' };
    case 'OfferSent':
    case 'TransactionPending':
      if (abandonEnabled) {
        return { actionLabel: 'Abandon', actionEnabled: true, actionKind: 'abandon' };
      }
      return { actionLabel: 'Waiting', actionEnabled: false, actionKind: 'none' };
    case 'Active':
      if (model.game.activeIds.length > 0) {
        return { actionLabel: 'Go On-Chain', actionEnabled: true, actionKind: 'go-on-chain' };
      }
      if (cleanShutdownGraceActive) {
        return { actionLabel: 'Waiting', actionEnabled: false, actionKind: 'none' };
      }
      return { actionLabel: 'Clean Shutdown', actionEnabled: true, actionKind: 'clean-shutdown' };
    case 'ShuttingDown':
      if (model.channel.status.zeroPayout) {
        return { actionLabel: 'Abandon', actionEnabled: true, actionKind: 'abandon' };
      }
      if (cleanShutdownGraceActive) {
        return { actionLabel: 'Waiting', actionEnabled: false, actionKind: 'none' };
      }
      return { actionLabel: 'Go On-Chain', actionEnabled: true, actionKind: 'go-on-chain' };
    case 'ShutdownTransactionPending':
      if (model.channel.status.zeroPayout) {
        return { actionLabel: 'Waiting', actionEnabled: false, actionKind: 'none' };
      }
      if (abandonEnabled) {
        return { actionLabel: 'Abandon', actionEnabled: true, actionKind: 'abandon' };
      }
      return { actionLabel: 'Waiting', actionEnabled: false, actionKind: 'none' };
    case 'GoingOnChain':
    case 'Unrolling':
      if (abandonEnabled) {
        return { actionLabel: 'Abandon', actionEnabled: true, actionKind: 'abandon' };
      }
      return { actionLabel: 'Waiting', actionEnabled: false, actionKind: 'none' };
    case 'ResolvedClean':
    case 'ResolvedUnrolled':
    case 'ResolvedStale':
    case 'Failed':
      return { actionLabel: 'Done', actionEnabled: false, actionKind: 'none' };
  }
}

const WALLET_APPROVAL: DashboardWait = {
  label: 'Approve in your wallet',
  detail: 'Check your wallet for a request to continue.',
  needsAction: true,
};

const FEE_WALLET_WAIT: DashboardWait = {
  label: 'Waiting for your wallet',
  detail: 'Check for a fee approval request.',
  needsAction: true,
};

function selectChannelWait(
  model: SessionModel,
  options: GameDashboardSelectorOptions,
  hasOnChainHands: boolean,
): DashboardWait | null {
  const channel = model.channel.status;
  if (options.feeWalletCoinId) return FEE_WALLET_WAIT;
  if (channel.sessionDisposition === 'Abandoned') return null;
  if (channel.sessionDisposition === 'AwaitOutboundTerminal') {
    return { label: 'Waiting for the peer to acknowledge the close' };
  }
  if (hasOnChainHands) return null;
  switch (channel.state) {
    case 'OurWalletMakingOffer':
    case 'OurWalletMakingOfferAcceptance':
      return WALLET_APPROVAL;
    case 'Handshaking':
    case 'OfferSent':
      return { label: 'Waiting for the peer to set up the game' };
    case 'WaitingForHeightToOffer':
    case 'WaitingForHeightToAccept':
      return { label: 'Waiting for the next block' };
    case 'TransactionPending':
      return { label: 'Waiting for the blockchain to confirm the channel' };
    case 'ShuttingDown':
      return { label: 'Waiting for the peer to agree to close' };
    case 'ShutdownTransactionPending':
      return { label: 'Waiting for the blockchain to confirm the close' };
    case 'GoingOnChain':
    case 'Unrolling':
      if (channel.semanticPhase === 'finishing_waiting_timeout') {
        const unroll = options.coins?.find(
          (coin) => coin.game_id === undefined && coin.timeout_blocks_remaining !== undefined,
        );
        return {
          label: 'Waiting for the channel timeout',
          detail: timeoutDetail(unroll?.timeout_blocks_remaining),
        };
      }
      return { label: 'Waiting for the blockchain' };
    case 'Active':
      if (sessionAwaitsOurMove(model)) return { label: 'Your move', needsAction: true };
      if (
        model.game.activeIds.some(
          (id) => model.game.instances[id]?.presentation === 'off-chain-their-turn',
        )
      ) {
        return { label: 'Waiting for the peer to move' };
      }
      if (model.game.activeIds.length > 0) return { label: 'Finishing the hand' };
      if (
        selectProposalByLifecycle(model, 'peer-review') ||
        selectProposalByLifecycle(model, 'peer-cached')
      ) {
        return { label: 'Respond to the peer’s proposal', needsAction: true };
      }
      if (selectProposalByLifecycle(model, 'local-outgoing')) {
        return { label: 'Waiting for the peer to respond to your proposal' };
      }
      if (selectProposalByLifecycle(model, 'peer-accept-queued')) {
        return { label: 'Waiting for the peer to start the hand' };
      }
      return { label: 'Choose how to play the next hand', needsAction: true };
    default:
      return null;
  }
}

function channelModeLabel(
  channel: ChannelStatusModel,
  tone: BannerTone,
  sessionFinalized: boolean,
): string {
  if (sessionFinalized) return 'Session complete';
  if (tone === 'ended') return 'Finalizing session';
  if (
    tone === 'on-chain' ||
    channel.state === 'WaitingForHeightToOffer' ||
    channel.state === 'WaitingForHeightToAccept' ||
    channel.state === 'TransactionPending' ||
    channel.state === 'ShutdownTransactionPending'
  ) {
    return 'On-chain · slower play';
  }
  if (PRE_ACTIVE_CHANNEL_STATES.has(channel.state)) return 'Setting up';
  if (channel.state === 'Active') return 'Off-chain · fast play';
  return 'Closing session';
}

export function selectGameDashboardView(
  model: SessionModel | null,
  options: GameDashboardSelectorOptions = {},
): GameDashboardViewModel {
  // setupPending must win even when a finished freeze model is still mounted.
  // Accepting a new session after a terminal display leaves that model in place
  // until retireTerminalDisplay runs after async replaceSession; without this
  // override the dashboard would keep a disabled Done action for that window.
  const bannerTone = selectBannerTone(model, options);
  if (options.setupPending) {
    return {
      ...EMPTY_DASHBOARD_VIEW_BASE,
      bannerTone,
      channelStatusLabel: 'Setting Up',
      modeLabel: 'Setting up',

      ...(options.actionsBlocked
        ? {
            actionLabel: 'Waiting' as const,
            actionEnabled: false,
            actionKind: 'none' as const,
          }
        : { actionLabel: 'Cancel', actionEnabled: true, actionKind: 'cancel' as const }),
    };
  }
  if (!model || options.hasSession === false) {
    return {
      ...EMPTY_DASHBOARD_VIEW_BASE,
      bannerTone,
      channelStatusLabel: 'No Session',
      wait: options.sessionConsentPending
        ? { label: 'Respond to the session invitation', needsAction: true }
        : null,
      actionLabel: 'No Session',
      actionEnabled: false,
      actionKind: 'none',
    };
  }

  const channel = model.channel.status;
  const action = options.actionsBlocked
    ? {
        actionLabel: 'Waiting' as const,
        actionEnabled: false,
        actionKind: 'none' as const,
      }
    : dashboardActionFor(
        model,
        options.cleanShutdownGraceActive ?? false,
        options.abandonEnabled ?? false,
      );

  const lifecycleRows = selectLifecycleRows(model, options);
  return {
    bannerTone,
    modeLabel: channelModeLabel(channel, bannerTone, options.sessionFinalized ?? false),
    wait: selectChannelWait(model, options, lifecycleRows.length > 0),
    channelStatusLabel: channelStatusLabel(channel, options.sessionFinalized ?? false),
    channelDetail: channelStatusDetail(model),
    havePotato: channel.havePotato === true,
    handStatusLabel: collapsedHandStatusLabel(model),
    handDetail: collapsedHandDetail(model),
    lifecycleRows,
    ...action,
  };
}

/// Derive the compact balance strip shown in the status bar header.
///
/// Layout starts with `Me` / `Opp`, followed by one segment per accepted game:
/// - `Me` / `Opp` are the channel's out-of-game balances.
/// - off-chain, only unresolved games show their individual total amount.
/// - on-chain, the current hand may show terminal player/opponent payout splits.
/// - Clean shutdown: no hand, so `Me`/`Opp` show the final balances ("change").
/// - Channel error: `Me 0` / `Opp ?`.
export function selectStatusBarBalances(
  model: SessionModel | null,
): StatusBarBalanceSegment[] | null {
  if (!model) {
    return null;
  }

  const channel = model.channel.status;

  if (channel.state === 'Failed') {
    return [
      { label: 'Me', value: '0' },
      { label: 'Opp', value: '?' },
    ];
  }

  const ours = channel.ourBalance;
  const theirs = channel.theirBalance;
  if (ours == null || theirs == null) {
    return null;
  }

  // A *channel* clean shutdown (distinct from a hand ending) has no hand pot;
  // Me/Opp show the final balances ("change").
  const cleanShutdown =
    channel.state === 'ShuttingDown' ||
    channel.state === 'ShutdownTransactionPending' ||
    channel.state === 'ResolvedClean';
  if (cleanShutdown) {
    return [
      { label: 'Me', value: ours },
      { label: 'Opp', value: theirs },
    ];
  }

  const segments: StatusBarBalanceSegment[] = [
    { label: 'Me', value: ours },
    { label: 'Opp', value: theirs },
  ];

  const onChain = ON_CHAIN_CHANNEL_STATES.has(channel.state) && channel.state !== 'ResolvedClean';
  const displayedIds = onChain ? model.game.currentHandIds : model.game.activeIds;
  const multiple = model.game.currentHandIds.length > 1;
  displayedIds.forEach((id) => {
    const instance = model.game.instances[id];
    if (!instance) return;
    const handIndex = model.game.currentHandIds.indexOf(id);
    const label = multiple && handIndex >= 0 ? `Hand ${handIndex + 1}` : 'Hand';
    try {
      const amount = BigInt(instance.amount);
      if (amount < 0n) return;
      if (instance.terminal.type === 'none') {
        segments.push({ label, value: amount.toString() });
        return;
      }
      if (instance.terminal.myReward == null) return;
      const myReward = BigInt(instance.terminal.myReward);
      if (myReward < 0n || myReward > amount) return;
      segments.push({
        label,
        value: myReward.toString(),
        value2: (amount - myReward).toString(),
      });
    } catch {
      // A malformed game amount/reward cannot produce a trustworthy display.
    }
  });

  return segments;
}

export interface GameSessionViewModel {
  channelStatus: ChannelStatusModel;
  gameCoin: GameCoinModel;
  gameTerminal: GameTerminalModel;
  currentHandAmount: bigint;
  activeGameId: string | null;
  activeGameIds: string[];
  activeGameType: RegisteredGameType;
  displayGameId: string | null;
  betweenHands: boolean;
  channelQueue: QueuedNotificationModel[];
  gameQueue: QueuedNotificationModel[];
  incomingProposal: PendingProposalModel | null;
}

export function selectGameSessionView(model: SessionModel): GameSessionViewModel {
  const displayed = selectDisplayedGameInstance(model);
  return {
    channelStatus: model.channel.status,
    gameCoin: displayed?.coin ?? DEFAULT_GAME_COIN_MODEL,
    gameTerminal: displayed?.terminal ?? INITIAL_GAME_TERMINAL_MODEL,
    currentHandAmount: displayed ? BigInt(displayed.amount) : 0n,
    activeGameId: model.game.activeIds[0] ?? null,
    activeGameIds: model.game.activeIds,
    activeGameType: model.game.activeGameType,
    displayGameId: selectDisplayGameId(model),
    betweenHands: selectBetweenHands(model),
    channelQueue: model.channel.queue,
    gameQueue: model.game.queue,
    incomingProposal: selectIncomingProposal(model),
  };
}

export interface GameSpecificViewModel {
  gameType: RegisteredGameType;
  displayGameId: string | null;
  handState: PersistedGameState | null;
  turnState: GameTurnState;
  terminal: GameTerminalModel;
  terminalsById: Record<string, GameTerminalModel>;
  amountsById: Record<string, string>;
}

export function selectGameSpecificView(model: SessionModel): GameSpecificViewModel {
  const displayed = selectDisplayedGameInstance(model);
  return {
    gameType: model.game.activeGameType,
    displayGameId: selectDisplayGameId(model),
    handState: model.game.handState,
    turnState: displayed?.coin.turnState ?? DEFAULT_GAME_COIN_MODEL.turnState,
    terminal: displayed?.terminal ?? INITIAL_GAME_TERMINAL_MODEL,
    terminalsById: Object.fromEntries(
      Object.entries(model.game.instances).map(([id, instance]) => [id, instance.terminal]),
    ),
    amountsById: Object.fromEntries(
      Object.entries(model.game.instances).map(([id, instance]) => [id, instance.amount]),
    ),
  };
}
