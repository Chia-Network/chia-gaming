import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { cn } from 'cn';

import { Button } from 'chia-gaming-ui/components/button';
import {
  DEFAULT_AMOUNT_UNIT_LABELS,
  formatAmountNumber,
  type AmountUnit,
  type AmountUnitLabels,
} from 'chia-gaming-ui/lib/amount';

export interface AmountUnitPreference {
  /** The unit every amount field and display uses. */
  unit: AmountUnit;
  /** Saves a new unit; every field and display follows it. */
  setUnit: (unit: AmountUnit) => void;
  labels: AmountUnitLabels;
}

const AmountUnitContext = createContext<AmountUnitPreference | null>(null);

/**
 * Supplies the app's saved mojo/XCH preference to every `AmountInput`,
 * `Amount` and `UnitToggle` below it. The app owns where it is saved.
 */
export function AmountUnitProvider({
  unit,
  onUnitChange,
  labels = DEFAULT_AMOUNT_UNIT_LABELS,
  children,
}: {
  unit: AmountUnit;
  onUnitChange: (unit: AmountUnit) => void;
  labels?: AmountUnitLabels;
  children: ReactNode;
}) {
  const value = useMemo<AmountUnitPreference>(
    () => ({ unit, setUnit: onUnitChange, labels }),
    [unit, onUnitChange, labels],
  );
  return <AmountUnitContext.Provider value={value}>{children}</AmountUnitContext.Provider>;
}

/** The enclosing app's unit preference. Throws outside an `AmountUnitProvider`. */
export function useAmountUnit(): AmountUnitPreference {
  const preference = useContext(AmountUnitContext);
  if (preference === null) {
    throw new Error('Amount fields and displays must be inside an AmountUnitProvider');
  }
  return preference;
}

/**
 * The current unit's name as a toggle: clicking it switches the saved
 * preference between mojos and XCH, so every amount and field follows.
 * It looks the same in fields and beside read-only amounts.
 */
export function UnitToggle({ disabled, className }: { disabled?: boolean; className?: string }) {
  const { unit, setUnit, labels } = useAmountUnit();
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      data-slot="unit-toggle"
      aria-label={`Show amounts in ${labels.xch}`}
      aria-pressed={unit === 'xch'}
      title={`Switch to ${unit === 'xch' ? labels.mojo : labels.xch}`}
      disabled={disabled}
      onClick={() => setUnit(unit === 'xch' ? 'mojo' : 'xch')}
      className={cn('h-6 px-1.5 font-normal text-foreground', className)}
    >
      {unit === 'xch' ? labels.xch : labels.mojo}
    </Button>
  );
}

/** A read-only amount in the saved unit, followed by its `UnitToggle`. */
export function Amount({ mojos, className }: { mojos: bigint; className?: string }) {
  const { unit } = useAmountUnit();
  return (
    <span data-slot="amount" className={cn('inline-flex items-baseline gap-1', className)}>
      <span>{formatAmountNumber(mojos, unit)}</span>
      <UnitToggle className="self-center" />
    </span>
  );
}
