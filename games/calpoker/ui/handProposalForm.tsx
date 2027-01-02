import { forwardRef, useImperativeHandle, useState } from 'react';
import { AmountInput } from 'chia-gaming-ui/blocks/amount-input';
import { mojosToXch, parsePositiveXch } from 'chia-gaming-ui/lib/currency';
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
  const [text, setText] = useState(() => mojosToXch(initialAmount));
  const amount = parsePositiveXch(text);
  useImperativeHandle(ref, () => ({
    getProposal: () =>
      amount !== null && (maxPerHandMojos === null || amount <= maxPerHandMojos)
        ? {
            ok: true,
            parameters: amount,
          }
        : { ok: false, error: 'Enter a positive stake within the available reserve.' },
  }));
  return (
    <AmountInput
      label="Per-player stake"
      value={text}
      onChange={setText}
      ticker={currencyTicker}
      maxMojos={maxPerHandMojos}
      disabled={disabled}
      onEnter={onSubmit}
    />
  );
});
