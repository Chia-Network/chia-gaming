import {
  deferredHubRemapEscalationAction,
  hubPlayerIdRemapAction,
  isAvailableForNewSessionPrompt,
  isRestoreBlocked,
  restoreGateAfterTerminalFinalization,
  sessionLocksNetwork,
  shouldAdvertiseAvailable,
  shouldAwaitShutdownOnPeerUnreachable,
  shouldCancelAttemptOnDisconnect,
  shouldCancelOnPeerUnreachable,
  shouldDeferHubRemapEscalation,
  shouldMountGameSession,
  shouldReportHubBusy,
  shouldReportHubBusyPresence,
  shouldReportSessionPhase,
  shouldSuppressPhaseReporting,
  shouldSwitchToHubOnResolved,
  shouldWarnOnSessionUnload,
} from '../restoreLifecycle';
import { computeHubPresence, normalizeBusyReasons } from '../hubPresence';

describe('restore lifecycle gates', () => {
  it('reveals locally restored presentation without waiting for hub or wallet reconnection', () => {
    expect(isRestoreBlocked(true, 'idle')).toBe(true);
    expect(isRestoreBlocked(true, 'restoring')).toBe(true);
    expect(isRestoreBlocked(true, 'failed')).toBe(true);
    expect(isRestoreBlocked(true, 'restored')).toBe(false);
    expect(isRestoreBlocked(false, 'idle')).toBe(false);

    expect(shouldMountGameSession(true, false, true, false)).toEqual({
      startSession: true,
      keepSession: true,
    });
  });

  it('does not re-arm Restoring session after terminal finalization of a resumed mount', () => {
    // Resumed live sessions keep params.restoring=true after WASM+hub succeed.
    expect(isRestoreBlocked(true, 'restored')).toBe(false);

    // Resetting restore status after terminal finalization
    // while leaving restoring=true re-blocked GameSession via suppressPhaseReporting.
    expect(isRestoreBlocked(true, 'idle')).toBe(true);
    expect(shouldSuppressPhaseReporting(true, false)).toBe(true);

    const after = restoreGateAfterTerminalFinalization();
    expect(after.restoring).toBe(false);
    expect(isRestoreBlocked(after.restoring, after.restoreStatus)).toBe(false);

    // Even if restoreBlocked were still true, a terminal presentation must win:
    // slash stays on the game tab (hasError) and must show the finished freeze.
    expect(shouldSuppressPhaseReporting(true, true)).toBe(false);
    expect(shouldSwitchToHubOnResolved('on-chain', true)).toBe(false);
    expect(shouldSwitchToHubOnResolved('off-chain', true)).toBe(false);
  });

  it('keeps the hub unavailable while restore is blocked', () => {
    expect(shouldAdvertiseAvailable('none', true)).toBe(false);
    expect(shouldAdvertiseAvailable('resolved', true)).toBe(false);
    expect(shouldAdvertiseAvailable('none', false)).toBe(true);
    expect(shouldAdvertiseAvailable('resolved', false)).toBe(true);
    expect(shouldAdvertiseAvailable('off-chain', false)).toBe(false);
  });

  it('defers a persisted resolved phase until restoration is authoritative', () => {
    // The first resolved projection comes from the save and must not tear down
    // the live controller before both restore and hub reconciliation complete.
    expect(shouldReportSessionPhase('resolved', true, false)).toBe(false);

    // Once the restore gate opens, report the current authoritative phase once.
    expect(shouldReportSessionPhase('resolved', false, false)).toBe(true);
    expect(shouldReportSessionPhase('resolved', false, true)).toBe(false);
  });

  it('warns before unload only while a session is off-chain or on-chain', () => {
    expect(shouldWarnOnSessionUnload('none')).toBe(false);
    expect(shouldWarnOnSessionUnload('resolved')).toBe(false);
    expect(shouldWarnOnSessionUnload('off-chain')).toBe(true);
    expect(shouldWarnOnSessionUnload('on-chain')).toBe(true);
  });

  it('keeps hub presence busy until the session is resolved', () => {
    expect(shouldReportHubBusy('none')).toBe(false);
    expect(shouldReportHubBusy('resolved')).toBe(false);
    expect(shouldReportHubBusy('off-chain')).toBe(true);
    expect(shouldReportHubBusy('on-chain')).toBe(true);
  });

  it('reports busy whenever the wallet is disconnected, even with no session', () => {
    expect(shouldReportHubBusy('none', false)).toBe(true);
    expect(shouldReportHubBusy('resolved', false)).toBe(true);
    expect(shouldReportHubBusy('off-chain', false)).toBe(true);
    expect(shouldReportHubBusy('on-chain', false)).toBe(true);
    // Explicit walletConnected=true matches the default behavior.
    expect(shouldReportHubBusy('none', true)).toBe(false);
    expect(shouldReportHubBusy('off-chain', true)).toBe(true);
  });

  it('keeps presence busy while the blockchain backend is not ready for play', () => {
    // Session alone would advertise available — a not-ready backend still holds busy.
    expect(shouldReportHubBusy('none', true, false)).toBe(true);
    expect(shouldReportHubBusy('resolved', true, false)).toBe(true);
    // Backend ready → session phase decides.
    expect(shouldReportHubBusy('none', true, true)).toBe(false);
    expect(shouldReportHubBusy('resolved', true, true)).toBe(false);
    expect(shouldReportHubBusy('off-chain', true, true)).toBe(true);
    expect(shouldReportHubBusy('on-chain', true, true)).toBe(true);
  });

  it('locks the network while a session binds a genesis challenge', () => {
    expect(sessionLocksNetwork('none')).toBe(false);
    expect(sessionLocksNetwork('resolved')).toBe(false);
    expect(sessionLocksNetwork('resolved', 'live', 'pair')).toBe(false);
    expect(sessionLocksNetwork('resolved', 'terminal')).toBe(false);

    expect(sessionLocksNetwork('off-chain')).toBe(true);
    expect(sessionLocksNetwork('on-chain')).toBe(true);
    expect(sessionLocksNetwork('none', 'live')).toBe(true);
    expect(sessionLocksNetwork('none', 'pre-handshake')).toBe(true);
    expect(sessionLocksNetwork('none', 'preferences', 'pair')).toBe(true);
    expect(sessionLocksNetwork('none', 'preferences')).toBe(false);
    expect(sessionLocksNetwork('none', 'terminal')).toBe(false);
  });

  it('keeps hub presence busy for a non-terminal restore cradle even when phase is still none', () => {
    // Wallet reconnect mid-resume: phase has not advanced yet, but the cradle
    // means we must not advertise available.
    expect(
      shouldReportHubBusyPresence('none', true, {
        terminalSave: false,
        hasCradle: true,
      }),
    ).toBe(true);
    // Terminal Failed/Resolved* cradle must not keep us busy once wallet is back.
    expect(
      shouldReportHubBusyPresence('none', true, {
        terminalSave: true,
        hasCradle: true,
      }),
    ).toBe(false);
    expect(
      shouldReportHubBusyPresence('resolved', true, {
        terminalSave: true,
        hasCradle: true,
      }),
    ).toBe(false);
    // No cradle: phase alone decides (with wallet).
    expect(
      shouldReportHubBusyPresence('none', true, {
        terminalSave: false,
        hasCradle: false,
      }),
    ).toBe(false);
    expect(
      shouldReportHubBusyPresence('off-chain', true, {
        terminalSave: false,
        hasCradle: false,
      }),
    ).toBe(true);
    // Walletless still forces busy even with no cradle.
    expect(
      shouldReportHubBusyPresence('none', false, {
        terminalSave: false,
        hasCradle: false,
      }),
    ).toBe(true);
    // A not-ready backend holds busy even with wallet + no cradle.
    expect(
      shouldReportHubBusyPresence('none', true, {
        terminalSave: false,
        hasCradle: false,
        blockchainReady: false,
      }),
    ).toBe(true);
    // Backend ready must not clear restore obligation while phase is still none.
    expect(
      shouldReportHubBusyPresence('none', true, {
        terminalSave: false,
        hasCradle: true,
        blockchainReady: true,
      }),
    ).toBe(true);
  });

  it('reports restoring for a live save even after the restoring flag clears', () => {
    // Registration marks a live cradle busy without consulting a restoring flag;
    // a later reconnect identify must not clear it.
    expect(computeHubPresence({ sessionPhase: 'none', hasCradle: true })).toEqual({
      busy: true,
      reasons: ['restoring'],
    });
    expect(
      computeHubPresence({ sessionPhase: 'none', hasCradle: true, terminalSave: true }),
    ).toEqual({ busy: false });
  });

  it('does not report restoring while the saved session is running', () => {
    // A live session keeps its cradle saved; that is not a restore.
    expect(computeHubPresence({ sessionPhase: 'off-chain', hasCradle: true })).toEqual({
      busy: true,
      reasons: ['in-session'],
    });
  });

  it('reports one wallet reason and folds readiness into it', () => {
    // Readiness needs a connected wallet, so a down wallet explains it alone.
    expect(
      computeHubPresence({
        sessionPhase: 'off-chain',
        walletConnected: false,
        blockchainReady: false,
      }),
    ).toEqual({ busy: true, reasons: ['in-session', 'wallet-disconnected'] });
    expect(
      computeHubPresence({
        sessionPhase: 'off-chain',
        walletConnected: false,
        walletRecovering: true,
        blockchainReady: false,
      }),
    ).toEqual({ busy: true, reasons: ['in-session', 'wallet-reconnecting'] });
    // Recovering means nothing while the wallet is connected.
    expect(
      computeHubPresence({ sessionPhase: 'none', walletConnected: true, walletRecovering: true }),
    ).toEqual({ busy: false });
  });

  it('reports overlapping busy reasons in canonical order', () => {
    expect(
      computeHubPresence({
        sessionPhase: 'none',
        walletConnected: true,
        blockchainReady: false,
        hasCradle: true,
        persistInFlight: true,
      }),
    ).toEqual({
      busy: true,
      reasons: ['restoring', 'starting', 'blockchain-not-ready'],
    });
    expect(
      computeHubPresence({
        sessionPhase: 'off-chain',
        walletConnected: false,
        persistInFlight: true,
      }),
    ).toEqual({
      busy: true,
      reasons: ['in-session', 'starting', 'wallet-disconnected'],
    });
    expect(computeHubPresence({ sessionPhase: 'on-chain', walletConnected: false })).toEqual({
      busy: true,
      reasons: ['in-session', 'wallet-disconnected'],
    });
    expect(computeHubPresence({ sessionPhase: 'none', pending: true })).toEqual({
      busy: true,
      reasons: ['starting'],
    });
    expect(computeHubPresence({ sessionPhase: 'resolved' })).toEqual({ busy: false });
  });

  it('normalizes busy reasons to the known set in canonical order', () => {
    expect(
      normalizeBusyReasons(['blockchain-not-ready', 'bogus', 'in-session', 'in-session', 7]),
    ).toEqual(['in-session', 'blockchain-not-ready']);
  });

  it('rejects inbound matchmaking while the backend is not ready or walletless', () => {
    // Idle session + no pending prompts, but backend not ready → unavailable.
    expect(isAvailableForNewSessionPrompt('none', false, false, false, false, true, false)).toBe(
      false,
    );
    expect(
      isAvailableForNewSessionPrompt('resolved', false, false, false, false, true, false),
    ).toBe(false);
    // Walletless → unavailable even with backend ready.
    expect(isAvailableForNewSessionPrompt('none', false, false, false, false, false, true)).toBe(
      false,
    );
    // Backend ready + wallet → available when otherwise idle.
    expect(isAvailableForNewSessionPrompt('none', false, false, false, false, true, true)).toBe(
      true,
    );
    expect(isAvailableForNewSessionPrompt('resolved', false, false, false, false, true, true)).toBe(
      true,
    );
    // Session obligation or pending matchmaking still blocks.
    expect(
      isAvailableForNewSessionPrompt('off-chain', false, false, false, false, true, true),
    ).toBe(false);
    expect(isAvailableForNewSessionPrompt('none', true, false, false, false, true, true)).toBe(
      false,
    );
    expect(isAvailableForNewSessionPrompt('none', false, true, false, false, true, true)).toBe(
      false,
    );
    expect(isAvailableForNewSessionPrompt('none', false, false, true, false, true, true)).toBe(
      false,
    );
    expect(isAvailableForNewSessionPrompt('none', false, false, false, true, true, true)).toBe(
      false,
    );
  });

  it('cancels only pre-Active peer hard-disconnects; later sessions stay for on-chain', () => {
    expect(shouldCancelOnPeerUnreachable('none', null)).toBe(true);
    expect(shouldCancelOnPeerUnreachable('none', 'Handshaking')).toBe(true);
    expect(shouldCancelOnPeerUnreachable('off-chain', 'Handshaking')).toBe(true);
    expect(shouldCancelOnPeerUnreachable('off-chain', 'OurWalletMakingOffer')).toBe(true);
    // Once the local offer is sent / funding tx is pushed the channel may form
    // regardless of the peer link, so a delivery_failure degrades, not cancels.
    expect(shouldCancelOnPeerUnreachable('off-chain', 'OfferSent')).toBe(false);
    expect(shouldCancelOnPeerUnreachable('off-chain', 'TransactionPending')).toBe(false);
    expect(shouldCancelOnPeerUnreachable('off-chain', 'Active')).toBe(false);
    expect(shouldCancelOnPeerUnreachable('on-chain', 'Active')).toBe(false);
    expect(shouldCancelOnPeerUnreachable('off-chain', 'OfferSent', true)).toBe(false);
    // Phase 'none' with a known Active/post-active channel is a blocked restore,
    // not a pre-commitment matchmaking attempt; delivery failures should degrade.
    expect(shouldCancelOnPeerUnreachable('none', 'Active')).toBe(false);
    expect(shouldCancelOnPeerUnreachable('none', 'ShuttingDown')).toBe(false);
    // Finished sessions keep freeze/terminal save even if channelState is null
    // (null is otherwise treated as pre-commitment).
    expect(shouldCancelOnPeerUnreachable('resolved', 'ResolvedClean')).toBe(false);
    expect(shouldCancelOnPeerUnreachable('resolved', null)).toBe(false);
  });

  it('wallet/hub disconnect cancels only pre-active attempts, not pending invites on a resolved freeze', () => {
    // Pending advisory alone (no PeerSession / pairingToken yet).
    expect(shouldCancelAttemptOnDisconnect(false, 'resolved', 'ResolvedClean')).toBe(false);
    expect(shouldCancelAttemptOnDisconnect(false, 'none', null)).toBe(false);
    // Pending proposal creates PeerSession before accept — still must not wipe
    // a finished session when phase is resolved.
    expect(shouldCancelAttemptOnDisconnect(true, 'resolved', 'ResolvedClean')).toBe(false);
    expect(shouldCancelAttemptOnDisconnect(true, 'resolved', null)).toBe(false);
    // Real pre-active matchmaking still cancels.
    expect(shouldCancelAttemptOnDisconnect(true, 'none', null)).toBe(true);
    expect(shouldCancelAttemptOnDisconnect(true, 'off-chain', 'Handshaking')).toBe(true);
    expect(shouldCancelAttemptOnDisconnect(true, 'off-chain', 'Active')).toBe(false);
    // Mid-resume: phase is still 'none' while WASM restore is blocked, but the
    // persisted channel is already Active. Wallet/hub disconnect must not cancel.
    expect(shouldCancelAttemptOnDisconnect(true, 'none', 'Active')).toBe(false);
    expect(shouldCancelAttemptOnDisconnect(true, 'none', 'ShuttingDown')).toBe(false);
  });

  it('awaits a pending clean-shutdown transaction instead of escalating on-chain', () => {
    // Live Active and ShutdownTransactionPending both degrade on delivery_failure
    // (Shell); this helper is for callers that need the shutdown-specific case.
    expect(shouldCancelOnPeerUnreachable('off-chain', 'ShutdownTransactionPending')).toBe(false);
    expect(shouldAwaitShutdownOnPeerUnreachable('ShutdownTransactionPending')).toBe(true);
    expect(shouldAwaitShutdownOnPeerUnreachable('ShuttingDown')).toBe(false);
    expect(shouldAwaitShutdownOnPeerUnreachable('Active')).toBe(false);
  });

  it('treats a changed hub player id as a new routing epoch', () => {
    const oldId = 'p_00000000000000000000000000000000';
    const newId = 'p_11111111111111111111111111111111';
    expect(hubPlayerIdRemapAction(undefined, newId, 'live', 'off-chain', 'Active')).toBe('none');
    expect(hubPlayerIdRemapAction(oldId, oldId, 'live', 'off-chain', 'Active')).toBe('none');
    expect(hubPlayerIdRemapAction(oldId, newId, 'pre-handshake', 'off-chain', 'Handshaking')).toBe(
      'cancel-attempt',
    );
    expect(hubPlayerIdRemapAction(oldId, newId, 'live', 'off-chain', 'Active')).toBe('go-on-chain');
    expect(hubPlayerIdRemapAction(oldId, newId, 'live', 'none', null, true)).toBe('go-on-chain');
    expect(hubPlayerIdRemapAction(oldId, newId, 'live', 'off-chain', 'Handshaking', true)).toBe(
      'go-on-chain',
    );
    expect(hubPlayerIdRemapAction(oldId, newId, 'live', 'on-chain', 'GoingOnChain')).toBe('ignore');
    expect(
      hubPlayerIdRemapAction(oldId, newId, 'live', 'off-chain', 'ShutdownTransactionPending'),
    ).toBe('ignore');
    expect(hubPlayerIdRemapAction(oldId, newId, undefined, 'off-chain', 'Handshaking', true)).toBe(
      'cancel-attempt',
    );
    expect(
      hubPlayerIdRemapAction(oldId, newId, undefined, 'off-chain', 'Handshaking', true, true),
    ).toBe('none');
  });

  it('scopes deferred hub remap escalation to one restore attempt', () => {
    expect(shouldDeferHubRemapEscalation(true, undefined)).toBe(true);
    expect(shouldDeferHubRemapEscalation(true, 'idle')).toBe(true);
    expect(shouldDeferHubRemapEscalation(true, 'restoring')).toBe(true);
    expect(shouldDeferHubRemapEscalation(true, 'restored')).toBe(false);
    expect(shouldDeferHubRemapEscalation(true, 'failed')).toBe(false);
    expect(shouldDeferHubRemapEscalation(false, 'idle')).toBe(false);
    expect(deferredHubRemapEscalationAction(null, 'pair-1', 'restored')).toBe('wait');
    expect(deferredHubRemapEscalationAction('pair-1', 'pair-1', 'restoring')).toBe('wait');
    expect(deferredHubRemapEscalationAction('pair-1', 'pair-1', 'restored')).toBe('escalate');
    expect(deferredHubRemapEscalationAction('pair-1', 'pair-2', 'restored')).toBe('discard');
    expect(deferredHubRemapEscalationAction('pair-1', 'pair-1', 'failed')).toBe('discard');
  });

  it('mounts a saved session without requiring a live blockchain connection', () => {
    expect(shouldMountGameSession(true, false, true, false)).toEqual({
      startSession: true,
      keepSession: true,
    });
    expect(shouldMountGameSession(true, false, false, false)).toEqual({
      startSession: false,
      keepSession: false,
    });
    expect(shouldMountGameSession(true, false, false, true)).toEqual({
      startSession: false,
      keepSession: true,
    });
  });

  it('only switches to hub for a live clean-resolution transition', () => {
    expect(shouldSwitchToHubOnResolved('none', false)).toBe(false);
    expect(shouldSwitchToHubOnResolved('on-chain', false)).toBe(false);
    expect(shouldSwitchToHubOnResolved('off-chain', true)).toBe(false);
    expect(shouldSwitchToHubOnResolved('off-chain', false)).toBe(true);
  });
});
