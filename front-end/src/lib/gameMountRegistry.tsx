import { cloneElement, type ReactElement } from 'react';
import {
  type CardDeckChoice,
  type GameHandState,
  type GameMountNames,
  type GameMountView,
} from '@games/host';
import {
  isCatalogGameType,
  packageFor,
  restoreRegisteredGameHand,
  type CatalogGameType,
} from './gameRegistry';
import type { UseGameSessionResult } from '../hooks/useGameSession';
import type { SessionModel } from './session/model';

/** The saved card deck preference: one deck id per game, and how to change one. */
export interface CardDeckPreferences {
  readonly cardDecks: Readonly<Record<string, string>>;
  chooseCardDeck(gameType: string, deck: string): void;
}

export type FrozenGameMountOptions = GameMountNames & CardDeckPreferences;

/** Only games that declare decks get one, so other games keep their own cards. */
function cardDeckFor(
  gameType: CatalogGameType,
  decks: CardDeckPreferences,
): { cardDeck?: CardDeckChoice } {
  if (!packageFor(gameType).cardDeckIds) return {};
  return {
    cardDeck: {
      id: decks.cardDecks[gameType],
      choose: (id) => decks.chooseCardDeck(gameType, id),
    },
  };
}

export function renderLiveGameMount(
  session: UseGameSessionResult,
  names: GameMountNames,
  decks: CardDeckPreferences,
): ReactElement {
  const gameType = session.gameSpecificView.gameType;
  if (!isCatalogGameType(gameType)) throw new Error(`Unsupported game mount: ${gameType}`);
  if (session.handSource.hand === null) {
    throw new Error('Cannot mount a game before its hand instance exists');
  }
  const common = {
    hand: session.handSource.hand,
    ...names,
    ...cardDeckFor(gameType, decks),
  };
  const view: GameMountView<GameHandState<unknown>> = session.handSource.frozen
    ? { ...common, frozen: true }
    : {
        ...common,
        frozen: false,
        port: session.handSource.port,
        appendGameLog: session.appendGameLog,
      };
  return cloneElement(packageFor(gameType).render(view), {
    key: session.handKey,
  });
}

export function renderFrozenGameMount(
  model: SessionModel,
  options: FrozenGameMountOptions,
): ReactElement {
  const gameType = model.game.handState?.gameType ?? model.game.activeGameType;
  if (!isCatalogGameType(gameType)) throw new Error(`Unsupported game mount: ${gameType}`);
  const hand = restoreRegisteredGameHand(model);
  if (hand === null) throw new Error('Cannot mount a frozen game without saved hand state');
  const view: GameMountView<GameHandState<unknown>> = {
    frozen: true,
    hand,
    myName: options.myName,
    opponentName: options.opponentName,
    ...cardDeckFor(gameType, options),
  };
  return cloneElement(packageFor(gameType).render(view), {
    key: model.game.handKey,
  });
}
