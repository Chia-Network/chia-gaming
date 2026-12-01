/**
 * Initial user preference, not a network minimum. Mempool admission depends on
 * the fee divided by the complete transaction cost and on current congestion.
 *
 * Since chia-blockchain 2.7.6, farmers leave transactions below 4 mojos per
 * cost out of blocks by default, and a full mempool rejects anything below 5.
 * The largest transaction measured in the simulator suite costs about 92M with
 * the wallet's fee spend, which needs about 460M mojos at 5 mojos per cost, so
 * this default clears every measured transaction. Each player pays it once
 * when opening a channel; the opening transaction costs about 44.5M in total.
 */
export const DEFAULT_TRANSACTION_FEE_MOJOS = 500_000_000n;
