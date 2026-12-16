import { DEFAULT_TRANSACTION_FEE_MOJOS } from '../constants/fees';

// A soft limit on the transaction fee: a fee above it still works, but the
// player has to confirm it first, because a fee is paid on every transaction
// whether or not the game is played. Buy-ins have no soft limit; high-stakes
// play is fine. Hard limits such as an available reserve stay with the caller
// (`AmountInput`'s `maxMojos`).

/** A transaction fee above this asks for confirmation: 0.01 XCH. */
export const HIGH_FEE_MOJOS = 10_000_000_000n;
/**
 * A fee above this percentage of a known wallet balance also asks for
 * confirmation. This check skips fees up to the app's default, which is a
 * recommendation rather than a choice to question, and empty wallets, where
 * every fee would count as high before the player has funded the wallet.
 * While the balance is unknown (before the first poll, or after switching
 * wallets or vaults), any fee above the default asks instead, since it might
 * be a large share of a balance we have not seen.
 */
export const HIGH_FEE_BALANCE_PERCENT = 10n;

/** Why a fee needs confirmation, or null if it does not. */
export type HighFeeReason = 'above-limit' | 'share-of-balance' | 'balance-unknown' | null;

/** `balance` is the wallet balance in mojos, when known. */
export function highFeeReason(fee: bigint, balance?: bigint): HighFeeReason {
  if (fee > HIGH_FEE_MOJOS) return 'above-limit';
  if (fee > DEFAULT_TRANSACTION_FEE_MOJOS && balance === undefined) return 'balance-unknown';
  if (
    fee > DEFAULT_TRANSACTION_FEE_MOJOS &&
    balance !== undefined &&
    balance > 0n &&
    fee * 100n > balance * HIGH_FEE_BALANCE_PERCENT
  ) {
    return 'share-of-balance';
  }
  return null;
}
