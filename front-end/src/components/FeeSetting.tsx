import { useEffect, useState } from 'react';

import { Button } from 'chia-gaming-ui/components/button';
import { AmountInput, useAmountConfirmation } from 'chia-gaming-ui/blocks/amount-input';

import { HIGH_FEE_BALANCE_PERCENT, HIGH_FEE_MOJOS, highFeeReason } from '../lib/highFee';
import { formatAmount } from '../util';
import { getCurrencyLabels } from '../constants/currency';

/**
 * The saved transaction fee. Edits apply on Set; an unusually high fee also
 * needs its confirmation ticked first.
 */
export function FeeSetting({
  fee,
  balance,
  onSet,
}: {
  /** The saved fee, in mojos. */
  fee: bigint;
  /** Wallet balance in mojos, when known. */
  balance: bigint | undefined;
  onSet: (fee: bigint) => void;
}) {
  const [value, setValue] = useState(fee);
  const [draft, setDraft] = useState<bigint | null>(fee);
  // Remounting the field discards its text, valid or not.
  const [fieldKey, setFieldKey] = useState(0);
  useEffect(() => {
    setValue(fee);
    setDraft(fee);
  }, [fee]);

  const changed = draft !== null && draft !== fee;
  const reason = changed ? highFeeReason(draft, balance) : null;
  const confirmation = useAmountConfirmation(
    draft,
    reason === 'above-limit'
      ? `This fee is more than ${formatAmount(HIGH_FEE_MOJOS)}. It is paid on every transaction.`
      : reason === 'share-of-balance'
        ? `This fee is more than ${HIGH_FEE_BALANCE_PERCENT}% of your wallet balance. It is paid on every transaction.`
        : null,
  );
  const canSet = changed && !confirmation.unconfirmed;
  const set = () => {
    if (canSet) onSet(draft);
  };
  const reset = () => {
    setValue(fee);
    setDraft(fee);
    setFieldKey((key) => key + 1);
  };

  return (
    <div className="flex w-full max-w-xs flex-col gap-2 text-left">
      <AmountInput
        key={fieldKey}
        label="Transaction fee"
        ticker={getCurrencyLabels().xch}
        valueMojos={value}
        onChange={setValue}
        onDraftChange={setDraft}
        allowZero
        warning={confirmation.warning}
        onEnter={set}
        onEscape={reset}
      />
      {draft !== fee && (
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
