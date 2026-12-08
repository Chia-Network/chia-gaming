import { forwardRef, useId, useImperativeHandle, useState } from 'react';
import { AmountInput } from 'chia-gaming-ui/blocks/amount-input';
import { Field, FieldLabel } from 'chia-gaming-ui/components/field';
import { Input } from 'chia-gaming-ui/components/input';
import type { GameProposalFormHandle, HandProposalFormProps } from '../../host';
import { formatSpacepokerMojos } from './formatting';
import type { SpacepokerFactoryParameters } from './unitSize';

export const HandProposalForm = forwardRef<
  GameProposalFormHandle<SpacepokerFactoryParameters>,
  HandProposalFormProps<SpacepokerFactoryParameters>
>(function HandProposalForm(
  { disabled, maxPerHandMojos, defaultContribution, initialValues, onSubmit },
  ref,
) {
  const initialParams = initialValues?.parameters ?? null;
  const [betUnitMojos, setBetUnitMojos] = useState(initialParams?.betUnitMojos ?? 1n);
  const [stackSize, setStackSize] = useState(
    initialParams?.stackSize ??
      (defaultContribution > 0n && betUnitMojos > 0n ? defaultContribution / betUnitMojos : 10n),
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const stackSizeId = useId();
  const betSize = betUnitMojos * stackSize;
  const maxUnitSize =
    maxPerHandMojos != null && stackSize > 0n ? maxPerHandMojos / stackSize : null;
  useImperativeHandle(ref, () => ({
    getProposal: () => {
      const error =
        betUnitMojos <= 0n || stackSize < 0n
          ? 'Minimum raise must be positive and stack size cannot be negative.'
          : stackSize > 0n && maxPerHandMojos !== null && betSize > maxPerHandMojos
            ? 'Per-player stake exceeds the available reserve.'
            : null;
      setValidationError(error);
      return error
        ? { ok: false, error }
        : {
            ok: true,
            parameters: { stackSize, betUnitMojos },
          };
    },
  }));
  return (
    <>
      <AmountInput
        label="Minimum raise"
        valueMojos={betUnitMojos}
        onChange={setBetUnitMojos}
        maxMojos={maxUnitSize}
        disabled={disabled}
        onEnter={onSubmit}
      />
      <Field>
        <FieldLabel htmlFor={stackSizeId}>Stack size (units per player)</FieldLabel>
        <Input
          id={stackSizeId}
          inputMode="numeric"
          autoComplete="off"
          value={stackSize.toString()}
          disabled={disabled}
          onChange={(event) => {
            const next = event.target.value.replace(/[^0-9]/g, '');
            setStackSize(BigInt(next || '0'));
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') onSubmit();
          }}
        />
      </Field>
      <div className="text-xs text-canvas-text">
        {stackSize === 0n ? (
          <>No limit · stake resolves from both reserves when accepted</>
        ) : (
          <>
            Per-player stake: {formatSpacepokerMojos(betSize)} · Total game size:{' '}
            {formatSpacepokerMojos(betSize * 2n)}
          </>
        )}
      </div>
      {validationError && <p className="text-xs text-alert-text">{validationError}</p>}
    </>
  );
});
