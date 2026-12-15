import { useRef } from 'react';
import { getCurrencyLabels } from '../constants/currency';
import type { RegisteredGameProposalFormHandle } from '../lib/gamePackage';
import type { UseGameSessionResult } from '../hooks/useGameSession';
import {
  describeReceivedProposal,
  gameDisplayName,
  hasValidProposalParameters,
  packageFor,
  REGISTERED_GAMES,
} from '../lib/gameRegistry';
import {
  isValidGameTimeoutBlocks,
  MAX_GAME_TIMEOUT_BLOCKS,
  MIN_GAME_TIMEOUT_BLOCKS,
} from '../lib/session/gameTimeout';
import { Button } from 'chia-gaming-ui/components/button';
import { Input } from 'chia-gaming-ui/components/input';

export function ComposeProposalDialog({
  session,
  maxPerHandMojos,
}: {
  session: UseGameSessionResult;
  maxPerHandMojos: bigint | null;
}) {
  const compose = session.composeDraftState;
  const pkg = packageFor(compose.selectedGame);
  const formRef = useRef<RegisteredGameProposalFormHandle>(null);
  const canSubmit = !session.composeProposalSent && isValidGameTimeoutBlocks(compose.gameTimeout);
  const initialProposal =
    session.lastHandProposal?.gameType === compose.selectedGame ? session.lastHandProposal : null;
  const initialParameters = initialProposal
    ? pkg.decodeProposalParameters(initialProposal.parameters)
    : null;
  const initialValues =
    initialProposal && initialParameters !== null
      ? {
          parameters: initialParameters,
        }
      : null;

  const submit = () => {
    if (!canSubmit) return;
    const result = formRef.current?.getProposal();
    if (!result?.ok) return;
    const senderIsPlayerA = !session.iStarted;
    const parameters = pkg.encodeProposalParameters(result.parameters);
    session.submitComposedProposal({
      gameType: compose.selectedGame,
      senderIsPlayerA,
      gameTimeout: compose.gameTimeout,
      parameters,
    });
  };

  return (
    <div className="mx-auto w-full max-w-xl rounded-md border border-canvas-line bg-canvas-bg p-4 text-center">
      <div className="flex flex-col items-center gap-3">
        <p className="text-sm text-canvas-text-contrast">Propose terms for the next hand.</p>
        <div className="flex flex-wrap justify-center gap-2">
          {REGISTERED_GAMES.map(({ gameType, displayName }) => (
            <Button
              key={gameType}
              variant={compose.selectedGame === gameType ? 'default' : 'outline'}
              size="sm"
              disabled={session.composeProposalSent}
              onClick={() => session.setComposeGameType(gameType)}
            >
              {displayName}
            </Button>
          ))}
        </div>
        {pkg.renderHandProposalForm({
          ref: formRef,
          disabled: session.composeProposalSent,
          maxPerHandMojos,
          currencyTicker: getCurrencyLabels().xch,
          defaultContribution: session.perGameAmount,
          initialValues,
          onSubmit: submit,
        })}
        <div className="flex w-full flex-col items-center gap-1">
          <label className="text-xs font-medium text-canvas-text">Timeout (blocks)</label>
          <Input
            type="number"
            min={MIN_GAME_TIMEOUT_BLOCKS.toString()}
            max={MAX_GAME_TIMEOUT_BLOCKS.toString()}
            className="h-8 text-center"
            value={compose.gameTimeout.toString()}
            disabled={session.composeProposalSent}
            onChange={(event) => {
              const next = event.target.value.replace(/[^0-9]/g, '');
              session.setComposeGameTimeout(BigInt(next || '0'));
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') submit();
            }}
          />
        </div>
        <Button size="sm" className="self-center" disabled={!canSubmit} onClick={submit}>
          {session.composeProposalSent ? 'Proposal Sent' : 'Send Proposal'}
        </Button>
      </div>
    </div>
  );
}

export function ReviewProposalDialog({ session }: { session: UseGameSessionResult }) {
  const review = session.incomingProposal;
  if (!review) return null;
  const accepting = review.lifecycle === 'peer-accept-queued';
  const valid = hasValidProposalParameters(review.handProposal);
  return (
    <div className="mx-auto w-full max-w-xl rounded-md border border-canvas-line bg-canvas-bg p-4">
      <div className="flex flex-col gap-3 text-center">
        <p className="text-sm text-canvas-text-contrast">
          {accepting
            ? 'Accepting this hand…'
            : valid
              ? 'Do you want to accept this hand?'
              : 'These terms are outside the limits for this game.'}
        </p>
        <p className="text-xs text-canvas-text">
          Game: {gameDisplayName(review.handProposal.gameType)}
        </p>
        {valid && (
          <p className="text-xs text-canvas-text">
            {describeReceivedProposal(review.handProposal)}
          </p>
        )}
        <p className="text-xs text-canvas-text">
          Timeout: {String(review.handProposal.gameTimeout)} blocks
        </p>
        <div className="flex flex-wrap items-center justify-center gap-3">
          <Button
            size="sm"
            disabled={accepting || !valid}
            onClick={() => session.acceptReviewedProposal(review.id)}
          >
            {accepting ? 'Accepting…' : 'Yes'}
          </Button>
          <Button size="sm" disabled={accepting} onClick={session.rejectReviewedProposal}>
            No
          </Button>
        </div>
      </div>
    </div>
  );
}
