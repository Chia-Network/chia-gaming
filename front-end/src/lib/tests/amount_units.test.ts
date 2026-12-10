import {
  amountText,
  formatAmount,
  HIGH_BUY_IN_MOJOS,
  HIGH_FEE_MOJOS,
  highBuyInReason,
  highFeeReason,
  MOJOS_PER_XCH,
  mojosToXch,
  parseAmount,
} from 'chia-gaming-ui/lib/amount';

describe('amount units', () => {
  const samples = [
    0n,
    1n,
    999n,
    1_000_000n,
    500_000_000n,
    MOJOS_PER_XCH - 1n,
    MOJOS_PER_XCH,
    MOJOS_PER_XCH + 1n,
    123n * MOJOS_PER_XCH + 456_000_000n,
    2n ** 64n - 1n,
  ];

  it.each(samples)('round-trips %p mojos through both units', (mojos) => {
    expect(parseAmount(amountText(mojos, 'mojo'), 'mojo')).toBe(mojos);
    expect(parseAmount(amountText(mojos, 'xch'), 'xch')).toBe(mojos);
  });

  it('writes XCH exactly, without trailing zeros', () => {
    expect(mojosToXch(0n)).toBe('0');
    expect(mojosToXch(1n)).toBe('0.000000000001');
    expect(mojosToXch(500_000_000n)).toBe('0.0005');
    expect(mojosToXch(MOJOS_PER_XCH)).toBe('1');
    expect(mojosToXch(15n * MOJOS_PER_XCH + 5n * 10n ** 11n)).toBe('15.5');
  });

  it('parses typed text, rejecting what is not a whole number of mojos', () => {
    expect(parseAmount('', 'mojo')).toBe(0n);
    expect(parseAmount('  42 ', 'mojo')).toBe(42n);
    expect(parseAmount('1.5', 'mojo')).toBeNull();
    expect(parseAmount('-1', 'mojo')).toBeNull();
    expect(parseAmount('1e3', 'mojo')).toBeNull();

    expect(parseAmount('.5', 'xch')).toBe(MOJOS_PER_XCH / 2n);
    expect(parseAmount('2.', 'xch')).toBe(2n * MOJOS_PER_XCH);
    expect(parseAmount('0,25', 'xch')).toBe(MOJOS_PER_XCH / 4n);
    expect(parseAmount('0.000000000001', 'xch')).toBe(1n);
    expect(parseAmount('0.0000000000001', 'xch')).toBeNull();
    expect(parseAmount('.', 'xch')).toBeNull();
    expect(parseAmount('1.2.3', 'xch')).toBeNull();
  });

  it('formats read-only amounts in the chosen unit with network labels', () => {
    expect(formatAmount(1_234_567n, 'mojo')).toBe('1,234,567 mojos');
    expect(formatAmount(1_234_567n, 'xch')).toBe('0.000001234567 XCH');
    expect(formatAmount(1_500n * MOJOS_PER_XCH, 'xch')).toBe('1,500 XCH');
    expect(formatAmount(-500_000_000n, 'xch')).toBe('-0.0005 XCH');
    expect(formatAmount(1_000n, 'mojo', { mojo: 'TMojos', xch: 'TXCH' })).toBe('1,000 TMojos');
    expect(formatAmount(MOJOS_PER_XCH, 'xch', { mojo: 'TMojos', xch: 'TXCH' })).toBe('1 TXCH');
  });
});

describe('high-amount thresholds', () => {
  it('flags fees above 0.01 XCH', () => {
    expect(HIGH_FEE_MOJOS).toBe(MOJOS_PER_XCH / 100n);
    expect(highFeeReason(HIGH_FEE_MOJOS)).toBeNull();
    expect(highFeeReason(HIGH_FEE_MOJOS + 1n)).toBe('above-limit');
    // The default fee is well inside the limit.
    expect(highFeeReason(500_000_000n)).toBeNull();
  });

  it('flags fees above 10% of a known balance', () => {
    expect(highFeeReason(100n, 1_000n)).toBeNull();
    expect(highFeeReason(101n, 1_000n)).toBe('share-of-balance');
    expect(highFeeReason(101n)).toBeNull();
    // A zero fee is never high, even with an empty wallet.
    expect(highFeeReason(0n, 0n)).toBeNull();
  });

  it('flags buy-ins above 1 XCH or half of a known balance', () => {
    expect(HIGH_BUY_IN_MOJOS).toBe(MOJOS_PER_XCH);
    expect(highBuyInReason(MOJOS_PER_XCH)).toBeNull();
    expect(highBuyInReason(MOJOS_PER_XCH + 1n)).toBe('above-limit');
    expect(highBuyInReason(500n, 1_000n)).toBeNull();
    expect(highBuyInReason(501n, 1_000n)).toBe('share-of-balance');
    // The absolute limit is reported first.
    expect(highBuyInReason(2n * MOJOS_PER_XCH, MOJOS_PER_XCH)).toBe('above-limit');
  });
});
