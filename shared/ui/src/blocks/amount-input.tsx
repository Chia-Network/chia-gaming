import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

import { Field, FieldDescription, FieldError, FieldLabel } from 'chia-gaming-ui/components/field';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from 'chia-gaming-ui/components/input-group';

import { formatXch, mojosToXch, parseXch } from 'chia-gaming-ui/lib/currency';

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
  /** Network-specific ticker, e.g. TXCH. */
  ticker?: string;
  /** Above this the field flags the overage and offers "Use max". */
  maxMojos?: bigint | null;
  exceedsLabel?: string;
  description?: ReactNode;
  /** Caller-owned rule violation, e.g. a required multiple. */
  error?: ReactNode;
  disabled?: boolean;
  onEnter?: () => void;
  onBlur?: () => void;
  /** Escape restores the text to `valueMojos`, then calls this. */
  onEscape?: () => void;
}

/** Decimal XCH entry backed by an exact mojo amount. */
export function AmountInput({
  label,
  valueMojos,
  onChange,
  onDraftChange,
  allowZero = false,
  ticker = 'XCH',
  maxMojos,
  exceedsLabel = 'Exceeds available reserve.',
  description,
  error,
  disabled,
  onEnter,
  onBlur,
  onEscape,
}: AmountInputProps) {
  const id = useId();
  const [raw, setRaw] = useState(() => mojosToXch(valueMojos));
  const lastReported = useRef(valueMojos);

  // The caller changed the value (e.g. "Use max"): refresh the text.
  useEffect(() => {
    if (valueMojos === lastReported.current) return;
    lastReported.current = valueMojos;
    setRaw(mojosToXch(valueMojos));
  }, [valueMojos]);

  const parsed = parseXch(raw);
  const isValidAmount = (mojos: bigint | null): mojos is bigint =>
    mojos !== null && (allowZero ? mojos >= 0n : mojos > 0n);
  const valid = isValidAmount(parsed);
  const exceeds = valid && maxMojos != null && parsed > maxMojos;
  const invalid = !valid || exceeds || !!error;

  const showText = (nextRaw: string) => {
    setRaw(nextRaw);
    const mojos = parseXch(nextRaw);
    const nextValid = isValidAmount(mojos);
    onDraftChange?.(nextValid ? mojos : null);
    if (nextValid) {
      lastReported.current = mojos;
      onChange(mojos);
    }
  };

  return (
    <Field data-invalid={invalid || undefined}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <InputGroup>
        <InputGroupInput
          id={id}
          inputMode="decimal"
          autoComplete="off"
          value={raw}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          onChange={(event) => showText(event.target.value)}
          onBlur={onBlur}
          onKeyDown={(event) => {
            if (event.key === 'Enter') onEnter?.();
            if (event.key === 'Escape' && onEscape) {
              setRaw(mojosToXch(valueMojos));
              onDraftChange?.(valueMojos);
              onEscape();
            }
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
              onClick={() => showText(mojosToXch(maxMojos))}
            >
              {`Use max (${formatXch(maxMojos, ticker)})`}
            </button>
          )}
        </FieldError>
      ) : null}
      {error ? <FieldError>{error}</FieldError> : null}
    </Field>
  );
}
