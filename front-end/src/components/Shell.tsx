import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import QRCode from 'qrcode';
import { getCurrencyLabels } from '../constants/currency';
import { useCopyToClipboard } from '../hooks/useCopyToClipboard';
import { shouldSuppressPhaseReporting } from '../lib/restoreLifecycle';
import { documentTitleFor, sessionAwaitsOurMove } from '../lib/gameTabAttention';
import { shouldSynthesizeSetupPending } from '../lib/session/acceptLifecycle';
import { sessionModelForReactProps } from '../lib/session/finishedSessionDisplay';
import { selectGamePaneKind } from '../lib/session/gamePane';
import {
  DEFAULT_CHANNEL_TIMEOUT_BLOCKS,
  DEFAULT_UNROLL_TIMEOUT_BLOCKS,
  selectDashboardCoins,
  selectGameDashboardView,
  selectGameTabConnected,
  selectStatusBarBalances,
  type BannerTone,
  type GameDashboardActionKind,
  type GameDashboardViewModel,
  type StatusBarBalanceSegment,
} from '../lib/session/model';
import { parseOptionalBigInt } from '../lib/session/peerSessionParams';
import { installHubIframeAuthentication } from '../services/hubIframeAuthentication';
import { CoinOfInterestEntry, HubLiveness, WalletIdentity } from '../types/ChiaGaming';
import { formatMojos } from '../util';
import { Button } from './ui/button';
import CloudWalletApprovalNotice from './CloudWalletApprovalNotice';
import CloudWalletCancellationNotice from './CloudWalletCancellationNotice';
import { ConnectionSetupModal } from './ConnectionSetupModal';
import { COPY_FAILED_TITLE, CopyIcon } from './CopyIcon';
import FinishedSessionGameView from './FinishedSessionGameView';
import GameSession, { GameSessionErrorBoundary, UncaughtClientErrorReporter } from './GameSession';
import { HubIframe } from './HubIframe';
import { SessionTransitionSurface } from './SessionTransitionSurface';
import { Setup2048Provider } from './Setup2048';
import { WalletTopUp } from './WalletTopUp';
import WalletRecoveryNotice from './WalletRecoveryNotice';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible';
import { ChevronDownIcon } from 'lucide-react';

import { HubPicker } from './HubPicker';
import { Input } from './ui/input';
import { Tabs, TabsList, TabsTrigger } from './ui/tabs';
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group';

type TabId = 'wallet' | 'hub' | 'game' | 'history' | 'log';

function SessionBuyIn({
  myAmount,
  theirAmount,
  channelTimeout,
  unrollTimeout,
}: {
  myAmount: string;
  theirAmount: string;
  channelTimeout?: string;
  unrollTimeout?: string;
}) {
  const labels = getCurrencyLabels();
  const effectiveChannelTimeout =
    parseOptionalBigInt(channelTimeout) ?? DEFAULT_CHANNEL_TIMEOUT_BLOCKS;
  const effectiveUnrollTimeout =
    parseOptionalBigInt(unrollTimeout) ?? DEFAULT_UNROLL_TIMEOUT_BLOCKS;
  if (myAmount === theirAmount) {
    return (
      <>
        <br />
        Buy-in: <strong>{myAmount}</strong> {labels.mojos}
        <br />
        Channel timeout: <strong>{effectiveChannelTimeout.toString()}</strong> blocks
        <br />
        Unroll timeout: <strong>{effectiveUnrollTimeout.toString()}</strong> blocks
      </>
    );
  }

  return (
    <>
      <br />
      Your buy-in: <strong>{myAmount}</strong> {labels.mojos}
      <br />
      Their buy-in: <strong>{theirAmount}</strong> {labels.mojos}
      <br />
      Channel timeout: <strong>{effectiveChannelTimeout.toString()}</strong> blocks
      <br />
      Unroll timeout: <strong>{effectiveUnrollTimeout.toString()}</strong> blocks
    </>
  );
}

function walletLabel(wallet: WalletIdentity): string {
  const name = wallet.name ?? 'Wallet';
  return wallet.address
    ? `${name} (${wallet.address.slice(0, 8)}…${wallet.address.slice(-4)})`
    : name;
}

const TAB_DEFS: { id: TabId; label: string }[] = [
  { id: 'wallet', label: 'Wallet' },
  { id: 'hub', label: 'Hub' },
  { id: 'game', label: 'Game' },
  { id: 'history', label: 'History' },
  { id: 'log', label: 'Log' },
];

const TAB_PIPE_CONNECTED = '\u{1F517}';
const TAB_PIPE_DISCONNECTED = '\u{26D3}\u{FE0F}\u{200D}\u{1F4A5}';

const BANNER_TONE_BAR: Record<BannerTone, string> = {
  idle: 'var(--color-canvas-text-subtle)',
  playing: 'var(--color-success-solid)',
  'pings-bad': 'var(--color-warning-solid)',
  'on-chain': 'var(--color-alert-solid)',
  ended: 'var(--color-info-solid)',
};

/** Tab to show before any resume hydrate — session restores always open on Game. */
const TRACKER_LIVENESS_LABELS: Record<HubLiveness, string> = {
  connected: 'Connected',
  reconnecting: 'Reconnecting',
  inactive: 'Inactive',
  disconnected: 'Disconnected',
};

function formatBalanceValue(raw: string): string {
  try {
    return formatMojos(BigInt(raw));
  } catch {
    // Non-numeric sentinel (e.g. the '?' error convention) — show as-is.
    return raw;
  }
}

function pasteableCoinId(id: string): string {
  return `0x${id.replace(/^0x/i, '')}`;
}

