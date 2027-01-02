import { useState, useEffect, useRef } from 'react';
import { useHubSocket, ChallengeReceived } from './useHubSocket';
import { Edit, Cross, User, Crown, Swords } from 'lucide-react';
import timeoutBounds from 'chia-gaming-protocol-constants';
import { Button } from './button';
import { aliasError } from './alias';
import { formatXch, mojosToXch, parseXch } from 'chia-gaming-ui/lib/currency';
import { embeddingParent, isReconnectRequest, postConnectionState } from './parentLink';

const MIN_TIMEOUT_BLOCKS = timeoutBounds.sessionTimeoutBlocks.min;
const MAX_TIMEOUT_BLOCKS = timeoutBounds.sessionTimeoutBlocks.max;
const DEFAULT_BUY_IN = mojosToXch(100n);

function isTimeoutInRange(value: string | undefined): boolean {
  if (!value) return true;
  const n = Number(value);
  return Number.isInteger(n) && n >= MIN_TIMEOUT_BLOCKS && n <= MAX_TIMEOUT_BLOCKS;
}

function isAmountValid(value: string | undefined): boolean {
  return !!value && /^[1-9][0-9]*$/.test(value);
}

function formatAmount(mojoStr: string): string {
  return formatXch(BigInt(mojoStr));
}

const BUSY_REASON_LABELS: ReadonlyArray<[string, string]> = [
  ['in-session', 'In a session'],
  ['restoring', 'Restoring a session'],
  ['starting', 'Starting a session'],
  ['wallet-reconnecting', 'Wallet reconnecting'],
  ['wallet-disconnected', 'Wallet disconnected'],
  ['blockchain-not-ready', 'Blockchain not ready'],
];

function busyLabel(reasons: string[] | undefined): string {
  const labels = BUSY_REASON_LABELS.filter(([id]) => reasons?.includes(id)).map(
    ([, label]) => label,
  );
  return labels.length > 0 ? labels.join(', ') : 'Busy';
}

function isImeKey(event: KeyboardEvent): boolean {
  // Safari can end composition before dispatching its confirming keydown.
  return event.isComposing || event.keyCode === 229;
}

