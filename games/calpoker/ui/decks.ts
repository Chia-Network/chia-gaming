import { createContext, useContext } from 'react';

export interface CardDeckCredit {
  readonly artist: string;
  readonly url: string;
  readonly license: string;
  readonly licenseUrl: string;
  readonly changes?: string;
}

export interface CardDeck {
  readonly id: string;
  readonly name: string;
  /** Absent for the built-in deck, which is drawn with text. */
  readonly art?: { extension: 'svg' | 'png'; pixelated?: boolean };
  /** Absent for the built-in deck. Shown behind the picker's info button. */
  readonly credit?: CardDeckCredit;
}

const CC0: Pick<CardDeckCredit, 'license' | 'licenseUrl'> = {
  license: 'CC0 1.0',
  licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
};
const KENNARD: CardDeckCredit = {
  artist: 'Adrian Kennard',
  url: 'https://www.me.uk/cards/',
  ...CC0,
};

/** Art lives in `front-end/public/images/cards/<id>`; see CREDITS.md there. */
export const CARD_DECKS: readonly [CardDeck, ...CardDeck[]] = [
  { id: 'default', name: 'Default' },
  { id: 'traditional', name: 'Traditional', art: { extension: 'svg' }, credit: KENNARD },
  { id: 'large-index', name: 'Large index', art: { extension: 'svg' }, credit: KENNARD },
  {
    id: 'icons',
    name: 'Bold',
    art: { extension: 'svg' },
    credit: {
      artist: 'Aussiesim',
      // game-icons.net's source keeps each artist's icons in a folder of their own.
      url: 'https://github.com/game-icons/icons/tree/master/aussiesim',
      license: 'CC BY 3.0',
      licenseUrl: 'https://creativecommons.org/licenses/by/3.0/',
      changes: 'cropped, stretched and recoloured, with the card outline and background removed',
    },
  },
  {
    id: 'pixel',
    name: 'Pixel',
    art: { extension: 'png', pixelated: true },
    credit: {
      artist: 'Kenney',
      url: 'https://kenney.nl/assets/playing-cards-pack',
      ...CC0,
      changes: 'cropped',
    },
  },
];

export const CARD_DECK_IDS = CARD_DECKS.map(({ id }) => id) as [string, ...string[]];

/**
 * The built-in deck until the player picks one. The host only saves ids from
 * `CARD_DECK_IDS`, so any other id is a bug.
 */
export function cardDeck(id: string | undefined): CardDeck {
  if (id === undefined) return CARD_DECKS[0];
  const deck = CARD_DECKS.find((candidate) => candidate.id === id);
  if (!deck) throw new Error(`Unknown California Poker card deck: ${id}`);
  return deck;
}

const RANKS: Record<number, string> = { 10: 'T', 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
const SUITS: Record<string, string> = {
  '\u2660': 'S',
  '\u2665': 'H',
  '\u2666': 'D',
  '\u2663': 'C',
};

function artUrl(deck: CardDeck, file: string): string | null {
  return deck.art ? `images/cards/${deck.id}/${file}.${deck.art.extension}` : null;
}

/** Null when the card is drawn with text. */
export function cardArtUrl(deck: CardDeck, card: { rank: number; suit: string }): string | null {
  const suit = SUITS[card.suit];
  return suit ? artUrl(deck, `${RANKS[card.rank] ?? card.rank}${suit}`) : null;
}

const CardDeckContext = createContext<CardDeck>(CARD_DECKS[0]);
export const CardDeckProvider = CardDeckContext.Provider;
export const useCardDeck = (): CardDeck => useContext(CardDeckContext);
