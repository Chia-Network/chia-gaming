import { getCurrencyLabels, isTestnet } from '../../constants/currency';
import { formatAmount } from '../../util';
import { storageRepository } from '../session/storageRepository';

function selectNetwork(network: 'mainnet' | 'testnet' | undefined) {
  if (network !== undefined)
    void storageRepository.updatePreference({ key: 'network', value: network });
}

describe('currency labels follow the network preference', () => {
  afterEach(() => {
    storageRepository._resetForTests();
  });

  it('defaults to mainnet nomenclature when no preference is stored', () => {
    selectNetwork(undefined);
    expect(isTestnet()).toBe(false);
    expect(getCurrencyLabels()).toEqual({
      xch: 'XCH',
    });
  });

  it('uses T-prefixed nomenclature on testnet', () => {
    selectNetwork('testnet');
    expect(isTestnet()).toBe(true);
    expect(getCurrencyLabels()).toEqual({
      xch: 'TXCH',
    });
  });
});

describe('formatAmount follows the network labels', () => {
  afterEach(() => {
    storageRepository._resetForTests();
  });

  it('formats exact XCH amounts down to one mojo', () => {
    expect(formatAmount(1n)).toBe('0.000000000001 XCH');
    expect(formatAmount(-999n)).toBe('-0.000000000999 XCH');
    expect(formatAmount(1_000_000_000_000n)).toBe('1 XCH');
  });

  it('uses the testnet ticker for TXCH', () => {
    selectNetwork('testnet');
    expect(formatAmount(999_999n)).toBe('0.000000999999 TXCH');
    expect(formatAmount(1_000_000_000_000n)).toBe('1 TXCH');
  });
});
