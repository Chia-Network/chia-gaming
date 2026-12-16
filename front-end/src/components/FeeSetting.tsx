import { useState } from 'react';

import { mojosToXch, parseXch } from 'chia-gaming-ui/lib/currency';
import { Button } from 'chia-gaming-ui/components/button';
import { AmountInput, useAmountConfirmation } from 'chia-gaming-ui/blocks/amount-input';

import { HIGH_FEE_BALANCE_PERCENT, HIGH_FEE_MOJOS, highFeeReason } from '../lib/highFee';
import { DEFAULT_TRANSACTION_FEE_MOJOS } from '../constants/fees';
import { formatAmount } from '../util';
import { getCurrencyLabels } from '../constants/currency';

/**
 * The saved transaction fee. Edits apply on Set; an unusually high fee also
 * needs its confirmation ticked first.
 *
 * The caller owns the unsaved text (`draft`) so an edit survives this field
 * unmounting, e.g. while wallet pairing replaces the QR code.
 */
export function FeeSetting({
  fee,
  balance,
  balancePollFailed,
  draft,
  onDraftChange,
  onSet,
}: {
  /** The saved fee, in mojos. */
  fee: bigint;
  /** Wallet balance in mojos, when known. */
  balance: bigint | undefined;
  /** The last balance poll failed, so `balance` is unknown for now. */
  balancePollFailed: boolean;
  /** Unsaved decimal XCH text, or null to show the saved fee. */
  draft: string | null;
  onDraftChange: (draft: string | null) => void;
  onSet: (fee: bigint) => void;
}) {
  // A failed balance poll clears the balance; that must not lift a warning,
  // so the last balance stands in until the next poll. Any other cleared
  // balance (a new connection, or switching wallets or vaults) is a different
  // wallet's, so it is forgotten until the new balance arrives.
  const [lastBalance, setLastBalance] = useState(balance);
  const knownBalance = balance ?? (balancePollFailed ? lastBalance : undefined);
  if (knownBalance !== lastBalance) setLastBalance(knownBalance);

  const text = draft ?? mojosToXch(fee);
  const amount = parseXch(text);
  const reason = amount === null ? null : highFeeReason(amount, knownBalance);
  const message =
    reason === 'above-limit'
      ? `This fee is more than ${formatAmount(HIGH_FEE_MOJOS)}. It is paid on every transaction.`
      : reason === 'share-of-balance'
        ? `This fee is more than ${HIGH_FEE_BALANCE_PERCENT}% of your wallet balance. It is paid on every transaction.`
        : reason === 'balance-unknown'
          ? `Your wallet balance is not known yet, and this fee is more than the default ${formatAmount(DEFAULT_TRANSACTION_FEE_MOJOS)}. It is paid on every transaction.`
          : null;
  const unchanged = amount === fee;
  const confirmation = useAmountConfirmation(amount, unchanged ? null : message);
  const canSet = amount !== null && !unchanged && !confirmation.unconfirmed;
  const reset = () => onDraftChange(null);
  const set = () => {
    if (canSet) {
      onSet(amount);
      reset();
    } else if (unchanged) {
      reset();
    }
  };

  return (
    <div className="flex w-full max-w-xs flex-col gap-2 text-left">
      <AmountInput
        label="Transaction fee"
        ticker={getCurrencyLabels().xch}
        value={text}
        onChange={onDraftChange}
        // The saved fee is already in use, so it needs no confirmation, but
        // it stays flagged, e.g. after the balance drops.
        description={
          unchanged && message ? <span className="text-warning-foreground">{message}</span> : null
        }
        allowZero
        warning={confirmation.warning}
        onEnter={set}
        onEscape={reset}
      />
      {!unchanged && (
        <div className="flex gap-2">
          <Button size="sm" onClick={set} disabled={!canSet}>
            Set fee
          </Button>
          <Button size="sm" variant="outline" onClick={reset}>
            Cancel
          </Button>
        </div>
      )}
    </div>
  );
}
