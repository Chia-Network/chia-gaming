import { createApplication } from '../application/Application';
import { releaseLeaseIfOwner } from '../session/saveCoordination';
import { storageRepository } from '../session/storageRepository';
import './save.harness';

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
      value: { calpoker: 'pixel', 'future-game': 'kept' },
    });
    await createApplication().dispatch({ type: 'card-deck', gameType: 'calpoker', deck: 'icons' });
    expect(storageRepository.query('cardDecks')).toEqual({
      calpoker: 'icons',
      'future-game': 'kept',
    });
  });

  it.each([
    ['a game without decks', 'spacepoker', 'pixel'],
    ['an unknown game', 'not-a-game', 'pixel'],
    ['a deck the game does not offer', 'calpoker', 'not-a-deck'],
  ])('ignores a choice for %s', async (_label, gameType, deck) => {
    await createApplication().dispatch({ type: 'card-deck', gameType, deck });
    expect(storageRepository.query('cardDecks')).toEqual({});
  });
});
