import { storageRepository } from '../lib/session/storageRepository';

function readNetworkIsTestnet(): boolean {
  return storageRepository.query('network') === 'testnet';
}

export function isTestnet(): boolean {
  return readNetworkIsTestnet();
}

export function getCurrencyLabels(): { xch: string } {
  return { xch: isTestnet() ? 'TXCH' : 'XCH' };
}
