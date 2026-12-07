import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

import { Field, FieldDescription, FieldError, FieldLabel } from 'chia-gaming-ui/components/field';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from 'chia-gaming-ui/components/input-group';

export type AmountUnit = 'mojo' | 'xch';

const DEFAULT_UNIT_LABELS: Record<AmountUnit, string> = { mojo: 'mojos', xch: 'XCH' };

function mojosToXch(mojos: bigint): string {
  const value = mojos.toString().padStart(13, '0');
  const whole = value.slice(0, -12).replace(/^0+/, '') || '0';
  const frac = value.slice(-12).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

function parseAmount(raw: string, unit: AmountUnit): bigint | null {
  const value = raw.trim().replace(',', '.');
  if (value === '') return 0n;
  if (unit === 'mojo') return /^\d+$/.test(value) ? BigInt(value) : null;
  if (!/^\d*(\.\d*)?$/.test(value) || value === '.') return null;
  const [whole, frac = ''] = value.split('.');
  if (frac.length > 12) return null;
  return BigInt((whole || '0') + frac.padEnd(12, '0'));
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
  /** Unit the field starts in. Defaults to mojos. */
  defaultUnit?: AmountUnit;
  /** Unit names, e.g. network-specific "TXCH" / "TMojos". */
  unitLabels?: Record<AmountUnit, string>;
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

/** Mojo amount entry with an inline mojo/XCH switch. */
export function AmountInput({
  label,
  valueMojos,
  onChange,
  onDraftChange,
  allowZero = false,
  defaultUnit = 'mojo',
  unitLabels = DEFAULT_UNIT_LABELS,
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
  const [unit, setUnit] = useState<AmountUnit>(defaultUnit);
  const [raw, setRaw] = useState(() =>
    defaultUnit === 'xch' ? mojosToXch(valueMojos) : valueMojos.toString(),
  );
  const lastReported = useRef(valueMojos);

  // The caller changed the value (e.g. "Use max"): show it in the current unit.
  useEffect(() => {
    if (valueMojos === lastReported.current) return;
    lastReported.current = valueMojos;
    setRaw(unit === 'xch' ? mojosToXch(valueMojos) : valueMojos.toString());
  }, [unit, valueMojos]);

  const parsed = parseAmount(raw, unit);
  const isValidAmount = (mojos: bigint | null): mojos is bigint =>
    mojos !== null && (allowZero ? mojos >= 0n : mojos > 0n);
  const valid = isValidAmount(parsed);
  const exceeds = valid && maxMojos != null && parsed > maxMojos;
  const otherUnit: AmountUnit = unit === 'mojo' ? 'xch' : 'mojo';
  const invalid = !valid || exceeds || !!error;

  // Show the text and report what it means in `nextUnit`, so the caller's
  // amount always matches what the field displays as valid.
  const showText = (nextRaw: string, nextUnit: AmountUnit) => {
    setRaw(nextRaw);
    const mojos = parseAmount(nextRaw, nextUnit);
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
              setRaw(unit === 'xch' ? mojosToXch(valueMojos) : valueMojos.toString());
              onDraftChange?.(valueMojos);
              onEscape();
            }
          }}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            disabled={disabled}
            aria-label={`Enter in ${unitLabels[otherUnit]}`}
            title={`Enter in ${unitLabels[otherUnit]}`}
            onClick={() => {
              // Text that was invalid in the old unit may be valid in the new one.
              const nextRaw =
                parsed === null
                  ? raw
                  : otherUnit === 'xch'
                    ? mojosToXch(parsed)
                    : parsed.toString();
              setUnit(otherUnit);
              showText(nextRaw, otherUnit);
            }}
          >
            {unitLabels[unit]}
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
              {`Use max (${unit === 'xch' ? `${mojosToXch(maxMojos)} ${unitLabels.xch}` : `${maxMojos} ${unitLabels.mojo}`})`}
            </button>
          )}
        </FieldError>
      ) : null}
      {error ? <FieldError>{error}</FieldError> : null}
    </Field>
  );
}
