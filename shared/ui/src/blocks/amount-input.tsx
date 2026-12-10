import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

import { Checkbox } from 'chia-gaming-ui/components/checkbox';
import { Field, FieldDescription, FieldError, FieldLabel } from 'chia-gaming-ui/components/field';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from 'chia-gaming-ui/components/input-group';
import { amountText, parseAmount, type AmountUnit } from 'chia-gaming-ui/lib/amount';

import { useAmountUnit } from './amount-unit';

/**
 * A soft limit the amount is over. The field stays valid, but the caller
 * should not submit until the player ticks the confirmation.
 */
export interface AmountWarning {
  message: ReactNode;
  confirmed: boolean;
  onConfirmedChange: (confirmed: boolean) => void;
  /** Defaults to "Use this amount". */
  confirmLabel?: string;
}

/**
 * Confirmation state for a soft limit. Confirming applies to one exact
 * amount: changing the amount asks again.
 *
 * `message` is the caller's warning for `mojos`, or null when it is within
 * its limits. `unconfirmed` is true while submitting should stay blocked.
 */
export function useAmountConfirmation(
  mojos: bigint | null,
  message: ReactNode | null,
): { warning: AmountWarning | undefined; unconfirmed: boolean } {
  const [confirmedFor, setConfirmedFor] = useState<bigint | null>(null);
  if (message === null || mojos === null) return { warning: undefined, unconfirmed: false };
  const confirmed = confirmedFor === mojos;
  return {
    warning: {
      message,
      confirmed,
      onConfirmedChange: (next) => setConfirmedFor(next ? mojos : null),
    },
    unconfirmed: !confirmed,
  };
}

/** A soft-limit warning with its confirmation checkbox. */
export function AmountWarningNotice({
  warning,
  disabled,
}: {
  warning: AmountWarning;
  disabled?: boolean;
}) {
  return (
    <div
      role="alert"
      data-slot="amount-warning"
      className="flex flex-col gap-2 rounded-md border border-warning bg-warning/10 p-2 text-sm text-warning-foreground"
    >
      <p>{warning.message}</p>
      <label className="flex items-center gap-2 font-medium">
        <Checkbox
          checked={warning.confirmed}
          disabled={disabled}
          onCheckedChange={(checked) => warning.onConfirmedChange(checked === true)}
        />
        {warning.confirmLabel ?? 'Use this amount'}
      </label>
    </div>
  );
}

export interface AmountInputProps {
  label: string;
  /** Absolute amount in mojos. */
  valueMojos: bigint;
  /** Receives only valid amounts: positive, or also zero with `allowZero`. */
  onChange: (mojos: bigint) => void;
  /** Every edit: the parsed amount, or null while the text is not a valid amount. */
  onDraftChange?: (mojos: bigint | null) => void;
  /** Accept 0 as a valid amount (e.g. a free transaction fee). */
  allowZero?: boolean;
  /** Above this the field flags the overage and offers "Use max". */
  maxMojos?: bigint | null;
  exceedsLabel?: string;
  description?: ReactNode;
  /** Caller-owned rule violation, e.g. a required multiple. */
  error?: ReactNode;
  /** Caller-owned soft limit; see `useAmountConfirmation`. */
  warning?: AmountWarning;
  disabled?: boolean;
  onEnter?: () => void;
  onBlur?: () => void;
  /** Escape restores the text to `valueMojos`, then calls this. */
  onEscape?: () => void;
}

/**
 * Mojo amount entry. Its mojo/XCH switch changes the shared unit preference
 * from the enclosing `AmountUnitProvider`, so every field follows it.
 */
