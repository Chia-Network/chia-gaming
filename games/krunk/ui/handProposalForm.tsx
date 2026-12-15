import { forwardRef, useImperativeHandle, useState } from 'react';
import { AmountInput } from 'chia-gaming-ui/blocks/amount-input';
import { formatXch, mojosToXch, parsePositiveXch } from 'chia-gaming-ui/lib/currency';
import type { GameProposalFormHandle, HandProposalFormProps } from '../../host';
import { isValidKrunkStake } from './handProposal';

type KrunkParameters = bigint;

export const HandProposalForm = forwardRef<
  GameProposalFormHandle<KrunkParameters>,
  HandProposalFormProps<KrunkParameters>
>(function HandProposalForm(
  { disabled, maxPerHandMojos, defaultContribution, initialValues, onSubmit, currencyTicker },
  ref,
) {
  const initialAmount = initialValues
    ? initialValues.parameters
    : defaultContribution > 0n
      ? defaultContribution
      : 100n;
  const [text, setText] = useState(() => mojosToXch(initialAmount));
  const amount = parsePositiveXch(text);
  const stakeIncrementError = `Krunk stakes must be multiples of ${formatXch(100n, currencyTicker)}.`;
  const maxMojos =
    maxPerHandMojos != null ? maxPerHandMojos - (maxPerHandMojos % 100n) : maxPerHandMojos;
  useImperativeHandle(ref, () => ({
    getProposal: () => {
      if (amount === null) return { ok: false, error: 'Enter a positive stake.' };
      if (!isValidKrunkStake(amount)) return { ok: false, error: stakeIncrementError };
      if (maxMojos !== null && amount > maxMojos) {
        return { ok: false, error: 'Per-player stake exceeds the available reserve.' };
      }
      return { ok: true, parameters: amount };
    },
  }));
  return (
    <>
      <AmountInput
        label="Per-player stake"
        value={text}
        onChange={setText}
        ticker={currencyTicker}
        maxMojos={maxMojos}
        error={amount !== null && !isValidKrunkStake(amount) ? stakeIncrementError : null}
        disabled={disabled}
        onEnter={onSubmit}
      />
    </>
  );
});
