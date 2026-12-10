import type { ReactNode } from 'react';

import { Button } from 'chia-gaming-ui/components/button';
import { AmountWarningNotice, useAmountConfirmation } from 'chia-gaming-ui/blocks/amount-input';
import { useAmountUnit } from 'chia-gaming-ui/blocks/amount-unit';
import {
  HIGH_BUY_IN_BALANCE_PERCENT,
  HIGH_BUY_IN_MOJOS,
  highBuyInReason,
} from 'chia-gaming-ui/lib/amount';

import {
  DEFAULT_CHANNEL_TIMEOUT_BLOCKS,
  DEFAULT_UNROLL_TIMEOUT_BLOCKS,
} from '../lib/session/model';
import { parseOptionalBigInt } from '../lib/session/peerSessionParams';

const DECIMAL_AMOUNT = /^\d+$/;

/** Hub-supplied decimal mojo text; anything else is shown as received. */
function parseBuyIn(raw: string): bigint | null {
  return DECIMAL_AMOUNT.test(raw) ? BigInt(raw) : null;
}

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
  const { format } = useAmountUnit();
  const show = (raw: string) => {
    const mojos = parseBuyIn(raw);
    return mojos === null ? raw : format(mojos);
  };
  const effectiveChannelTimeout =
    parseOptionalBigInt(channelTimeout) ?? DEFAULT_CHANNEL_TIMEOUT_BLOCKS;
  const effectiveUnrollTimeout =
    parseOptionalBigInt(unrollTimeout) ?? DEFAULT_UNROLL_TIMEOUT_BLOCKS;
  return (
    <>
      {myAmount === theirAmount ? (
        <>
          <br />
          Buy-in: <strong>{show(myAmount)}</strong>
        </>
      ) : (
        <>
          <br />
          Your buy-in: <strong>{show(myAmount)}</strong>
          <br />
          Their buy-in: <strong>{show(theirAmount)}</strong>
        </>
      )}
      <br />
      Channel timeout: <strong>{effectiveChannelTimeout.toString()}</strong> blocks
      <br />
      Unroll timeout: <strong>{effectiveUnrollTimeout.toString()}</strong> blocks
    </>
  );
}

/** "New Session" consent for a hub challenge or a peer's session proposal. */
export function SessionConsentDialog({
  invitation,
  myAmount,
  theirAmount,
  channelTimeout,
  unrollTimeout,
  balance,
  status,
  acceptDisabled,
  checkingFunds,
  onAccept,
  onDecline,
}: {
  /** Who is asking, e.g. "Bob would like to play." */
  invitation: ReactNode;
  myAmount: string;
  theirAmount: string;
  channelTimeout?: string;
  unrollTimeout?: string;
  /** Wallet balance in mojos, when known. */
  balance: bigint | undefined;
  /** Balance and top-up notices. */
  status: ReactNode;
  acceptDisabled: boolean;
  checkingFunds: boolean;
  onAccept: () => void;
  onDecline: () => void;
}) {
  const { format } = useAmountUnit();
  const buyIn = parseBuyIn(myAmount);
  const reason = buyIn === null ? null : highBuyInReason(buyIn, balance);
  const confirmation = useAmountConfirmation(
    buyIn,
    reason === 'above-limit'
      ? `Your buy-in is more than ${format(HIGH_BUY_IN_MOJOS)}.`
      : reason === 'share-of-balance'
        ? `Your buy-in is more than ${HIGH_BUY_IN_BALANCE_PERCENT}% of your wallet balance.`
        : null,
  );
  return (
    <div className="absolute inset-0 flex items-center justify-center bg-canvas-bg/80 backdrop-blur-sm z-50">
      <div className="bg-canvas-bg border border-canvas-border rounded-lg p-6 shadow-lg max-w-sm text-center">
        <h2 className="text-lg font-semibold text-canvas-text mb-2">New Session</h2>
        <p className="text-sm text-canvas-text mb-4">
          {invitation}
          <SessionBuyIn
            myAmount={myAmount}
            theirAmount={theirAmount}
            channelTimeout={channelTimeout}
            unrollTimeout={unrollTimeout}
          />
        </p>
        {status}
        {confirmation.warning && (
          <div className="mb-4 text-left">
            <AmountWarningNotice
              warning={{ ...confirmation.warning, confirmLabel: 'Play for this buy-in' }}
            />
          </div>
        )}
        <div className="flex gap-3 justify-center">
          <Button onClick={onAccept} disabled={acceptDisabled || confirmation.unconfirmed}>
            {checkingFunds ? 'Checking funds…' : 'Accept'}
          </Button>
          <Button onClick={onDecline} variant="outline">
            Decline
          </Button>
        </div>
      </div>
    </div>
  );
}
