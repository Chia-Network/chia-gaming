import { useCallback, useState } from 'react';
import { DEFAULT_AMOUNT_UNIT, isAmountUnit, type AmountUnit } from 'chia-gaming-ui/lib/amount';

/**
 * The hub is a separate app on its own origin, so it cannot read the player
 * app's saved unit. It keeps its own, with the same default.
 */
export const AMOUNT_UNIT_STORAGE_KEY = 'chia-gaming-hub.amountUnit';

// Storage can be unavailable in a third-party iframe (for example when the
// browser blocks third-party storage). The preference then lasts for this page.
function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadAmountUnit(): AmountUnit {
  const saved = storage()?.getItem(AMOUNT_UNIT_STORAGE_KEY) ?? null;
  if (saved === null) return DEFAULT_AMOUNT_UNIT;
  if (!isAmountUnit(saved)) {
    throw new Error(`Saved amount unit is not "mojo" or "xch": ${JSON.stringify(saved)}`);
  }
  return saved;
}

export function useSavedAmountUnit(): [AmountUnit, (unit: AmountUnit) => void] {
  const [unit, setUnitState] = useState(loadAmountUnit);
  const setUnit = useCallback((next: AmountUnit) => {
    try {
      storage()?.setItem(AMOUNT_UNIT_STORAGE_KEY, next);
    } catch {
      // Quota or access errors: keep the choice for this page only.
    }
    setUnitState(next);
  }, []);
  return [unit, setUnit];
}
