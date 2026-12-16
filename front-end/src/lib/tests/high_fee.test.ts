import { DEFAULT_TRANSACTION_FEE_MOJOS } from '../../constants/fees';
import { HIGH_FEE_MOJOS, highFeeReason } from '../highFee';

const MOJOS_PER_XCH = 1_000_000_000_000n;

describe('high-fee thresholds', () => {
  it('flags fees above 0.01 XCH', () => {
    expect(HIGH_FEE_MOJOS).toBe(MOJOS_PER_XCH / 100n);
    const rich = 1_000n * MOJOS_PER_XCH;
    expect(highFeeReason(HIGH_FEE_MOJOS, rich)).toBeNull();
    expect(highFeeReason(HIGH_FEE_MOJOS + 1n, rich)).toBe('above-limit');
    // The default fee is well inside the limit.
    expect(highFeeReason(500_000_000n)).toBeNull();
  });

  it('requires a positive balance and a fee above the default for the share check', () => {
    const fee = DEFAULT_TRANSACTION_FEE_MOJOS;
    expect(highFeeReason(0n, 0n)).toBeNull();
    expect(highFeeReason(fee, 1n)).toBeNull();
    expect(highFeeReason(fee - 1n, 1n)).toBeNull();
    expect(highFeeReason(fee + 1n, 1n)).toBe('share-of-balance');
    expect(highFeeReason(fee + 1n, 0n)).toBeNull();
    expect(highFeeReason(HIGH_FEE_MOJOS + 1n, 0n)).toBe('above-limit');
  });

  it('flags fees strictly above 10% of a known balance', () => {
    const fee = 1_000_000_000n;
    expect(highFeeReason(fee, 10n * fee)).toBeNull();
    expect(highFeeReason(fee, 10n * fee - 1n)).toBe('share-of-balance');
  });

  it('asks about any fee above the default while the balance is unknown', () => {
    const fee = DEFAULT_TRANSACTION_FEE_MOJOS;
    expect(highFeeReason(fee)).toBeNull();
    expect(highFeeReason(fee + 1n)).toBe('balance-unknown');
    expect(highFeeReason(HIGH_FEE_MOJOS + 1n)).toBe('above-limit');
  });
});
