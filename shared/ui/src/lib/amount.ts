/**
 * Mojo/XCH conversion, display and high-amount thresholds shared by the
 * player app, the hub and game packages. Amounts are always absolute mojo
 * `bigint`s; the unit only changes how they are typed and shown.
 */

export type AmountUnit = 'mojo' | 'xch';

export const AMOUNT_UNITS: readonly AmountUnit[] = ['mojo', 'xch'];

/** Default unit until the player chooses one. */
export const DEFAULT_AMOUNT_UNIT: AmountUnit = 'mojo';

export const MOJOS_PER_XCH = 1_000_000_000_000n;
const XCH_DECIMALS = 12;

/** Unit names as shown to the player, e.g. "TMojos" / "TXCH" on testnet. */
export interface AmountUnitLabels {
  /** Plural sub-unit name. */
  mojo: string;
  xch: string;
}

export const DEFAULT_AMOUNT_UNIT_LABELS: AmountUnitLabels = { mojo: 'mojos', xch: 'XCH' };

export function isAmountUnit(value: unknown): value is AmountUnit {
  return value === 'mojo' || value === 'xch';
}

/** Exact XCH text for a nonnegative amount, without trailing zeros. */
export function mojosToXch(mojos: bigint): string {
  const value = mojos.toString().padStart(XCH_DECIMALS + 1, '0');
  const whole = value.slice(0, -XCH_DECIMALS).replace(/^0+/, '') || '0';
  const frac = value.slice(-XCH_DECIMALS).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

/** Editable text for an amount: digits only, so it parses back unchanged. */
export function amountText(mojos: bigint, unit: AmountUnit): string {
  return unit === 'xch' ? mojosToXch(mojos) : mojos.toString();
}

/**
 * Parses typed text in `unit`. Blank text is zero. Returns null for anything
 * that is not a nonnegative whole number of mojos, including XCH with more
 * than 12 decimals. A comma is accepted as the decimal point.
 */
export function parseAmount(raw: string, unit: AmountUnit): bigint | null {
  const value = raw.trim().replace(',', '.');
  if (value === '') return 0n;
  if (unit === 'mojo') return /^\d+$/.test(value) ? BigInt(value) : null;
  if (!/^\d*(\.\d*)?$/.test(value) || value === '.') return null;
  const [whole, frac = ''] = value.split('.');
  if (frac.length > XCH_DECIMALS) return null;
  return BigInt((whole || '0') + frac.padEnd(XCH_DECIMALS, '0'));
}

/** Exact read-only display, e.g. "1,000 mojos" or "0.0005 XCH". */
export function formatAmount(
  mojos: bigint,
  unit: AmountUnit,
  labels: AmountUnitLabels = DEFAULT_AMOUNT_UNIT_LABELS,
): string {
  const sign = mojos < 0n ? '-' : '';
  const magnitude = mojos < 0n ? -mojos : mojos;
  if (unit === 'mojo') return `${sign}${magnitude.toLocaleString('en-US')} ${labels.mojo}`;
  const [whole, frac] = mojosToXch(magnitude).split('.');
  const grouped = BigInt(whole).toLocaleString('en-US');
  return `${sign}${frac ? `${grouped}.${frac}` : grouped} ${labels.xch}`;
}

// ── High-fee warning ─────────────────────────────────────────────────
// A soft limit: a fee above it still works, but the player has to confirm it
// first, because a fee is paid on every transaction whether or not the game is
// played. Buy-ins have no soft limit; high-stakes play is fine. Hard limits
// such as an available reserve stay with the caller (`AmountInput`'s
// `maxMojos`).

/** A transaction fee above this asks for confirmation: 0.01 XCH. */
export const HIGH_FEE_MOJOS = 10_000_000_000n;
/** A fee above this percentage of the wallet balance asks for confirmation. */
export const HIGH_FEE_BALANCE_PERCENT = 10n;

/** Why a fee needs confirmation, or null if it does not. */
export type HighFeeReason = 'above-limit' | 'share-of-balance' | null;

/** `balance` is the wallet balance in mojos, when known. */
export function highFeeReason(fee: bigint, balance?: bigint): HighFeeReason {
  if (fee > HIGH_FEE_MOJOS) return 'above-limit';
  if (balance !== undefined && fee > 0n && fee * 100n > balance * HIGH_FEE_BALANCE_PERCENT) {
    return 'share-of-balance';
  }
  return null;
}
