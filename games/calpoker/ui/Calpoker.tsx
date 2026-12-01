import React from 'react';

import { CalpokerRules } from './CalpokerRules';
import { CaliforniaPoker } from './components';
import { CardDeckPicker } from './CardDeckPicker';
import { cardDeck as deckFor, CardDeckProvider } from './decks';
import { CalpokerDisplaySnapshotView, CalpokerOutcomeView } from './types/CaliforniapokerProps';
import type { CardDeckChoice, SettlementOutcome } from '../../host';
import type { CalpokerError } from './serialize';

export interface CalpokerProps {
  outcome: CalpokerOutcomeView | undefined;
  moveNumber: string;
  playerNumber: number;
  playerHand: string[];
  opponentHand: string[];
  cardSelections: string[];
  setCardSelections: (n: string[] | ((prev: string[]) => string[])) => void;
  setHandOrder: (playerHand: string[], opponentHand?: string[]) => void;
  handleMakeMove: () => void;
  onGameLog: (lines: string[]) => void;
  onSnapshotChange: (snapshot: CalpokerDisplaySnapshotView) => void;
  initialSnapshot?: CalpokerDisplaySnapshotView;
  myName?: string;
  opponentName?: string;
  terminalOutcome?: SettlementOutcome | null;
  frozen?: boolean;
  error: CalpokerError | null;
  cardDeck: CardDeckChoice;
}

const Calpoker: React.FC<CalpokerProps> = ({
  outcome,
  moveNumber,
  playerNumber,
  playerHand,
  opponentHand,
  cardSelections,
  setCardSelections,
  setHandOrder,
  handleMakeMove,
  onGameLog,
  onSnapshotChange,
  initialSnapshot,
  myName,
  opponentName,
  terminalOutcome,
  frozen = false,
  error,
  cardDeck,
}) => {
  const deck = deckFor(cardDeck.id);
  return (
    <CardDeckProvider value={deck}>
      <div className="relative flex h-full w-full min-h-0 flex-col">
        {/* Game controls, above the game area so their popovers cover the cards */}
        <div className="relative z-10 flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
          <CardDeckPicker deck={deck} choice={cardDeck} />
          <CalpokerRules />
        </div>
        {/* Game area — isolated so card z-indexes stay below the controls */}
        <div className="isolate flex-1 min-h-0 flex flex-col">
          <CaliforniaPoker
            playerNumber={playerNumber}
            moveNumber={moveNumber}
            playerHand={playerHand}
            opponentHand={opponentHand}
            cardSelections={cardSelections}
            setCardSelections={setCardSelections}
            setHandOrder={setHandOrder}
            handleMakeMove={handleMakeMove}
            outcome={outcome}
            onGameLog={onGameLog}
            onSnapshotChange={onSnapshotChange}
            initialSnapshot={initialSnapshot}
            myName={myName}
            opponentName={opponentName}
            terminalOutcome={terminalOutcome}
            frozen={frozen}
            error={error}
          />
        </div>
      </div>
    </CardDeckProvider>
  );
};

export default Calpoker;
