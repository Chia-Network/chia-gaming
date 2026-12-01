import { createApplication } from '../application/Application';
import { releaseLeaseIfOwner } from '../session/saveCoordination';
import { storageRepository } from '../session/storageRepository';
import './save.harness';

// Only California Poker ships decks, so pretend Space Poker has one too to
// show that each game keeps its own choice.
jest.mock('../gameRegistry', () => {
  const actual = jest.requireActual('../gameRegistry');
  return {
    ...actual,
    offersCardDeck: (gameType: unknown, deck: unknown) =>
      (gameType === 'spacepoker' && deck === 'pips') || actual.offersCardDeck(gameType, deck),
  };
});

describe('card deck preference', () => {
  beforeEach(async () => {
    storageRepository._resetForTests();
    await storageRepository.claimApplicationState();
  });

  it('saves one deck per game with the other preferences, across a reload', async () => {
    expect(storageRepository.query('cardDecks')).toEqual({});
    await storageRepository.updatePreference({ key: 'cardDecks', value: { calpoker: 'pixel' } });
    releaseLeaseIfOwner();
    storageRepository._resetForTests();

    await storageRepository.claimApplicationState();
    expect(storageRepository.query('cardDecks')).toEqual({ calpoker: 'pixel' });
  });

  it("changes only the chosen game's deck", async () => {
    await storageRepository.updatePreference({
      key: 'cardDecks',
      value: { calpoker: 'pixel', spacepoker: 'pips' },
    });
    await createApplication().dispatch({ type: 'card-deck', gameType: 'calpoker', deck: 'icons' });
    expect(storageRepository.query('cardDecks')).toEqual({
      calpoker: 'icons',
      spacepoker: 'pips',
    });
  });

  it.each([
    ['a game without decks', 'spacepoker', 'pixel'],
    ['an unknown game', 'not-a-game', 'pixel'],
    ['a deck the game does not offer', 'calpoker', 'not-a-deck'],
  ])('throws on a choice for %s, and saves nothing', (_label, gameType, deck) => {
    expect(() => createApplication().dispatch({ type: 'card-deck', gameType, deck })).toThrow(
      `Card deck ${deck} is not offered by ${gameType}`,
    );
    expect(storageRepository.query('cardDecks')).toEqual({});
  });
});