export function AmountInput({
  label,
  valueMojos,
  onChange,
  onDraftChange,
  allowZero = false,
  maxMojos,
  exceedsLabel = 'Exceeds available reserve.',
  description,
  error,
  warning,
  disabled,
  onEnter,
  onBlur,
  onEscape,
}: AmountInputProps) {
  const id = useId();
  const { unit, setUnit, labels } = useAmountUnit();
  // The text and the unit it was typed in. When the shared unit changes, the
  // text is converted on the next render.
  const [draft, setDraft] = useState(() => ({ raw: amountText(valueMojos, unit), unit }));
  const lastReported = useRef(valueMojos);

  const isValidAmount = (mojos: bigint | null): mojos is bigint =>
    mojos !== null && (allowZero ? mojos >= 0n : mojos > 0n);

  // Show the text and report what it means in `nextUnit`, so the caller's
  // amount always matches what the field displays as valid.
  const showText = (nextRaw: string, nextUnit: AmountUnit) => {
    setDraft({ raw: nextRaw, unit: nextUnit });
    const mojos = parseAmount(nextRaw, nextUnit);
    const nextValid = isValidAmount(mojos);
    onDraftChange?.(nextValid ? mojos : null);
    if (nextValid) {
      lastReported.current = mojos;
      onChange(mojos);
    }
  };

  // Text that was invalid in the old unit may be valid in the new one, so
  // keep it as typed and report its meaning in the new unit.
  const convertedText = (nextUnit: AmountUnit) => {
    const mojos = parseAmount(draft.raw, draft.unit);
    return mojos === null ? draft.raw : amountText(mojos, nextUnit);
  };

  // Another field (or this one) changed the shared unit.
  useEffect(() => {
    if (draft.unit !== unit) showText(convertedText(unit), unit);
    // Only a unit change converts; showText reads the latest draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unit]);

  // The caller changed the value (e.g. "Use max"): show it in the current unit.
  useEffect(() => {
    if (valueMojos === lastReported.current) return;
    lastReported.current = valueMojos;
    setDraft({ raw: amountText(valueMojos, unit), unit });
  }, [unit, valueMojos]);

  const raw = draft.unit === unit ? draft.raw : convertedText(unit);
  const parsed = parseAmount(raw, unit);
  const valid = isValidAmount(parsed);
  const exceeds = valid && maxMojos != null && parsed > maxMojos;
  const otherUnit: AmountUnit = unit === 'mojo' ? 'xch' : 'mojo';
  const invalid = !valid || exceeds || !!error;
  const unitLabel = (u: AmountUnit) => (u === 'xch' ? labels.xch : labels.mojo);

  return (
    <Field data-invalid={invalid || undefined}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <InputGroup>
        <InputGroupInput
          id={id}
          inputMode={unit === 'xch' ? 'decimal' : 'numeric'}
          autoComplete="off"
          value={raw}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          onChange={(event) => showText(event.target.value, unit)}
          onBlur={onBlur}
          onKeyDown={(event) => {
            if (event.key === 'Enter') onEnter?.();
            if (event.key === 'Escape' && onEscape) {
              setDraft({ raw: amountText(valueMojos, unit), unit });
              onDraftChange?.(valueMojos);
              onEscape();
            }
          }}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            disabled={disabled}
            aria-label={`Enter in ${unitLabel(otherUnit)}`}
            title={`Enter in ${unitLabel(otherUnit)}`}
            onClick={() => {
              showText(convertedText(otherUnit), otherUnit);
              setUnit(otherUnit);
            }}
          >
            {unitLabel(unit)}
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      {description ? <FieldDescription>{description}</FieldDescription> : null}
      {!valid ? (
        <FieldError>{allowZero ? 'Enter a valid amount.' : 'Enter a positive amount.'}</FieldError>
      ) : null}
      {exceeds && maxMojos != null ? (
        <FieldError>
          {exceedsLabel}{' '}
          {maxMojos > 0n && (
            <button
              type="button"
              className="font-medium underline"
              disabled={disabled}
              onClick={() => onChange(maxMojos)}
            >
              {`Use max (${amountText(maxMojos, unit)} ${unitLabel(unit)})`}
            </button>
          )}
        </FieldError>
      ) : null}
      {error ? <FieldError>{error}</FieldError> : null}
      {valid && !exceeds && warning ? (
        <AmountWarningNotice warning={warning} disabled={disabled} />
      ) : null}
    </Field>
  );
}
