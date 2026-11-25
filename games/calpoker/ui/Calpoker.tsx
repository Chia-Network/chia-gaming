import React from 'react';

import { CalpokerRules } from './CalpokerRules';
import { CaliforniaPoker } from './components';
import { DeckPicker } from './components/DeckPicker';
import { cardDeck, CardDeckProvider } from './components/decks';
import { CalpokerDisplaySnapshotView, CalpokerOutcomeView } from './types/CaliforniapokerProps';
import type { GamePreference, SettlementOutcome } from '../../host';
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
  deckPreference?: GamePreference;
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
  deckPreference,
}) => {
  const deck = cardDeck(deckPreference?.value);
  return (
    <CardDeckProvider value={deck}>
      <div className="relative flex h-full w-full min-h-0 flex-col">
        {/* Game area — isolated so card z-indexes stay below the rules */}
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
        <div className="absolute right-0 top-0 z-10">
          <CalpokerRules />
        </div>
        {deckPreference && <DeckPicker deck={deck} onChoose={deckPreference.set} />}
      </div>
    </CardDeckProvider>
  );
};

export default Calpoker;
