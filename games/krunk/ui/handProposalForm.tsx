import { forwardRef, useImperativeHandle, useState } from 'react';
import { AmountInput } from 'chia-gaming-ui/blocks/amount-input';
import type { GameProposalFormHandle, HandProposalFormProps } from '../../host';
import { isValidKrunkStake } from './handProposal';

type KrunkParameters = bigint;

export const HandProposalForm = forwardRef<
  GameProposalFormHandle<KrunkParameters>,
  HandProposalFormProps<KrunkParameters>
>(function HandProposalForm(
  { disabled, maxPerHandMojos, defaultContribution, initialValues, onSubmit },
  ref,
) {
  const initialAmount = initialValues
    ? initialValues.parameters
    : defaultContribution > 0n
      ? defaultContribution
      : 100n;
  const [amount, setAmount] = useState(initialAmount);
  const [validationError, setValidationError] = useState<string | null>(null);
  const maxMojos =
    maxPerHandMojos != null ? maxPerHandMojos - (maxPerHandMojos % 100n) : maxPerHandMojos;
  useImperativeHandle(ref, () => ({
    getProposal: () => {
      const error = !isValidKrunkStake(amount)
        ? 'Krunk stakes must be positive multiples of 100 mojos.'
        : maxMojos !== null && amount > maxMojos
          ? 'Per-player stake exceeds the available reserve.'
          : null;
      setValidationError(error);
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
        maxMojos={maxMojos}
        error={
          amount > 0n && !isValidKrunkStake(amount)
            ? 'Krunk stakes must be multiples of 100 mojos.'
            : null
        }
        disabled={disabled}
        onEnter={onSubmit}
      />
      {validationError && isValidKrunkStake(amount) && (
        <p className="text-xs text-alert-text">{validationError}</p>
      )}
    </>
  );
});
