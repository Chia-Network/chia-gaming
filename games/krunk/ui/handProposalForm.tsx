import { forwardRef, useImperativeHandle, useState } from 'react';
import { AmountInput } from 'chia-gaming-ui/blocks/amount-input';
import { formatXch } from 'chia-gaming-ui/lib/currency';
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
  const [amount, setAmount] = useState(initialAmount);
  const [draftValid, setDraftValid] = useState(true);
  const stakeIncrementError = `Krunk stakes must be multiples of ${formatXch(100n, currencyTicker)}.`;
  const maxMojos =
    maxPerHandMojos != null ? maxPerHandMojos - (maxPerHandMojos % 100n) : maxPerHandMojos;
  useImperativeHandle(ref, () => ({
    getProposal: () => {
      const error = !draftValid
        ? 'Enter a positive stake.'
        : !isValidKrunkStake(amount)
          ? stakeIncrementError
          : maxMojos !== null && amount > maxMojos
            ? 'Per-player stake exceeds the available reserve.'
            : null;
      return error
        ? { ok: false, error }
        : {
            ok: true,
            parameters: amount,
          };
    },
  }));
  return (
    <>
      <AmountInput
        label="Per-player stake"
        valueMojos={amount}
        onChange={setAmount}
        onDraftChange={(value) => setDraftValid(value !== null)}
        ticker={currencyTicker}
        maxMojos={maxMojos}
        error={draftValid && amount > 0n && !isValidKrunkStake(amount) ? stakeIncrementError : null}
        disabled={disabled}
        onEnter={onSubmit}
      />
    </>
  );
});
