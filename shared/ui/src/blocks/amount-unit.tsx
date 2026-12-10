import { createContext, useContext, useMemo, type ReactNode } from 'react';

import {
  DEFAULT_AMOUNT_UNIT_LABELS,
  formatAmount,
  type AmountUnit,
  type AmountUnitLabels,
} from 'chia-gaming-ui/lib/amount';

export interface AmountUnitPreference {
  /** The unit every amount field and display uses. */
  unit: AmountUnit;
  /** Saves a new unit; every field and display follows it. */
  setUnit: (unit: AmountUnit) => void;
  labels: AmountUnitLabels;
  /** Read-only display of an amount in the current unit. */
  format: (mojos: bigint) => string;
}

const AmountUnitContext = createContext<AmountUnitPreference | null>(null);

/**
 * Supplies the app's saved mojo/XCH preference to every `AmountInput` and
 * amount display below it. The app owns where the preference is saved.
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
    () => ({
      unit,
      setUnit: onUnitChange,
      labels,
      format: (mojos) => formatAmount(mojos, unit, labels),
    }),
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
