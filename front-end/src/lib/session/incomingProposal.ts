import type { ProposalMadePayload } from '../../types/ChiaGaming';
import { catalogGameTypeFromWire } from '../gameIdentities';
import { hasValidProposalParameters, isProposalParameterValue } from '../gameRegistry';
import { isValidGameTimeoutBlocks } from './gameTimeout';
import type { PendingProposalModel } from './types';

export function pendingProposalFromProposalMade(
  payload: ProposalMadePayload | undefined,
): PendingProposalModel | null {
  if (!payload) return null;
  const gameType =
    typeof payload.game_type === 'string' ? catalogGameTypeFromWire(payload.game_type) : null;
  let timeout: bigint;
  try {
    timeout = BigInt(String(payload.timeout));
  } catch {
    return null;
  }
  if (
    !gameType ||
    !isValidGameTimeoutBlocks(timeout) ||
    typeof payload.sender_is_player_a !== 'boolean' ||
    !isProposalParameterValue(payload.parameters) ||
    payload.id == null
  ) {
    return null;
  }
  const handProposal = {
    gameType,
    senderIsPlayerA: payload.sender_is_player_a,
    gameTimeout: timeout,
    parameters: payload.parameters,
  };
  return {
    id: String(payload.id),
    handProposal,
    lifecycle: hasValidProposalParameters(handProposal) ? 'peer-cached' : 'peer-cancel-queued',
  };
}
