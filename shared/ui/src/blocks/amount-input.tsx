import { useId, useState, type ReactNode } from 'react';

import { Checkbox } from 'chia-gaming-ui/components/checkbox';
import { Field, FieldDescription, FieldError, FieldLabel } from 'chia-gaming-ui/components/field';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from 'chia-gaming-ui/components/input-group';

import { formatXch, mojosToXch, parsePositiveXch, parseXch } from 'chia-gaming-ui/lib/currency';

/**
 * A soft limit the amount is over. The field stays valid, but the caller
 * should not submit until the player ticks the confirmation.
 */
export interface AmountWarning {
  message: ReactNode;
  confirmed: boolean;
  onConfirmedChange: (confirmed: boolean) => void;
}

/**
 * Confirmation state for a soft limit. Confirming applies to one exact
 * amount while it stays warned: changing the amount, or leaving the warning
 * (e.g. on Cancel), forgets it, so returning to the amount asks again.
 *
 * `message` is the caller's warning for `mojos`, or null when it is within
 * its limits. `unconfirmed` is true while submitting should stay blocked.
 */
export function useAmountConfirmation(
  mojos: bigint | null,
  message: ReactNode | null,
): { warning: AmountWarning | undefined; unconfirmed: boolean } {
  const [confirmedFor, setConfirmedFor] = useState<bigint | null>(null);
  const warned = message !== null && mojos !== null;
  // Adjusting state during render: React re-renders before committing.
  if (confirmedFor !== null && (!warned || confirmedFor !== mojos)) setConfirmedFor(null);
  if (!warned) return { warning: undefined, unconfirmed: false };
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
function AmountWarningNotice({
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
          className="border-canvas-text"
          checked={warning.confirmed}
          disabled={disabled}
          onCheckedChange={(checked) => warning.onConfirmedChange(checked === true)}
        />
        Use this amount
      </label>
    </div>
  );
}

export interface AmountInputProps {
  label: string;
  /**
   * Decimal XCH text, owned by the caller, including incomplete and invalid
   * edits. Parse it with `parsePositiveXch`, or `parseXch` with `allowZero`,
   * so the caller validates exactly the text the field shows.
   */
  value: string;
  onChange: (value: string) => void;
  /** Accept 0 (and empty text) as a valid amount, e.g. a free transaction fee. */
  allowZero?: boolean;
  /** Network-specific ticker, e.g. TXCH. */
  ticker?: string;
  /** Above this the field flags the overage and offers "Use max". */
  maxMojos?: bigint | null;
  exceedsLabel?: string;
  description?: ReactNode;
  /** Caller-owned rule violation, e.g. a required multiple. */
  error?: ReactNode;
  /** Caller-owned soft limit; see `useAmountConfirmation`. */
  warning?: AmountWarning;
  disabled?: boolean;
  /** Enter and Escape are ignored while an IME composition is open. */
  onEnter?: () => void;
  onBlur?: () => void;
  onEscape?: () => void;
}

/** Decimal XCH entry for an exact mojo amount. */
export function AmountInput({
  label,
  value,
  onChange,
  allowZero = false,
  ticker = 'XCH',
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
  const parsed = allowZero ? parseXch(value) : parsePositiveXch(value);
  const valid = parsed !== null;
  const exceeds = valid && maxMojos != null && parsed > maxMojos;
  const invalid = !valid || exceeds || !!error;

  return (
    <Field data-invalid={invalid || undefined}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <InputGroup>
        <InputGroupInput
          id={id}
          inputMode="decimal"
          autoComplete="off"
          value={value}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          onChange={(event) => onChange(event.target.value)}
          onBlur={onBlur}
          onKeyDown={(event) => {
            // Safari can end composition just before the confirming keydown.
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === 'Enter') onEnter?.();
            if (event.key === 'Escape') onEscape?.();
          }}
        />
        <InputGroupAddon align="inline-end" className="text-canvas-text">
          {ticker}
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
              onClick={() => onChange(mojosToXch(maxMojos))}
            >
              {`Use max (${formatXch(maxMojos, ticker)})`}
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