function GameDashboard({
  view,
  balances,
  onAction,
  coins,
}: {
  view: GameDashboardViewModel;
  balances: StatusBarBalanceSegment[] | null;
  onAction: (kind: GameDashboardActionKind) => void;
  coins: CoinOfInterestEntry[];
}) {
  const [expanded, setExpanded] = useState(false);

  const barColor = BANNER_TONE_BAR[view.bannerTone];
  return (
    <div className="flex flex-shrink-0 border-b border-canvas-border bg-canvas-bg-subtle text-canvas-text">
      <div aria-hidden="true" className="w-10 shrink-0" style={{ background: barColor }} />
      <div className="min-w-0 flex-1 px-4 py-2 sm:px-6 md:px-8">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-2 text-sm">
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              aria-expanded={expanded}
              aria-label={expanded ? 'Hide dashboard details' : 'Show dashboard details'}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-canvas-text transition-colors hover:bg-canvas-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span
                aria-hidden="true"
                className={`text-sm leading-none transition-transform ${expanded ? 'rotate-90' : ''}`}
              >
                ▶
              </span>
            </button>
            <div className="flex min-w-0 flex-col gap-y-0.5">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5">
                <span className="flex min-w-0 flex-wrap gap-x-1">
                  <span className="text-canvas-solid">Channel:</span>
                  <span className="font-medium text-canvas-text-contrast">
                    {view.channelStatusLabel}
                  </span>
                  {view.channelDetail && (
                    <span className="text-canvas-text">{view.channelDetail}</span>
                  )}
                  {view.havePotato && (
                    <span aria-label="You have the potato" title="You have the potato">
                      🥔
                    </span>
                  )}
                  {view.bannerTone === 'pings-bad' && (
                    <span className="text-warning-text">Peer pings look stuck</span>
                  )}
                </span>
                {view.lifecycleRows.length === 0 &&
                  view.handStatusLabel !== 'Active' &&
                  view.handStatusLabel !== 'No hand' && (
                    <span className="flex min-w-0 flex-wrap gap-x-1">
                      <span className="text-canvas-solid">Hand:</span>
                      <span className="font-medium text-canvas-text-contrast">
                        {view.handStatusLabel}
                      </span>
                      {view.handDetail && (
                        <span className="text-canvas-text">{view.handDetail}</span>
                      )}
                    </span>
                  )}
                {view.lifecycleRows.map((row) => (
                  <span key={row.id} className="flex min-w-0 flex-wrap gap-x-1">
                    <span className="text-canvas-solid">{row.label}:</span>
                    <span className="font-medium text-canvas-text-contrast">{row.statusLabel}</span>
                    {row.detail && <span className="text-canvas-text">{row.detail}</span>}
                  </span>
                ))}
              </div>
              {balances && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5">
                  {balances.map((seg) => (
                    <span key={seg.label} className="flex min-w-0 flex-wrap gap-x-1">
                      <span className="text-canvas-solid">{seg.label}:</span>
                      <span className="font-medium text-canvas-text-contrast">
                        {formatBalanceValue(seg.value)}
                        {seg.value2 !== undefined ? ` / ${formatBalanceValue(seg.value2)}` : ''}
                      </span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              className="min-w-40"
              disabled={!view.actionEnabled}
              onClick={() => onAction(view.actionKind)}
            >
              {view.actionLabel}
            </Button>
          </div>
        </div>
        {expanded && (
          <div className="mt-2">
            {coins.length > 0 ? (
              <div className="flex flex-col gap-y-0.5 text-xs">
                {coins.map((coin) => (
                  <div key={`${coin.label}:${coin.id}`} className="flex flex-col gap-y-0.5">
                    <span className="flex min-w-0 flex-wrap gap-x-1">
                      <span className="text-canvas-solid">{coin.label} ID:</span>
                      <span className="break-all font-mono text-canvas-text-contrast select-all cursor-text">
                        {pasteableCoinId(coin.id)}
                      </span>
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <span className="text-xs text-canvas-solid">No coins yet</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function HistoryPanel({ lines }: { lines: string[] }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const isNearBottom = useRef(true);

  const handleScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const threshold = 48;
    isNearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
  }, []);

  useEffect(() => {
    if (isNearBottom.current && ref.current) {
      ref.current.scrollTop = ref.current.scrollHeight;
    }
  }, [lines]);

  return (
    <textarea
      ref={ref}
      readOnly
      value={lines.join('\n')}
      onScroll={handleScroll}
      className="w-full h-full resize-none rounded-md border border-canvas-border bg-canvas-bg p-3 text-xs font-mono text-canvas-text focus:outline-none"
    />
  );
}

function LogPanel({ lines }: { lines: string[] }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const isNearBottom = useRef(true);
  const [filter, setFilter] = useState('');
  const { state: copyState, copy } = useCopyToClipboard();

  const filtered = useMemo(() => {
    if (!filter) return lines;
    const lower = filter.toLowerCase();
    return lines.filter((line) => line.toLowerCase().includes(lower));
  }, [lines, filter]);

  const handleScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const threshold = 48;
    isNearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
  }, []);

  useEffect(() => {
    if (isNearBottom.current && ref.current) {
      ref.current.scrollTop = ref.current.scrollHeight;
    }
  }, [filtered]);

  return (
    <div className="flex flex-col h-full gap-2">
      <div className="flex items-center gap-2 shrink-0">
        <Input
          placeholder="Filter"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          className="flex-1 h-8 text-xs md:text-xs font-mono"
        />
        {filter && (
          <span className="text-xs text-canvas-solid whitespace-nowrap">
            {filtered.length}/{lines.length}
          </span>
        )}
        <button
          onClick={() => void copy(filtered.join('\n'))}
          className="p-1.5 rounded-md border border-canvas-border text-canvas-text hover:bg-canvas-bg-hover transition-colors"
          title={copyState === 'failed' ? COPY_FAILED_TITLE : 'Copy to clipboard'}
        >
          <CopyIcon state={copyState} className="w-4 h-4" />
        </button>
      </div>
      <textarea
        ref={ref}
        readOnly
        value={filtered.join('\n')}
        onScroll={handleScroll}
        className="flex-1 min-h-0 resize-none rounded-md border border-canvas-border bg-canvas-bg p-3 text-xs font-mono text-canvas-text focus:outline-none"
      />
    </div>
  );
}

import type { ApplicationFrontend } from '../lib/application/Application';
const Shell = ({ application }: { application: ApplicationFrontend }) => {
  const [view, setView] = useState(application.snapshot);
  useEffect(() => {
    setView(application.snapshot());
    return application.subscribe((event) => setView(event.view));
  }, [application]);
  const dispatch = application.dispatch;
  const {
    alias,
    theme,
    cardDecks,
    keepSession,
    sessionPresentation,
    sessionFrontend,
    cleanShutdownGraceActive,
    abandonEnabled,
    peerLiveness,
    restoreStatus,
    restoreError,
    feeUnit,
    defaultFee,
    hubOrigin,
    sessionId,
    iframeUrl,
    bootState,
    sessionConfig,
    startingOver,
    transition,
    dashboardSessionModel,
    sessionPhase,
    coins,
    pendingAdvisory,
    consentShortfall,
    checkingFunds,
    topUpOptions,
    walletSwitchAllowed,
    blockchainReady,
    pendingProposal,
    activeTab,
    unreadGame,
    walletAlert,
    hubAlert,
    hubLiveness,
    transactionPublishNerfed,
    walletView,
    networkLocked,
    network,
    hubConnectionError,
    lastHubUrl,
    terminalFinalizationBlocker,
    restoreBlocked,
    terminalPresentation,
    finishedSessionIdentity,
    history,
    logLines,
    confirmDialog,
  } = view;
  const {
    setup: connectionSetup,
    connected: walletConnected,
    recovering: walletRecovering,
    showSetup: showConnectionSetupModal,
    connecting,
    preparingConnection,
    error: connectError,
    balance,
    balanceError,
    walletIdentity,
    grantedWallets,
    switchingWallet,
    switchWalletError,
  } = walletView;
  const balanceStatus =
    walletConnected && balance === undefined ? (
      <p
        className={balanceError ? 'text-sm text-alert-text mb-4' : 'text-sm text-canvas-text mb-4'}
        role="status"
      >
        {balanceError
          ? `Unable to load wallet balance: ${balanceError}. Check your wallet connection; retrying automatically.`
          : 'Checking wallet balance…'}
      </p>
    ) : null;
  const awaitingTopUp = consentShortfall > 0n;
  const [showTransactionPublishControl, setShowTransactionPublishControl] = useState(false);
  useEffect(() => {
    if (showTransactionPublishControl) return;
    const sequence = 'nerf^';
    let buffer = '';
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        target?.closest?.(
          'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
        )
      ) {
        buffer = '';
        return;
      }
      if (event.key.length !== 1) return;
      const next = buffer + event.key;
      if (next === sequence) {
        setShowTransactionPublishControl(true);
      } else {
        buffer = sequence.startsWith(next) ? next : sequence.startsWith(event.key) ? event.key : '';
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showTransactionPublishControl]);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [feeEditing, setFeeEditing] = useState(false);
  const [feeInput, setFeeInput] = useState('');
  const feeInputRef = useRef<HTMLInputElement>(null);
  const { state: copyState, copy } = useCopyToClipboard();
  const mojosToXchStr = (mojos: bigint): string => {
    const s = mojos.toString().padStart(13, '0');
    const whole = s.slice(0, -12).replace(/^0+/, '') || '0';
    const frac = s.slice(-12).replace(/0+$/, '');
    return frac ? `${whole}.${frac}` : whole;
  };
  const feeDisplayText = useCallback(() => {
    if (feeUnit === 'xch') return mojosToXchStr(defaultFee);
    return String(defaultFee);
  }, [defaultFee, feeUnit]);
  const parseFeeInput = useCallback(
    (raw: string): bigint | null => {
      if (/^\s*$/.test(raw)) return 0n;
      const trimmed = raw.trim();
      if (feeUnit === 'xch') {
        if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
        const [whole, frac = ''] = trimmed.split('.');
        if (frac.length > 12) return null;
        const mojoStr = whole + frac.padEnd(12, '0');
        try {
          const mojos = BigInt(mojoStr);
          return mojos < 0n ? null : mojos;
        } catch {
          return null;
        }
      }
      if (!/^\d+$/.test(trimmed)) return null;
      try {
        const n = BigInt(trimmed);
        return n < 0n ? null : n;
      } catch {
        return null;
      }
    },
    [feeUnit],
  );
  const parsedFeeInput = parseFeeInput(feeInput);
  const feeInputError = parsedFeeInput === null ? 'Enter a valid amount.' : null;
  const feeInputValid = feeInputError === null;
  const startEditingFee = useCallback(() => {
    setFeeInput(feeDisplayText());
    setFeeEditing(true);
    setTimeout(() => feeInputRef.current?.select(), 0);
  }, [feeDisplayText]);
  const commitFee = useCallback(() => {
    const mojos = parseFeeInput(feeInput);
    if (mojos === null) return;
    dispatch({ type: 'fee', fee: mojos });
    setFeeEditing(false);
  }, [feeInput, parseFeeInput, dispatch]);
  const cancelEditFee = useCallback(() => {
    setFeeEditing(false);
  }, []);
  const handleFeeUnitChange = useCallback(
    (unit: 'mojo' | 'xch') => {
      dispatch({ type: 'fee-unit', unit });
      if (feeEditing) {
        const currentMojos = parseFeeInput(feeInput);
        if (currentMojos !== null) {
          setFeeInput(unit === 'xch' ? mojosToXchStr(currentMojos) : String(currentMojos));
        }
      }
    },
    [feeEditing, feeInput, parseFeeInput, dispatch],
  );
  const chooseCardDeck = useCallback(
    (gameType: string, deck: string) => dispatch({ type: 'card-deck', gameType, deck }),
    [dispatch],
  );
  const currency = getCurrencyLabels();
  // The saved theme loads after the first render. Follow it rather than writing
  // the default over it, and save only the player's own choice.
  const [initiallyDark] = useState(() => document.documentElement.classList.contains('dark'));
  const isDark = theme === undefined ? initiallyDark : theme === 'dark';
  useEffect(() => {
    if (isDark) document.documentElement.classList.add('dark');
    else document.documentElement.classList.remove('dark');
  }, [isDark]);
  useEffect(() => {
    if (!connectionSetup?.qrUri) {
      setQrDataUrl('');
      return;
    }
    const darkNow = document.documentElement.classList.contains('dark');
    QRCode.toDataURL(connectionSetup.qrUri, {
      width: 250,
      margin: 2,
      color: { dark: darkNow ? '#FFFFFF' : '#000000', light: darkNow ? '#121212' : '#FFFFFF' },
      errorCorrectionLevel: 'M' as const,
    })
      .then(setQrDataUrl)
      .catch((err: unknown) => console.error('[Shell] QR generation failed', err));
  }, [connectionSetup?.qrUri]);
  const [baseDocumentTitle] = useState(() => document.title);
  const awaitingOurMove =
    dashboardSessionModel !== null &&
    sessionPhase !== 'resolved' &&
    sessionAwaitsOurMove(dashboardSessionModel);
  useEffect(() => {
    document.title = documentTitleFor(baseDocumentTitle, awaitingOurMove);
    return () => {
      document.title = baseDocumentTitle;
    };
  }, [baseDocumentTitle, awaitingOurMove]);
  useEffect(() => {
    if (hubOrigin === null || !sessionId || iframeUrl === 'about:blank') return;
    const iframe = document.getElementById('hub-iframe') as HTMLIFrameElement | null;
    if (iframe === null) return;
    return installHubIframeAuthentication({ iframe, iframeUrl, sessionId });
  }, [hubOrigin, iframeUrl, sessionId]);
  if (bootState.kind === 'loading') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-canvas-bg-subtle text-canvas-text">
        <p className="text-sm">Loading Chia Gaming…</p>
      </div>
    );
  }
  if (bootState.kind === 'autoResuming' && !sessionConfig) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-canvas-bg-subtle text-canvas-text">
        <p className="text-sm">Restoring your session…</p>
      </div>
    );
  }
  if (bootState.kind === 'tabDead') {
    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          alignItems: 'center',
          width: '100vw',
          height: '100vh',
        }}
        className="bg-canvas-bg-subtle text-canvas-text"
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '0.75rem',
            padding: '1.5rem',
            borderRadius: '0.5rem',
            border: '1px solid var(--color-canvas-border)',
            background: 'var(--color-canvas-bg)',
            maxWidth: '24rem',
            width: '90%',
          }}
        >
          <p className="text-canvas-text-contrast font-semibold text-lg">Tab inactive</p>
          <p className="text-canvas-text text-sm text-center">
            This tab is no longer active. You can close it.
          </p>
        </div>
      </div>
    );
  }
  if (bootState.kind === 'loadFailed') {
    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          alignItems: 'center',
          width: '100vw',
          height: '100vh',
        }}
        className="bg-canvas-bg-subtle text-canvas-text"
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '0.75rem',
            padding: '1.5rem',
            borderRadius: '0.5rem',
            border: '1px solid var(--color-canvas-border)',
            background: 'var(--color-canvas-bg)',
            maxWidth: '24rem',
            width: '90%',
          }}
        >
          <p className="text-canvas-text-contrast font-semibold text-lg">
            Saved session unavailable
          </p>
          <p className="text-canvas-text text-sm text-center">
            {bootState.loadError}
            {bootState.resetAlreadyApproved && ' Retry Hard Reset when the blockers are closed.'}
          </p>
          {bootState.resetAlreadyApproved ? (
            <button
              onClick={() => dispatch({ type: 'reset' })}
              disabled={startingOver}
              className="w-full px-4 py-2 rounded-md font-medium text-sm border border-canvas-border text-canvas-text hover:bg-canvas-bg-hover transition-colors disabled:opacity-50"
            >
              {startingOver ? 'Starting over\u2026' : 'Retry Hard Reset'}
            </button>
          ) : (
            <>
              <button
                onClick={() => dispatch({ type: 'reload' })}
                disabled={startingOver}
                className="w-full px-4 py-2 rounded-md font-medium text-sm border border-canvas-border text-canvas-text hover:bg-canvas-bg-hover transition-colors disabled:opacity-50"
              >
                Reload
              </button>
              <button
                onClick={() => dispatch({ type: 'reset' })}
                disabled={startingOver}
                className="w-full px-4 py-2 rounded-md font-medium text-sm border border-canvas-border text-canvas-text hover:bg-canvas-bg-hover transition-colors disabled:opacity-50"
              >
                Erase local data
              </button>
            </>
          )}
        </div>
        {confirmDialog && (
          <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50">
            <div className="flex w-[90%] max-w-96 flex-col items-center gap-3 rounded-lg border border-canvas-border bg-canvas-bg p-6">
              <p className="text-canvas-text-contrast font-semibold text-lg">
                {confirmDialog.title}
              </p>
              <p className="text-canvas-text text-sm text-center">{confirmDialog.body}</p>
              <button
                onClick={() => dispatch({ type: 'confirm' })}
                className="w-full px-4 py-2 rounded-md font-medium text-sm bg-primary-solid text-primary-on-primary hover:bg-primary-solid-hover transition-colors"
              >
                {confirmDialog.confirmLabel ?? 'Proceed'}
              </button>
              <button
                onClick={() => dispatch({ type: 'cancel-confirmation' })}
                className="w-full px-4 py-2 rounded-md font-medium text-sm border border-canvas-border text-canvas-text hover:bg-canvas-bg-hover transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }
  if (bootState.kind === 'tabConflict') {
    const isMidSession = bootState.midSession;
    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          alignItems: 'center',
          width: '100vw',
          height: '100vh',
          ...(isMidSession ? { position: 'fixed', inset: 0, zIndex: 9999 } : {}),
        }}
        className="bg-canvas-bg-subtle text-canvas-text"
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '0.75rem',
            padding: '1.5rem',
            borderRadius: '0.5rem',
            border: '1px solid var(--color-canvas-border)',
            background: 'var(--color-canvas-bg)',
            maxWidth: '24rem',
            width: '90%',
          }}
        >
          <p className="text-canvas-text-contrast font-semibold text-lg">Another tab is active</p>
          <p className="text-canvas-text text-sm text-center">
            {isMidSession
              ? 'Another tab has taken over this session.'
              : 'It looks like another tab is already running.'}{' '}
            Would you like this tab to take over, or close it?
          </p>
          <button
            onClick={() => dispatch({ type: 'takeover' })}
            className="w-full px-4 py-2 rounded-md font-medium text-sm bg-primary-solid text-primary-on-primary hover:bg-primary-solid-hover transition-colors"
          >
            {isMidSession ? 'Take back control' : 'Take over'}
          </button>
          <button
            onClick={() => dispatch({ type: 'close-tab' })}
            className="w-full px-4 py-2 rounded-md font-medium text-sm border border-canvas-border text-canvas-text hover:bg-canvas-bg-hover transition-colors"
          >
            Close this tab
          </button>
        </div>
      </div>
    );
  }
  const sessionPaneTransition =
    transition.kind === 'pending' && transition.scope === 'session-pane';
  const hasLiveSessionModel = dashboardSessionModel !== null && sessionPhase !== 'resolved';
  const dashboardView: GameDashboardViewModel = selectGameDashboardView(dashboardSessionModel, {
    hasSession: dashboardSessionModel !== null,
    sessionFinalized: sessionPhase === 'resolved',
    setupPending: shouldSynthesizeSetupPending(sessionPaneTransition, hasLiveSessionModel),
    actionsBlocked: bootState.kind !== 'ready',
    cleanShutdownGraceActive,
    abandonEnabled,
    peerLiveness,
  });
  const statusBarBalances = selectStatusBarBalances(dashboardSessionModel);
  const dashboardCoins = dashboardSessionModel
    ? selectDashboardCoins(dashboardSessionModel, coins)
    : coins;
  const sessionConsentOverlay = pendingAdvisory ? (
    <div className="absolute inset-0 flex items-center justify-center bg-canvas-bg/80 backdrop-blur-sm z-50">
      <div className="bg-canvas-bg border border-canvas-border rounded-lg p-6 shadow-lg max-w-sm text-center">
        <h2 className="text-lg font-semibold text-canvas-text mb-2">New Session</h2>
        <p className="text-sm text-canvas-text mb-4">
          <strong>{pendingAdvisory.peer_alias}</strong> would like to play.
          <SessionBuyIn
            myAmount={pendingAdvisory.my_amount}
            theirAmount={pendingAdvisory.their_amount}
            channelTimeout={pendingAdvisory.channel_timeout}
            unrollTimeout={pendingAdvisory.unroll_timeout}
          />
        </p>
        {balanceStatus}
        {awaitingTopUp && (
          <div className="mb-4">
            <WalletTopUp options={topUpOptions} shortfall={consentShortfall} />
          </div>
        )}
        <div className="flex gap-3 justify-center">
          <button
            onClick={() => dispatch({ type: 'accept-session' })}
            disabled={
              !walletConnected ||
              !blockchainReady ||
              balance === undefined ||
              awaitingTopUp ||
              switchingWallet ||
              checkingFunds
            }
            className="px-4 py-2 rounded-md font-medium text-sm bg-primary-solid text-primary-on-primary hover:bg-primary-solid-hover transition-colors disabled:opacity-50 disabled:cursor-default disabled:hover:bg-primary-solid"
          >
            {checkingFunds ? 'Checking funds…' : 'Accept'}
          </button>
          <button
            onClick={() => dispatch({ type: 'decline-session' })}
            className="px-4 py-2 rounded-md font-medium text-sm border border-canvas-border text-canvas-text hover:bg-canvas-bg-hover transition-colors"
          >
            Decline
          </button>
        </div>
      </div>
    </div>
  ) : pendingProposal ? (
    <div className="absolute inset-0 flex items-center justify-center bg-canvas-bg/80 backdrop-blur-sm z-50">
      <div className="bg-canvas-bg border border-canvas-border rounded-lg p-6 shadow-lg max-w-sm text-center">
        <h2 className="text-lg font-semibold text-canvas-text mb-2">New Session</h2>
        <p className="text-sm text-canvas-text mb-4">
          <strong>{pendingProposal.from_alias}</strong> is proposing a session.
          <SessionBuyIn
            myAmount={pendingProposal.responder_amount}
            theirAmount={pendingProposal.proposer_amount}
            channelTimeout={pendingProposal.channel_timeout}
            unrollTimeout={pendingProposal.unroll_timeout}
          />
        </p>
        {balanceStatus}
        {awaitingTopUp && (
          <div className="mb-4">
            <WalletTopUp options={topUpOptions} shortfall={consentShortfall} />
          </div>
        )}
        <div className="flex gap-3 justify-center">
          <button
            onClick={() => dispatch({ type: 'accept-session' })}
            disabled={
              !walletConnected ||
              !blockchainReady ||
              balance === undefined ||
              awaitingTopUp ||
              switchingWallet ||
              checkingFunds
            }
            className="px-4 py-2 rounded-md font-medium text-sm bg-primary-solid text-primary-on-primary hover:bg-primary-solid-hover transition-colors disabled:opacity-50 disabled:cursor-default disabled:hover:bg-primary-solid"
          >
            {checkingFunds ? 'Checking funds…' : 'Accept'}
          </button>
          <button
            onClick={() => dispatch({ type: 'decline-session' })}
            className="px-4 py-2 rounded-md font-medium text-sm border border-canvas-border text-canvas-text hover:bg-canvas-bg-hover transition-colors"
          >
            Decline
          </button>
        </div>
      </div>
    </div>
  ) : null;
  return (
    <>
      <UncaughtClientErrorReporter />
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          position: 'relative',
          width: '100vw',
          height: '100vh',
        }}
        className="bg-canvas-bg-subtle text-canvas-text"
      >
        <CloudWalletApprovalNotice />
        <CloudWalletCancellationNotice />
        {/* Tab bar with branding */}
        <div
          style={{
            flexShrink: 0,
            display: 'flex',
            alignItems: 'flex-end',
            gap: '0.25rem',
            padding: '0.5rem 1rem 0',
            borderBottom: '1px solid var(--color-canvas-border)',
            background: 'var(--color-canvas-bg-active)',
          }}
        >
          <Tabs
            value={activeTab}
            activationMode="manual"
            onValueChange={(value) => {
              const tab = TAB_DEFS.find((def) => def.id === value);
              if (tab) dispatch({ type: 'tab', tab: tab.id });
            }}
            className="contents"
          >
            <TabsList className="items-end gap-1 rounded-none bg-transparent p-0 text-inherit group-data-[orientation=horizontal]/tabs:h-auto">
              {TAB_DEFS.map((tab) => {
                const active = activeTab === tab.id;
                const showDot =
                  !active &&
                  ((tab.id === 'game' && unreadGame) ||
                    (tab.id === 'wallet' && walletAlert) ||
                    (tab.id === 'hub' && hubAlert));

                let pipeConnected: boolean | null = null;
                switch (tab.id) {
                  case 'wallet':
                    pipeConnected = walletConnected || walletRecovering;
                    break;
                  case 'hub':
                    pipeConnected = hubLiveness === 'connected';
                    break;
                  case 'game':
                    pipeConnected = selectGameTabConnected({ sessionPhase, peerLiveness });
                    break;
                }
                const walletConnecting =
                  tab.id === 'wallet' && connecting && !walletConnected && !walletRecovering;
                const walletDisconnected =
                  tab.id === 'wallet' && !walletConnected && !walletRecovering && !walletConnecting;
                const pipeLabel =
                  pipeConnected === null
                    ? tab.label
                    : `${tab.label}, ${walletConnecting ? 'connecting' : pipeConnected ? 'connected' : 'disconnected'}`;

                return (
                  <TabsTrigger
                    key={tab.id}
                    value={tab.id}
                    id={`tab-${tab.id}`}
                    aria-controls={`panel-${tab.id}`}
                    aria-label={pipeLabel}
                    onMouseDownCapture={(event) => {
                      // Let the browser focus the tab from this pointer event.
                      // Radix's programmatic focus can inherit keyboard focus styling.
                      if (event.button === 0 && !event.ctrlKey) event.stopPropagation();
                    }}
                    onClick={(event) => {
                      if (!event.ctrlKey && !active) dispatch({ type: 'tab', tab: tab.id });
                    }}
                    style={
                      active
                        ? {
                            background: 'var(--canvas-bg-subtle)',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '0.35rem',
                          }
                        : { display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }
                    }
                    className={
                      'relative h-auto flex-none px-3 py-1.5 text-sm font-medium rounded-t-md rounded-b-none transition-colors focus-visible:border-canvas-border focus-visible:ring-0 focus-visible:outline-2 focus-visible:outline-offset-[-4px] group-data-[variant=default]/tabs-list:data-[state=active]:shadow-none ' +
                      (active
                        ? 'text-canvas-text-contrast border border-b-0 border-canvas-border -mb-px'
                        : 'text-canvas-text dark:text-canvas-text hover:text-canvas-text-contrast hover:bg-canvas-bg-hover')
                    }
                  >
                    {pipeConnected !== null && (
                      <span
                        aria-hidden="true"
                        className={
                          walletConnecting
                            ? 'w-4 h-4 border-2 border-canvas-border border-t-canvas-text-contrast rounded-full animate-spin'
                            : 'text-base leading-none'
                        }
                      >
                        {walletConnecting
                          ? null
                          : pipeConnected
                            ? TAB_PIPE_CONNECTED
                            : TAB_PIPE_DISCONNECTED}
                      </span>
                    )}
                    <span className={walletDisconnected ? 'text-alert-text' : undefined}>
                      {tab.label}
                    </span>
                    {showDot && (
                      <span className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-alert-text" />
                    )}
                  </TabsTrigger>
                );
              })}
            </TabsList>
          </Tabs>

          {/* Right side: Branding + Theme */}
          <div
            style={{ marginLeft: 'auto', paddingBottom: '0.25rem' }}
            className="flex items-center gap-2"
          >
            <span className="text-2xl font-black tracking-wide text-canvas-text-contrast">
              BETA
            </span>
            <span
              role="img"
              aria-label="Chia Logo"
              className="block w-12 shrink-0 aspect-[96/37] bg-current text-canvas-text-contrast"
              style={{
                mask: 'url(images/chia-wordmark.svg) center / contain no-repeat',
                WebkitMask: 'url(images/chia-wordmark.svg) center / contain no-repeat',
              }}
            />
            <button
              onClick={() => dispatch({ type: 'theme', theme: isDark ? 'light' : 'dark' })}
              className={`p-1 border border-canvas-border rounded ${isDark ? 'text-warning-solid' : 'text-canvas-text'} hover:bg-canvas-bg-hover`}
              aria-label="toggle theme"
              title="Toggle theme"
            >
              <span className="text-sm leading-none">{isDark ? '\u2600' : '\u263E'}</span>
            </button>
          </div>
        </div>

        {/* Tab content */}
        <div
          style={{ position: 'relative', flex: '1 1 0%', minHeight: 0, zIndex: 0 }}
          className="bg-canvas-bg-subtle"
        >
          {/* Wallet tab */}
          <div
            role="tabpanel"
            id="panel-wallet"
            aria-labelledby="tab-wallet"
            style={{
              position: 'absolute',
              inset: 0,
              display: activeTab === 'wallet' ? 'flex' : 'none',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              overflow: 'auto',
            }}
          >
            <WalletRecoveryNotice notice={walletView.recoveryNotice} />
            <div className="absolute right-4 top-4 flex items-center gap-2">
              {showTransactionPublishControl && (
                <Button
                  variant={transactionPublishNerfed ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => dispatch({ type: 'toggle-publish' })}
                >
                  Transaction publishing: {transactionPublishNerfed ? 'nerfed' : 'enabled'}
                </Button>
              )}
              <Button
                variant="destructive"
                size="sm"
                disabled={startingOver}
                onClick={() => dispatch({ type: 'request-full-reset' })}
              >
                {startingOver ? 'Resetting\u2026' : 'Full reset'}
              </Button>
            </div>
            <ConnectionSetupModal
              open={showConnectionSetupModal && !!connectionSetup}
              title={connectionSetup?.title}
              description={connectionSetup?.description}
              fields={connectionSetup?.fields}
              onConnect={(values) => dispatch({ type: 'wallet-finalize', values })}
              onCancel={() => dispatch({ type: 'wallet-cancel' })}
              connecting={connecting}
              error={connectError}
            />
            {walletConnected || walletRecovering ? (
              <div className="flex flex-col items-center gap-4 p-6 max-w-md w-full">
                <div className="flex items-center gap-2">
                  <span className="inline-block w-3 h-3 rounded-full bg-success-solid" />
                  <span className="text-lg font-semibold text-canvas-text-contrast">Connected</span>
                </div>
                {walletIdentity && grantedWallets.length > 1 ? (
                  <label className="flex flex-col gap-1 w-full max-w-xs text-sm text-canvas-text">
                    <span>Play with</span>
                    {/* appearance-none drops the platform chrome, which ignores padding, so
                        the select sizes like the inputs; the chevron replaces its arrow. */}
                    <div className="relative">
                      <select
                        value={walletIdentity.id}
                        disabled={!walletSwitchAllowed}
                        onChange={(event) =>
                          dispatch({ type: 'wallet-switch', walletId: event.target.value })
                        }
                        className="w-full appearance-none pl-3 pr-8 py-2 rounded-md bg-canvas-bg-subtle text-canvas-text border border-canvas-border outline-none disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {grantedWallets.map((wallet) => (
                          <option key={wallet.id} value={wallet.id}>
                            {walletLabel(wallet)}
                          </option>
                        ))}
                      </select>
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-canvas-text"
                      >
                        ▾
                      </span>
                    </div>
                    {!walletSwitchAllowed && (
                      <span className="text-xs">
                        {switchingWallet
                          ? 'Switching wallets…'
                          : 'Finish the session to switch wallets.'}
                      </span>
                    )}
                    {switchWalletError && (
                      <span className="text-xs text-alert-text break-words">
                        Could not switch wallets: {switchWalletError}
                      </span>
                    )}
                  </label>
                ) : (
                  walletIdentity && (
                    <p
                      className="text-sm text-canvas-text"
                      title={walletIdentity.address ?? undefined}
                    >
                      {walletLabel(walletIdentity)}
                    </p>
                  )
                )}
                {balanceStatus}
                {balance !== undefined && (
                  <p className="text-2xl font-bold text-canvas-text-contrast">
                    {balance.toLocaleString()} {currency.mojos}
                  </p>
                )}
                {topUpOptions && <WalletTopUp options={topUpOptions} shortfall={0n} />}
                <div className="w-full max-w-xs text-sm text-canvas-text">
                  <div className="flex items-center gap-2 mb-1">
                    <span>Transaction fee</span>
                    <ToggleGroup
                      type="single"
                      variant="outline"
                      size="sm"
                      aria-label="Fee unit"
                      value={feeUnit}
                      onValueChange={(unit) => {
                        if (unit === 'mojo' || unit === 'xch') handleFeeUnitChange(unit);
                      }}
                    >
                      <ToggleGroupItem value="mojo" className="h-6 px-2 text-xs">
                        {currency.mojo}
                      </ToggleGroupItem>
                      <ToggleGroupItem value="xch" className="h-6 px-2 text-xs">
                        {currency.xch}
                      </ToggleGroupItem>
                    </ToggleGroup>
                  </div>
                  {feeEditing ? (
                    <>
                      <div className="flex gap-2">
                        <Input
                          ref={feeInputRef}
                          inputMode={feeUnit === 'xch' ? 'decimal' : 'numeric'}
                          value={feeInput}
                          onChange={(e) => setFeeInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && feeInputValid) commitFee();
                            if (e.key === 'Escape') cancelEditFee();
                          }}
                          className="flex-1"
                        />
                        <button
                          onClick={commitFee}
                          disabled={!feeInputValid}
                          className="px-3 py-2 text-sm font-medium rounded-md border border-canvas-border text-canvas-text hover:bg-canvas-bg-hover transition-colors disabled:opacity-40 disabled:cursor-default"
                        >
                          Set
                        </button>
                        <button
                          onClick={cancelEditFee}
                          className="px-3 py-2 text-sm font-medium rounded-md border border-canvas-border text-canvas-text hover:bg-canvas-bg-hover transition-colors"
                        >
                          ✕
                        </button>
                      </div>
                      {feeInputError && feeInput.trim() !== '' ? (
                        <p className="text-xs text-alert-text mt-1 break-words">{feeInputError}</p>
                      ) : null}
                    </>
                  ) : (
                    <button
                      onClick={startEditingFee}
                      className="w-full text-left px-3 py-2 rounded-md bg-canvas-bg-subtle text-canvas-text border border-canvas-border hover:bg-canvas-bg-hover transition-colors cursor-pointer"
                    >
                      {feeDisplayText()} {feeUnit === 'xch' ? currency.xch : currency.mojos}
                    </button>
                  )}
                </div>
                <Button onClick={() => dispatch({ type: 'wallet-disconnect' })}>Disconnect</Button>
              </div>
            ) : walletView.expiredQrWallet ? (
              <div className="flex flex-col items-center gap-4 p-6 max-w-md w-full">
                <p className="text-lg font-semibold text-canvas-text-contrast" role="status">
                  QR code expired
                </p>
                <p className="text-sm text-canvas-text text-center">
                  This connection request timed out. Generate a new QR code to connect your wallet.
                </p>
                <Button
                  onClick={() =>
                    dispatch({
                      type: 'wallet-connect',
                      wallet: walletView.expiredQrWallet!,
                      fresh: true,
                    })
                  }
                >
                  Generate new QR code
                </Button>
                <Button variant="outline" onClick={() => dispatch({ type: 'wallet-cancel' })}>
                  Cancel
                </Button>
              </div>
            ) : connectionSetup && !connectionSetup.skipQr ? (
              <div className="flex flex-col items-center gap-4 p-6 max-w-md w-full">
                <p className="text-lg font-semibold text-canvas-text-contrast" role="status">
                  Connecting wallet…
                </p>
                <p className="text-sm text-canvas-text text-center">
                  Open your Chia wallet and scan this QR code to connect
                </p>
                <div className="p-4 rounded-xl border-2 border-canvas-border bg-white shadow-md">
                  {qrDataUrl ? (
                    <img
                      src={qrDataUrl}
                      alt="Connection QR"
                      className="w-[200px] h-auto rounded-md"
                    />
                  ) : (
                    <div className="w-[200px] h-[200px] flex items-center justify-center text-canvas-solid">
                      Generating…
                    </div>
                  )}
                </div>
                <div className="w-full max-w-sm flex gap-2">
                  <textarea
                    readOnly
                    value={connectionSetup.qrUri}
                    rows={3}
                    className="flex-1 text-xs font-mono rounded-md p-2 border border-canvas-border bg-canvas-bg-subtle text-canvas-text resize-none"
                  />
                  <button
                    onClick={() => void copy(connectionSetup.qrUri)}
                    className="self-center p-2 rounded-md border border-canvas-border text-canvas-text hover:bg-canvas-bg-hover transition-colors"
                    title={copyState === 'failed' ? COPY_FAILED_TITLE : 'Copy URI to clipboard'}
                  >
                    <CopyIcon state={copyState} className="w-4 h-4" />
                  </button>
                </div>
                <div className="w-full max-w-sm text-sm text-canvas-text">
                  <div className="flex items-center gap-2 mb-1">
                    <span>Transaction fee</span>
                    <ToggleGroup
                      type="single"
                      variant="outline"
                      size="sm"
                      aria-label="Fee unit"
                      value={feeUnit}
                      onValueChange={(unit) => {
                        if (unit === 'mojo' || unit === 'xch') handleFeeUnitChange(unit);
                      }}
                    >
                      <ToggleGroupItem value="mojo" className="h-6 px-2 text-xs">
                        {currency.mojo}
                      </ToggleGroupItem>
                      <ToggleGroupItem value="xch" className="h-6 px-2 text-xs">
                        {currency.xch}
                      </ToggleGroupItem>
                    </ToggleGroup>
                  </div>
                  {feeEditing ? (
                    <>
                      <div className="flex gap-2">
                        <Input
                          ref={feeInputRef}
                          inputMode={feeUnit === 'xch' ? 'decimal' : 'numeric'}
                          value={feeInput}
                          onChange={(e) => setFeeInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && feeInputValid) commitFee();
                            if (e.key === 'Escape') cancelEditFee();
                          }}
                          className="flex-1"
                        />
                        <button
                          onClick={commitFee}
                          disabled={!feeInputValid}
                          className="px-3 py-2 text-sm font-medium rounded-md border border-canvas-border text-canvas-text hover:bg-canvas-bg-hover transition-colors disabled:opacity-40 disabled:cursor-default"
                        >
                          Set
                        </button>
                        <button
                          onClick={cancelEditFee}
                          className="px-3 py-2 text-sm font-medium rounded-md border border-canvas-border text-canvas-text hover:bg-canvas-bg-hover transition-colors"
                        >
                          ✕
                        </button>
                      </div>
                      {feeInputError && feeInput.trim() !== '' ? (
                        <p className="text-xs text-alert-text mt-1 break-words">{feeInputError}</p>
                      ) : null}
                    </>
                  ) : (
                    <button
                      onClick={startEditingFee}
                      className="w-full text-left px-3 py-2 rounded-md bg-canvas-bg-subtle text-canvas-text border border-canvas-border hover:bg-canvas-bg-hover transition-colors cursor-pointer"
                    >
                      {feeDisplayText()} {feeUnit === 'xch' ? currency.xch : currency.mojos}
                    </button>
                  )}
                </div>
                <p className="text-sm text-canvas-text animate-pulse">
                  Waiting for approval in your wallet…
                </p>
                <Button onClick={() => dispatch({ type: 'wallet-cancel' })}>Cancel</Button>
              </div>
            ) : connecting ? (
              <div className="flex flex-col items-center gap-4 p-6 max-w-md w-full">
                <div className="w-6 h-6 border-2 border-canvas-border border-t-canvas-text-contrast rounded-full animate-spin" />
                {preparingConnection ? (
                  <p className="text-sm text-canvas-text animate-pulse" role="status">
                    Preparing connection…
                  </p>
                ) : (
                  <>
                    <p className="text-sm text-canvas-text animate-pulse" role="status">
                      Setting up connection.
                    </p>
                    <p className="text-sm text-canvas-text text-center">
                      You may have to approve some operations in your wallet.
                    </p>
                  </>
                )}
                <Button onClick={() => dispatch({ type: 'wallet-cancel' })}>Cancel</Button>
              </div>
            ) : !walletConnected && walletView.hasProvider ? (
              <div className="flex flex-col items-center gap-4 p-6 max-w-md w-full">
                <div className="flex items-center gap-2">
                  <span className="inline-block w-3 h-3 rounded-full bg-alert-solid" />
                  <span className="text-lg font-semibold text-alert-text">Disconnected</span>
                </div>
                <p className="text-sm text-canvas-text">Connection was lost</p>
                <Button onClick={() => dispatch({ type: 'wallet-reconnect' })}>Reconnect</Button>
              </div>
            ) : (
              <div className="flex flex-col justify-center items-center w-full px-4 py-6 gap-4">
                <p className="text-lg font-semibold text-canvas-text-contrast">Choose Connection</p>
                <div className="w-full max-w-sm flex flex-col gap-3">
                  <Button
                    variant="outline"
                    size="lg"
                    className="w-full h-12 text-base"
                    onClick={() =>
                      dispatch({ type: 'wallet-connect', wallet: 'cloud', fresh: true })
                    }
                  >
                    <img src="images/cloud-wallet.svg" alt="" className="block size-6" />
                    Continue with Cloud Wallet
                  </Button>
                  <div className="flex items-center gap-2">
                    <div className="flex-1 border-t border-canvas-border" />
                    <span className="text-canvas-text font-medium text-sm">OR</span>
                    <div className="flex-1 border-t border-canvas-border" />
                  </div>
                  <Button
                    className="w-full"
                    variant="outline"
                    onClick={() =>
                      dispatch({ type: 'wallet-connect', wallet: 'walletconnect', fresh: true })
                    }
                  >
                    Link Wallet
                  </Button>
                  <Button
                    className="w-full"
                    variant="outline"
                    onClick={() =>
                      dispatch({ type: 'wallet-connect', wallet: 'sage', fresh: true })
                    }
                  >
                    Sage Wallet
                  </Button>
                </div>
                <Collapsible className="w-full max-w-sm">
                  <CollapsibleTrigger className="group mx-auto flex items-center gap-1 text-sm text-canvas-text hover:text-canvas-text-contrast transition-colors">
                    Advanced options
                    <ChevronDownIcon className="size-4 transition-transform group-data-[state=open]:rotate-180" />
                  </CollapsibleTrigger>
                  <CollapsibleContent className="flex flex-col items-center gap-3 pt-3">
                    <div className="flex flex-col items-center gap-1">
                      <span className="text-sm text-canvas-text">Network</span>
                      <ToggleGroup
                        type="single"
                        variant="outline"
                        size="sm"
                        aria-label="Network"
                        disabled={networkLocked}
                        value={network}
                        onValueChange={(next) => {
                          if (next === 'mainnet' || next === 'testnet')
                            dispatch({ type: 'network', network: next });
                        }}
                      >
                        <ToggleGroupItem value="mainnet" className="h-7 px-3 text-xs">
                          Mainnet
                        </ToggleGroupItem>
                        <ToggleGroupItem value="testnet" className="h-7 px-3 text-xs">
                          Testnet
                        </ToggleGroupItem>
                      </ToggleGroup>
                      {networkLocked && (
                        <p className="text-xs text-canvas-text text-center">
                          Network is locked for this session
                        </p>
                      )}
                    </div>
                    {__DEV_BUILD__ && (
                      <Button
                        className="w-full"
                        variant="outline"
                        onClick={() =>
                          dispatch({ type: 'wallet-connect', wallet: 'simulator', fresh: true })
                        }
                      >
                        Continue with Simulator
                      </Button>
                    )}
                  </CollapsibleContent>
                </Collapsible>
                {connectError ? (
                  <p className="w-full max-w-sm text-sm text-alert-text text-center break-words">
                    {connectError}
                  </p>
                ) : null}
              </div>
            )}
          </div>

          {/* Hub tab */}
          <div
            role="tabpanel"
            id="panel-hub"
            aria-labelledby="tab-hub"
            style={{
              position: 'absolute',
              inset: 0,
              display: activeTab === 'hub' ? 'flex' : 'none',
              flexDirection: 'column',
            }}
          >
            {hubOrigin ? (
              <>
                <div className="flex items-center justify-between px-4 py-2 border-b border-canvas-border bg-canvas-bg-subtle text-sm text-canvas-text shrink-0">
                  <span>
                    {hubLiveness === 'connected'
                      ? `Connected to ${hubOrigin}`
                      : `${TRACKER_LIVENESS_LABELS[hubLiveness ?? 'disconnected']} from ${hubOrigin}`}
                  </span>
                  <div className="flex items-center gap-2">
                    {hubLiveness === 'disconnected' && (
                      <button
                        onClick={() => dispatch({ type: 'hub-retry' })}
                        className="flex-shrink-0 px-3 py-1.5 rounded-md text-sm font-medium border border-canvas-border hover:bg-canvas-solid transition-colors"
                      >
                        Retry
                      </button>
                    )}
                    <button
                      onClick={() => dispatch({ type: 'hub-disconnect' })}
                      className="flex-shrink-0 px-3 py-1.5 rounded-md text-sm font-medium bg-primary-solid text-primary-on-primary hover:bg-primary-solid-hover transition-colors"
                    >
                      Disconnect
                    </button>
                  </div>
                </div>
                {hubConnectionError && (
                  <p className="px-4 py-2 text-sm text-alert-text bg-canvas-bg-subtle">
                    {hubConnectionError}
                  </p>
                )}
                <HubIframe iframeUrl={iframeUrl} />
              </>
            ) : (
              <HubPicker
                onConnect={(origin) => dispatch({ type: 'hub-connect', origin })}
                connectionError={hubConnectionError}
                defaultHubUrl={lastHubUrl}
              />
            )}
          </div>

          {/* Game Session tab */}
          <div
            role="tabpanel"
            id="panel-game"
            aria-labelledby="tab-game"
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              flexDirection: 'column',
              visibility: activeTab === 'game' ? 'visible' : 'hidden',
            }}
          >
            {terminalFinalizationBlocker && (
              <div
                role="alert"
                className="px-4 py-2 text-sm text-alert-text bg-canvas-bg-subtle border-b border-canvas-border"
              >
                <span className="font-semibold">Session finalization blocked: </span>
                {terminalFinalizationBlocker}
              </div>
            )}
            <GameDashboard
              view={dashboardView}
              balances={statusBarBalances}
              onAction={(action) => dispatch({ type: 'session-action', action })}
              coins={dashboardCoins}
            />
            <div style={{ flex: '1 1 0%', minHeight: 0, overflow: 'auto' }}>
              <Setup2048Provider
                attemptKey={
                  transition.kind === 'pending'
                    ? transition.readyKey
                    : (sessionConfig?.pairingToken ?? null)
                }
              >
                {(() => {
                  const pane = selectGamePaneKind({
                    sessionPaneTransition,
                    keepSession,
                    restoreStatus,
                    restoreError,
                    sessionPhase,
                    hasDashboardModel: dashboardSessionModel !== null,
                    sessionCanMount: sessionConfig !== null,
                  });
                  switch (pane.kind) {
                    case 'transitionCover':
                      return <SessionTransitionSurface />;
                    case 'restoreFailed':
                      return (
                        <div className="w-full h-full flex flex-col items-center justify-center gap-3 text-canvas-text p-8">
                          <h2 className="text-lg font-semibold text-alert-text">Restore failed</h2>
                          <p className="max-w-lg text-sm text-center select-text cursor-text">
                            {pane.error ?? 'The saved session could not be restored.'}
                          </p>
                          <button
                            onClick={() => dispatch({ type: 'reset' })}
                            disabled={startingOver}
                            className="px-4 py-2 rounded-md font-medium text-sm border border-canvas-border text-canvas-text hover:bg-canvas-bg-hover transition-colors disabled:opacity-50"
                          >
                            {startingOver ? 'Starting over\u2026' : 'Start over'}
                          </button>
                        </div>
                      );
                    case 'gameSession':
                      return (
                        <div className="relative w-full h-full">
                          <GameSessionErrorBoundary>
                            {sessionFrontend && sessionPresentation && (
                              <GameSession
                                key={sessionConfig!.pairingToken}
                                params={sessionConfig!}
                                sessionFrontend={sessionFrontend!}
                                presentation={sessionPresentation!}
                                appendGameLog={(line) => dispatch({ type: 'history', line })}
                                suppressPhaseReporting={shouldSuppressPhaseReporting(
                                  restoreBlocked,
                                  terminalPresentation != null,
                                )}
                                terminalPresentation={terminalPresentation}
                                showTransitionSurface={pane.showTransitionSurface}
                                cardDecks={cardDecks}
                                chooseCardDeck={chooseCardDeck}
                              />
                            )}
                          </GameSessionErrorBoundary>
                          {sessionConsentOverlay}
                        </div>
                      );
                    case 'finishedFreeze':
                      return (
                        <div className="relative w-full h-full">
                          <FinishedSessionGameView
                            model={sessionModelForReactProps(dashboardSessionModel!)}
                            myName={finishedSessionIdentity?.myName ?? alias}
                            opponentName={finishedSessionIdentity?.opponentName}
                            cardDecks={cardDecks}
                            chooseCardDeck={chooseCardDeck}
                          />
                          {sessionConsentOverlay}
                        </div>
                      );
                    case 'restoringPlaceholder':
                      return (
                        <div className="w-full h-full flex items-center justify-center text-canvas-solid">
                          Restoring session...
                        </div>
                      );
                    case 'empty':
                      return (
                        <div className="relative w-full h-full">
                          <div className="w-full h-full flex items-center justify-center text-canvas-solid">
                            No active game session
                          </div>
                          {sessionConsentOverlay}
                        </div>
                      );
                  }
                })()}
              </Setup2048Provider>
            </div>
          </div>

          {/* History tab */}
          <div
            role="tabpanel"
            id="panel-history"
            aria-labelledby="tab-history"
            style={{
              position: 'absolute',
              inset: 0,
              padding: '1rem',
              display: activeTab === 'history' ? 'block' : 'none',
            }}
          >
            <HistoryPanel lines={history} />
          </div>

          {/* Log tab */}
          <div
            role="tabpanel"
            id="panel-log"
            aria-labelledby="tab-log"
            style={{
              position: 'absolute',
              inset: 0,
              padding: '1rem',
              display: activeTab === 'log' ? 'block' : 'none',
            }}
          >
            {logLines.length > 0 ? (
              <LogPanel lines={logLines} />
            ) : (
              <div className="w-full h-full flex items-center justify-center text-canvas-solid">
                No log entries yet
              </div>
            )}
          </div>
        </div>

        {confirmDialog && (
          <div
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 9999,
              display: 'flex',
              justifyContent: 'center',
              alignItems: 'center',
              background: 'rgba(0,0,0,0.5)',
            }}
          >
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: '0.75rem',
                padding: '1.5rem',
                borderRadius: '0.5rem',
                border: '1px solid var(--color-canvas-border)',
                background: 'var(--color-canvas-bg)',
                maxWidth: '24rem',
                width: '90%',
              }}
            >
              <p className="text-canvas-text-contrast font-semibold text-lg">
                {confirmDialog.title}
              </p>
              <p className="text-canvas-text text-sm text-center">{confirmDialog.body}</p>
              <button
                onClick={() => dispatch({ type: 'confirm' })}
                className="w-full px-4 py-2 rounded-md font-medium text-sm bg-primary-solid text-primary-on-primary hover:bg-primary-solid-hover transition-colors"
              >
                {confirmDialog.confirmLabel ?? 'Proceed'}
              </button>
              <button
                onClick={() => dispatch({ type: 'cancel-confirmation' })}
                className="w-full px-4 py-2 rounded-md font-medium text-sm border border-canvas-border text-canvas-text hover:bg-canvas-bg-hover transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    </>
  );
};
export default Shell;
