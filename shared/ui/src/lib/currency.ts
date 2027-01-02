/** Format a mojo amount as an exact decimal XCH value. */
export function mojosToXch(mojos: bigint): string {
  const sign = mojos < 0n ? '-' : '';
  const digits = (mojos < 0n ? -mojos : mojos).toString().padStart(13, '0');
  const whole = digits.slice(0, -12);
  const fraction = digits.slice(-12).replace(/0+$/, '');
  return sign + (fraction ? `${whole}.${fraction}` : whole);
}

export function formatXch(mojos: bigint, ticker = 'XCH'): string {
  return `${mojosToXch(mojos)} ${ticker}`;
}

/** Parse decimal XCH without rounding or floating-point conversion. */
export function parseXch(raw: string): bigint | null {
  const value = raw.trim().replace(',', '.');
  if (value === '') return 0n;
  if (!/^\d*(\.\d*)?$/.test(value) || value === '.') return null;
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > 12) return null;
  return BigInt((whole || '0') + fraction.padEnd(12, '0'));
}

/** Like `parseXch`, but zero and empty text, which parse as zero, are null. */
export function parsePositiveXch(raw: string): bigint | null {
  const mojos = parseXch(raw);
  return mojos !== null && mojos > 0n ? mojos : null;
}
