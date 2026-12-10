import { forwardRef, useImperativeHandle, useState } from 'react';
import { AmountInput } from 'chia-gaming-ui/blocks/amount-input';
import type { GameProposalFormHandle, HandProposalFormProps } from '../../host';

type CalpokerParameters = bigint;

export const HandProposalForm = forwardRef<
  GameProposalFormHandle<CalpokerParameters>,
  HandProposalFormProps<CalpokerParameters>
>(function HandProposalForm(
  { disabled, maxPerHandMojos, defaultContribution, initialValues, onSubmit, currencyTicker },
  ref,
) {
  const initialAmount = initialValues?.parameters ?? defaultContribution;
  const [amount, setAmount] = useState(initialAmount);
  const [draftValid, setDraftValid] = useState(true);
  useImperativeHandle(ref, () => ({
    getProposal: () =>
      draftValid && amount > 0n && (maxPerHandMojos === null || amount <= maxPerHandMojos)
        ? {
            ok: true,
            parameters: amount,
          }
        : { ok: false, error: 'Enter a positive stake within the available reserve.' },
  }));
  return (
    <AmountInput
      label="Per-player stake"
      valueMojos={amount}
      onChange={setAmount}
      onDraftChange={(value) => setDraftValid(value !== null)}
      ticker={currencyTicker}
      maxMojos={maxPerHandMojos}
      disabled={disabled}
      onEnter={onSubmit}
    />
  );
});
