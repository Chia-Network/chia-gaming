import { forwardRef, useId, useImperativeHandle, useState } from 'react';
import { AmountInput } from 'chia-gaming-ui/blocks/amount-input';
import { Button } from 'chia-gaming-ui/components/button';
import { Field, FieldDescription, FieldError, FieldLabel } from 'chia-gaming-ui/components/field';
import { Input } from 'chia-gaming-ui/components/input';
import { formatXch, mojosToXch, parsePositiveXch } from 'chia-gaming-ui/lib/currency';
import type { GameProposalFormHandle, HandProposalFormProps } from '../../host';
import { MAX_STACK_SIZE, type SpacepokerFactoryParameters } from './unitSize';

const DEFAULT_STACK_SIZE = 50n;
const MIN_PLAYABLE_STACK_SIZE = 2n; // One unit for the ante and one for the first raise.
const SHALLOW_STACK_SIZE = 20n;
const STACK_TOO_SMALL = 'Enter at least 2 units to cover the ante and a minimum raise.';
const RESERVE_TOO_SMALL = 'Both players need enough reserve to cover the ante and a minimum raise.';

export const HandProposalForm = forwardRef<
  GameProposalFormHandle<SpacepokerFactoryParameters>,
  HandProposalFormProps<SpacepokerFactoryParameters>
>(function HandProposalForm(
  { disabled, maxPerHandMojos, defaultContribution, initialValues, onSubmit, currencyTicker },
  ref,
) {
  const initialParams = initialValues?.parameters;
  const defaultRaise = defaultContribution / DEFAULT_STACK_SIZE;
  const [raise, setRaise] = useState(() =>
    mojosToXch(initialParams?.betUnitMojos ?? (defaultRaise > 0n ? defaultRaise : 1n)),
  );
  const betUnitMojos = parsePositiveXch(raise);
  const [stackInput, setStackInput] = useState(
    (initialParams?.stackSize ?? DEFAULT_STACK_SIZE).toString(),
  );
  const [stackLimitError, setStackLimitError] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const stackSizeId = useId();
  const stackSize = stackInput === '' ? null : BigInt(stackInput);
  const requestedStack = stackSize === 0n ? MAX_STACK_SIZE : stackSize;
  const affordableStack =
    maxPerHandMojos === null || betUnitMojos === null ? null : maxPerHandMojos / betUnitMojos;
  const effectiveStack =
    requestedStack !== null && affordableStack !== null && affordableStack < requestedStack
      ? affordableStack
      : requestedStack;
  const maxRaiseMojos = maxPerHandMojos === null ? null : maxPerHandMojos / MIN_PLAYABLE_STACK_SIZE;
  const stackTooSmall = requestedStack !== null && requestedStack < MIN_PLAYABLE_STACK_SIZE;
  const raiseTooLarge =
    maxRaiseMojos !== null && betUnitMojos !== null && betUnitMojos > maxRaiseMojos;
  const isShallow =
    betUnitMojos !== null &&
    effectiveStack !== null &&
    effectiveStack >= MIN_PLAYABLE_STACK_SIZE &&
    effectiveStack < SHALLOW_STACK_SIZE;

  useImperativeHandle(ref, () => ({
    getProposal: () => {
      setSubmitted(true);
      if (stackSize === null) return { ok: false, error: 'Enter a stack size.' };
      if (betUnitMojos === null) return { ok: false, error: 'Enter a positive minimum raise.' };
      if (stackTooSmall) return { ok: false, error: STACK_TOO_SMALL };
      if (raiseTooLarge) return { ok: false, error: RESERVE_TOO_SMALL };
      return { ok: true, parameters: { stackSize, betUnitMojos } };
    },
  }));

  return (
    <>
      <AmountInput
        label="Minimum raise"
        ticker={currencyTicker}
        value={raise}
        onChange={setRaise}
        maxMojos={maxRaiseMojos}
        exceedsLabel={RESERVE_TOO_SMALL}
        disabled={disabled}
        onEnter={onSubmit}
      />
      <Field data-invalid={stackTooSmall || undefined}>
        <FieldLabel htmlFor={stackSizeId}>Stack size (minimum raises per player)</FieldLabel>
        <div className="flex gap-2">
          <Input
            id={stackSizeId}
            inputMode="numeric"
            autoComplete="off"
            value={stackInput}
            aria-invalid={stackTooSmall || undefined}
            disabled={disabled}
            onChange={(event) => {
              const next = event.target.value;
              if (!/^\d*$/.test(next)) return;
              const exceedsLimit = next !== '' && BigInt(next) > MAX_STACK_SIZE;
              setStackLimitError(exceedsLimit);
              if (!exceedsLimit) setStackInput(next);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') onSubmit();
            }}
          />
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            onClick={() => {
              setStackInput('0');
              setStackLimitError(false);
            }}
          >
            Use max
          </Button>
        </div>
        <FieldDescription className="text-canvas-text">
          Enter 0 to play as deep as both reserves allow, up to 1,000.
        </FieldDescription>
        {stackLimitError && <FieldError>Stack size cannot exceed 1,000.</FieldError>}
        {stackTooSmall && <FieldError>{STACK_TOO_SMALL}</FieldError>}
        {submitted && stackSize === null && <FieldError>Enter a stack size.</FieldError>}
      </Field>
      {betUnitMojos !== null &&
        effectiveStack !== null &&
        effectiveStack >= MIN_PLAYABLE_STACK_SIZE && (
          <p className="text-xs text-canvas-text">
            {affordableStack === null ? 'Up to ' : ''}
            {effectiveStack.toLocaleString()} units ·{' '}
            {formatXch(effectiveStack * betUnitMojos, currencyTicker)} per player
            {effectiveStack !== requestedStack && ' with current reserves'}
          </p>
        )}
      {isShallow && (
        <p
          role="status"
          className="w-full rounded-md border border-alert-text p-2 text-sm text-alert-text"
        >
          <strong>Very shallow stacks.</strong> Below 20 units, players can go all-in quickly.
        </p>
      )}
    </>
  );
});
