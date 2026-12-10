import type { GamePackageRegistration } from '../../host';
import {
  createSpacepokerHand,
  restoreSpacepokerHand,
  type SpacepokerHand,
  type SpacepokerHandState,
} from './serialize';
import { formatXch } from 'chia-gaming-ui/lib/currency';
import {
  MAX_STACK_SIZE,
  spacepokerProposalParameters,
  type SpacepokerFactoryParameters,
} from './unitSize';

export { reduceSpacepokerFeatureState, reduceSpacepokerSettlementState } from './serialize';

const registration: GamePackageRegistration<
  SpacepokerHandState,
  SpacepokerHand,
  SpacepokerFactoryParameters
> = {
  displayName: 'Space Poker',
  createHand: createSpacepokerHand,
  restoreHand: restoreSpacepokerHand,
  proposalParameters: spacepokerProposalParameters,
  describeHandProposal(handProposal) {
    const params = spacepokerProposalParameters.decode(handProposal.parameters);
    if (!params) {
      throw new Error('Space Poker proposal parameters are invalid');
    }
    const stack = params.stackSize || MAX_STACK_SIZE;
    const stake = stack * params.betUnitMojos;
    return `Up to ${stack.toLocaleString()} units per player (${formatXch(stake)} each) · minimum raise ${formatXch(params.betUnitMojos)} · limited by both reserves`;
  },
};

export default registration;
