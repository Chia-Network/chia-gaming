import { HIGH_FEE_MOJOS, highFeeReason } from '../highFee';

const MOJOS_PER_XCH = 1_000_000_000_000n;

describe('high-fee thresholds', () => {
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
});