const HubScreen = ({ sessionId }: { sessionId: string }) => {
  // Text in the name field; `committedAlias` is the last name sent to the hub.
  const [myAlias, setMyAlias] = useState('');
  const [committedAlias, setCommittedAlias] = useState('');
  const [aliasConfirmed, setAliasConfirmed] = useState(false);
  const [editingAlias, setEditingAlias] = useState(false);
  const [aliasErrorText, setAliasErrorText] = useState<string | null>(null);

  const {
    players,
    hubUpdateReceived,
    pendingChallenges,
    challengeSent,
    isConnected,
    initialConnectionFailed,
    reconnectBlocked,
    connectionState,
    reconnectNow,
    savedAlias,
    aliasLoaded,
    joinHub,
    setAlias,
    sendChallenge,
    acceptChallenge,
    declineChallenge,
    cancelChallenge,
    setHubAlias,
    publicId,
  } = useHubSocket(new URL('../../', document.baseURI).href, sessionId);

  // The player app shows the one connection banner for both its own hub
  // connection and this frame's, and asks this frame to reconnect with it.
  useEffect(() => {
    const parent = embeddingParent();
    if (parent) postConnectionState(parent, connectionState);
  }, [connectionState]);
  useEffect(() => {
    const parent = embeddingParent();
    if (!parent) return;
    const handleMessage = (event: MessageEvent) => {
      if (isReconnectRequest(event, parent)) reconnectNow();
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [reconnectNow]);

  const autoJoinedRef = useRef(false);
  useEffect(() => {
    if (!aliasLoaded || autoJoinedRef.current) return;
    autoJoinedRef.current = true;
    if (savedAlias) {
      setMyAlias(savedAlias);
      setCommittedAlias(savedAlias);
      setAliasConfirmed(true);
      joinHub(savedAlias);
    }
  }, [aliasLoaded, savedAlias, joinHub]);

  // The name the hub has for this player, once it reports one.
  const hubAlias = players.find((p) => p.id === publicId)?.alias;
  const displayedAlias = hubAlias ?? committedAlias;

  function confirmAlias() {
    const error = aliasError(myAlias);
    setAliasErrorText(error);
    if (error) return;
    const trimmed = myAlias.trim();
    setAlias(trimmed);
    setMyAlias(trimmed);
    setCommittedAlias(trimmed);
    setAliasConfirmed(true);
    joinHub(trimmed);
  }

  // The player app's sandboxed hub iframe cannot submit HTML forms.
  function commitEdit() {
    // An invalid name keeps the editor open with the reason, instead of
    // showing a name the hub would reject.
    const error = aliasError(myAlias);
    setAliasErrorText(error);
    if (error) return;
    const trimmed = myAlias.trim();
    setEditingAlias(false);
    setMyAlias(trimmed);
    setCommittedAlias(trimmed);
    setHubAlias(publicId ?? '', trimmed);
  }

  function startEdit() {
    setMyAlias(displayedAlias);
    setAliasErrorText(null);
    setEditingAlias(true);
  }

  function cancelEdit() {
    setMyAlias(displayedAlias);
    setAliasErrorText(null);
    setEditingAlias(false);
  }

  const autoDeclinedRef = useRef(new Set<string>());
  useEffect(() => {
    for (const pending of pendingChallenges) {
      if (autoDeclinedRef.current.has(pending.challenge_id)) continue;
      const { channel_timeout, unroll_timeout, challenger_amount, target_amount } = pending;
      if (!isTimeoutInRange(channel_timeout) || !isTimeoutInRange(unroll_timeout)) {
        console.warn(
          `[hub] auto-declining challenge ${pending.challenge_id}: ` +
            `timeouts out of range (channel=${channel_timeout}, unroll=${unroll_timeout}, ` +
            `allowed=${MIN_TIMEOUT_BLOCKS}–${MAX_TIMEOUT_BLOCKS})`,
        );
        autoDeclinedRef.current.add(pending.challenge_id);
        declineChallenge(pending.challenge_id);
        continue;
      }
      if (!isAmountValid(challenger_amount) || !isAmountValid(target_amount)) {
        console.warn(
          `[hub] auto-declining challenge ${pending.challenge_id}: ` +
            `invalid amounts (challenger=${challenger_amount}, target=${target_amount})`,
        );
        autoDeclinedRef.current.add(pending.challenge_id);
        declineChallenge(pending.challenge_id);
      }
    }
  }, [pendingChallenges, declineChallenge]);

  const [challengeTarget, setChallengeTarget] = useState<{ id: string; alias: string } | null>(
    null,
  );
  const [challengeAmount, setChallengeAmount] = useState(DEFAULT_BUY_IN);
  const [asymmetricAmounts, setAsymmetricAmounts] = useState(false);
  const [challengerAmount, setChallengerAmount] = useState(DEFAULT_BUY_IN);
  const [targetAmount, setTargetAmount] = useState(DEFAULT_BUY_IN);
  const [challengeChannelTimeout, setChallengeChannelTimeout] = useState('15');
  const [challengeUnrollTimeout, setChallengeUnrollTimeout] = useState('15');

  function openChallengeDialog(targetId: string, targetAlias: string) {
    setChallengeTarget({ id: targetId, alias: targetAlias });
    setAsymmetricAmounts(false);
    setChallengerAmount(challengeAmount);
    setTargetAmount(challengeAmount);
  }

  function submitChallenge() {
    if (!challengeTarget || !timeoutsValid || challengeSent || !amountsValid) return;
    sendChallenge(
      challengeTarget.id,
      myAmount.toString(),
      theirAmount.toString(),
      challengeChannelTimeout,
      challengeUnrollTimeout,
    );
    setChallengeTarget(null);
  }

  const myAmount = parseXch(asymmetricAmounts ? challengerAmount : challengeAmount);
  const theirAmount = parseXch(asymmetricAmounts ? targetAmount : challengeAmount);
  const amountsValid =
    myAmount !== null && myAmount > 0n && theirAmount !== null && theirAmount > 0n;
  const timeoutsValid =
    isTimeoutInRange(challengeChannelTimeout) && isTimeoutInRange(challengeUnrollTimeout);

  if (initialConnectionFailed) {
    return (
      <div className="p-4 sm:p-6 min-h-screen bg-canvas-bg-subtle flex items-center justify-center">
        <div className="w-full max-w-sm space-y-3 text-center">
          {reconnectBlocked ? (
            <p className="text-sm text-canvas-text">
              This player is active in another tab/window. Close the other tab or use a separate
              browser profile for Alice/Bob.
            </p>
          ) : (
            <>
              <h2 className="text-xl font-bold text-canvas-text-contrast">Waiting for the hub</h2>
              <p className="text-sm text-canvas-text">The connection status is shown above.</p>
            </>
          )}
        </div>
      </div>
    );
  }

  if (!aliasLoaded) {
    return (
      <div className="p-4 sm:p-6 min-h-screen bg-canvas-bg-subtle flex items-center justify-center">
        <p className="text-canvas-text">Loading...</p>
      </div>
    );
  }

  if (!aliasConfirmed) {
    return (
      <div className="p-4 sm:p-6 min-h-screen bg-canvas-bg-subtle flex flex-col items-center justify-center">
        <div className="w-full max-w-sm space-y-4">
          <h2 className="text-xl font-bold text-canvas-text-contrast text-center">
            Choose a Display Name
          </h2>
          <p className="text-sm text-canvas-text text-center">
            Pick a name other players will see in the hub.
          </p>
          <input
            autoFocus
            className="w-full px-3 py-2 rounded bg-canvas-bg text-canvas-text border border-canvas-border outline-none text-center text-lg"
            placeholder="Your name"
            value={myAlias}
            onChange={(e) => {
              setMyAlias(e.target.value);
              setAliasErrorText(null);
            }}
            onKeyDown={(e) => e.key === 'Enter' && confirmAlias()}
          />
          {aliasErrorText && (
            <p role="alert" className="text-sm text-red-500 text-center">
              {aliasErrorText}
            </p>
          )}
          <Button variant="solid" color="primary" size="default" onClick={confirmAlias} fullWidth>
            Join Hub
          </Button>
        </div>
      </div>
    );
  }

  const myStatus = players.find((p) => p.id === publicId)?.status;
  const iAmUnavailable = myStatus === 'playing' || myStatus === 'busy';

  return (
    <div className="p-4 sm:p-6 min-h-screen bg-canvas-bg-subtle">
      <div className="mb-4">
        <h2 className="text-xl font-bold text-canvas-text-contrast">Game Hub</h2>
      </div>

      <div className="mb-4">
        {editingAlias ? (
          <div
            className="flex flex-row gap-2 items-center"
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !isImeKey(event.nativeEvent)) {
                event.preventDefault();
                cancelEdit();
              }
            }}
          >
            <input
              autoFocus
              aria-label="alias-input"
              className="px-3 py-2 rounded bg-canvas-bg text-canvas-text border border-canvas-border outline-none"
              placeholder="Enter new alias"
              value={myAlias}
              onChange={(e) => {
                setMyAlias(e.target.value);
                setAliasErrorText(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !isImeKey(event.nativeEvent)) {
                  event.preventDefault();
                  commitEdit();
                }
              }}
            />
            <button
              type="button"
              aria-label="save-alias"
              onClick={commitEdit}
              className="px-4 py-2 rounded bg-primary-solid text-primary-on-primary hover:bg-primary-solid-hover font-medium"
            >
              Save
            </button>
            <button
              type="button"
              aria-label="cancel-alias-edit"
              onClick={cancelEdit}
              className="w-8 h-8 flex items-center justify-center text-primary-solid hover:text-primary-solid-hover"
            >
              <Cross className="w-5 h-5" />
            </button>
          </div>
        ) : (
          <div className="flex flex-row items-center gap-2">
            <p className="text-canvas-text">
              Your name:&nbsp;
              <strong className="text-canvas-text-contrast font-bold">{displayedAlias}</strong>
            </p>
            <button
              aria-label="edit-alias"
              onClick={startEdit}
              className="text-canvas-solid w-6 h-6 flex items-center justify-center"
            >
              <Edit className="w-4 h-4" />
            </button>
          </div>
        )}
        {aliasErrorText && (
          <p role="alert" className="mt-2 text-sm text-red-500">
            {aliasErrorText}
          </p>
        )}
      </div>

      <div className="border-b border-canvas-line mb-4" />

      {pendingChallenges
        .filter(
          (pending) =>
            isTimeoutInRange(pending.channel_timeout) &&
            isTimeoutInRange(pending.unroll_timeout) &&
            isAmountValid(pending.challenger_amount) &&
            isAmountValid(pending.target_amount),
        )
        .map((pending) => (
          <IncomingChallengeDialog
            key={pending.challenge_id}
            challenge={pending}
            onAccept={() => acceptChallenge(pending.challenge_id)}
            onDecline={() => declineChallenge(pending.challenge_id)}
          />
        ))}

      {challengeTarget && (
        <div className="mb-4 p-4 rounded-lg bg-canvas-bg border border-canvas-border space-y-3">
          <p className="text-canvas-text-contrast font-medium">
            Challenge <strong>{challengeTarget.alias}</strong>
          </p>
          <div className="space-y-2">
            {asymmetricAmounts ? (
              <>
                <label className="block text-sm text-canvas-text">
                  Your buy-in (XCH)
                  <input
                    inputMode="decimal"
                    value={challengerAmount}
                    onChange={(e) => setChallengerAmount(e.target.value)}
                    className="mt-1 block w-full px-3 py-2 rounded bg-canvas-bg-subtle text-canvas-text border border-canvas-border outline-none"
                  />
                </label>
                <label className="block text-sm text-canvas-text">
                  Their buy-in (XCH)
                  <input
                    inputMode="decimal"
                    value={targetAmount}
                    onChange={(e) => setTargetAmount(e.target.value)}
                    className="mt-1 block w-full px-3 py-2 rounded bg-canvas-bg-subtle text-canvas-text border border-canvas-border outline-none"
                  />
                </label>
              </>
            ) : (
              <label className="block text-sm text-canvas-text">
                Buy-in per player (XCH)
                <input
                  inputMode="decimal"
                  value={challengeAmount}
                  onChange={(e) => setChallengeAmount(e.target.value)}
                  className="mt-1 block w-full px-3 py-2 rounded bg-canvas-bg-subtle text-canvas-text border border-canvas-border outline-none"
                />
              </label>
            )}
            <label className="flex items-center gap-2 text-sm text-canvas-text cursor-pointer">
              <input
                type="checkbox"
                checked={asymmetricAmounts}
                onChange={(e) => {
                  setAsymmetricAmounts(e.target.checked);
                  if (e.target.checked) {
                    setChallengerAmount(challengeAmount);
                    setTargetAmount(challengeAmount);
                  }
                }}
                className="rounded border-canvas-border"
              />
              Different amounts for each player
            </label>
            <label className="block text-sm text-canvas-text">
              Channel timeout (blocks, {MIN_TIMEOUT_BLOCKS}–{MAX_TIMEOUT_BLOCKS})
              <input
                type="number"
                min={MIN_TIMEOUT_BLOCKS}
                max={MAX_TIMEOUT_BLOCKS}
                value={challengeChannelTimeout}
                onChange={(e) => setChallengeChannelTimeout(e.target.value)}
                className={`mt-1 block w-full px-3 py-2 rounded bg-canvas-bg-subtle text-canvas-text border outline-none ${
                  isTimeoutInRange(challengeChannelTimeout)
                    ? 'border-canvas-border'
                    : 'border-red-500'
                }`}
              />
            </label>
            <label className="block text-sm text-canvas-text">
              Unroll timeout (blocks, {MIN_TIMEOUT_BLOCKS}–{MAX_TIMEOUT_BLOCKS})
              <input
                type="number"
                min={MIN_TIMEOUT_BLOCKS}
                max={MAX_TIMEOUT_BLOCKS}
                value={challengeUnrollTimeout}
                onChange={(e) => setChallengeUnrollTimeout(e.target.value)}
                className={`mt-1 block w-full px-3 py-2 rounded bg-canvas-bg-subtle text-canvas-text border outline-none ${
                  isTimeoutInRange(challengeUnrollTimeout)
                    ? 'border-canvas-border'
                    : 'border-red-500'
                }`}
              />
            </label>
          </div>
          {!amountsValid && (
            <p className="text-sm text-red-500">Enter a positive XCH buy-in for each player.</p>
          )}
          {!timeoutsValid && (
            <p className="text-sm text-red-500">
              Timeouts must be between {MIN_TIMEOUT_BLOCKS} and {MAX_TIMEOUT_BLOCKS} blocks.
            </p>
          )}
          <div className="flex gap-2">
            <Button
              variant="solid"
              color="primary"
              size="sm"
              onClick={submitChallenge}
              disabled={!amountsValid || !timeoutsValid || challengeSent}
            >
              Send Challenge
            </Button>
            <Button variant="solid" size="sm" onClick={() => setChallengeTarget(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {challengeSent && (
        <div className="mb-4 p-3 rounded-lg bg-canvas-base border border-canvas-border text-canvas-text text-sm flex items-center justify-between">
          <span>Waiting for opponent to respond to your challenge...</span>
          <Button variant="solid" size="sm" onClick={cancelChallenge}>
            Cancel
          </Button>
        </div>
      )}
      {/* Reconnecting is reported by the player app's banner above this frame. */}
      {reconnectBlocked && (
        <div className="mb-4 p-3 rounded-lg bg-canvas-base border border-canvas-border text-canvas-text text-sm">
          This player is active in another tab/window. Close the other tab or use a separate browser
          profile for Alice/Bob.
        </div>
      )}

      <h3 className="text-lg font-semibold text-canvas-text-contrast mb-3">Connected Players</h3>

      {players.length === 0 ? (
        <div className="text-center py-8 text-canvas-text">
          <User
            className="mx-auto mb-2"
            style={{ fontSize: 48, color: 'var(--color-canvas-solid)' }}
          />
          {hubUpdateReceived ? (
            <>
              <h6 className="text-lg font-medium text-canvas-text-contrast">
                No Other Players Connected
              </h6>
              <p className="text-sm text-canvas-text">Waiting for others to join...</p>
            </>
          ) : (
            <>
              <h6 className="text-lg font-medium text-canvas-text-contrast">Waiting for Hub</h6>
              <p className="text-sm text-canvas-text">No hub update received yet...</p>
            </>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          {players.map((player) => {
            const isMe = player.id === publicId;
            const isUnavailable = player.status === 'playing' || player.status === 'busy';

            return (
              <div
                key={player.id}
                className="flex items-center justify-between p-3 rounded-lg bg-canvas-bg border border-canvas-border"
              >
                <div className="flex items-center gap-2">
                  {isMe ? (
                    <span className="inline-flex items-center gap-1 text-canvas-text-contrast font-medium">
                      <Crown className="w-4 h-4" style={{ color: 'var(--color-warning-solid)' }} />
                      {player.alias} (You)
                    </span>
                  ) : (
                    <span className="text-canvas-text">{player.alias}</span>
                  )}
                </div>

                {isUnavailable ? (
                  <span className="text-sm text-canvas-text italic">
                    {player.status === 'playing'
                      ? `Playing vs ${player.opponent_alias}`
                      : busyLabel(player.busy_reasons)}
                  </span>
                ) : (
                  !isMe && (
                    <Button
                      variant="solid"
                      color="primary"
                      size="sm"
                      disabled={
                        reconnectBlocked ||
                        !isConnected ||
                        challengeSent ||
                        !!challengeTarget ||
                        iAmUnavailable
                      }
                      onClick={() => openChallengeDialog(player.id, player.alias)}
                      leadingIcon={<Swords className="w-4 h-4" />}
                    >
                      Challenge
                    </Button>
                  )
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

function IncomingChallengeDialog({
  challenge,
  onAccept,
  onDecline,
}: {
  challenge: ChallengeReceived;
  onAccept: () => void;
  onDecline: () => void;
}) {
  const symmetric = challenge.challenger_amount === challenge.target_amount;
  return (
    <div className="mb-4 p-4 rounded-lg bg-canvas-base border border-canvas-border">
      <p className="text-canvas-text-contrast font-medium mb-2">
        <strong>{challenge.from_alias}</strong> challenges you
      </p>
      <p className="text-sm text-canvas-text mb-3">
        {symmetric ? (
          <>Buy-in: {formatAmount(challenge.challenger_amount)} each</>
        ) : (
          <>
            Their buy-in: {formatAmount(challenge.challenger_amount)}
            <br />
            Your buy-in: {formatAmount(challenge.target_amount)}
          </>
        )}
        {challenge.channel_timeout && (
          <>
            <br />
            Channel timeout: {challenge.channel_timeout} blocks
          </>
        )}
        {challenge.unroll_timeout && (
          <>
            <br />
            Unroll timeout: {challenge.unroll_timeout} blocks
          </>
        )}
      </p>
      <div className="flex gap-2">
        <Button variant="solid" color="primary" size="sm" onClick={onAccept}>
          Accept
        </Button>
        <Button variant="solid" size="sm" onClick={onDecline}>
          Decline
        </Button>
      </div>
    </div>
  );
}

export default HubScreen;
