import { act, create, type ReactTestRenderer } from 'react-test-renderer';
// @ts-expect-error Node.js types are not included in the frontend TypeScript configuration.
import { readdirSync, readFileSync } from 'fs';
import CardContent from '@games/calpoker/ui/components/components/CardContent';
import { CardDeckPicker, DeckCredit } from '@games/calpoker/ui/CardDeckPicker';
import {
  CARD_DECK_IDS,
  CARD_DECKS,
  cardArtUrl,
  cardDeck,
  CardDeckProvider,
} from '@games/calpoker/ui/decks';
import { packageFor } from '../gameRegistry';
import { isOpenableExternalLink } from '../../../../desktop/src/main/externalLinks';

// @ts-expect-error Node.js globals are not included in the frontend configuration.
const CARDS = `${__dirname}/../../../public/images/cards`;
const SUITS = ['♠', '♥', '♦', '♣'] as const;
const RANKS = Array.from({ length: 13 }, (_, index) => index + 2);
const kingOfHearts = { rank: 13, suit: '♥' as const };

describe('card decks', () => {
  it.each(CARD_DECKS.filter(({ art }) => art))('$name has art for exactly 52 cards', (deck) => {
    const urls = SUITS.flatMap((suit) => RANKS.map((rank) => cardArtUrl(deck, { rank, suit })!));
    expect(urls.map((url) => url.split('/').at(-1)).sort()).toEqual(
      readdirSync(`${CARDS}/${deck.id}`).sort(),
    );
  });

  it('credits every deck that has art, behind the info button and in CREDITS.md', () => {
    const credits = readFileSync(`${CARDS}/CREDITS.md`, 'utf8');
    for (const deck of CARD_DECKS) {
      let renderer!: ReactTestRenderer;
      act(() => {
        renderer = create(
          <CardDeckPicker deck={deck} choice={{ id: deck.id, choose: jest.fn() }} />,
        );
      });
      const info = renderer.root.findAll(
        (node) =>
          node.type === 'button' && node.props['aria-label'] === `About the ${deck.name} cards`,
      );
      if (deck.credit) {
        expect(info).toHaveLength(1);
        let credit!: ReactTestRenderer;
        act(() => {
          credit = create(<DeckCredit credit={deck.credit!} />);
        });
        const links = credit.root.findAllByType('a').map((link) => link.props.href);
        act(() => credit.unmount());
        const { artist, url, licenseUrl } = deck.credit;
        expect(links).toEqual([url, licenseUrl]);
        expect(credits).toContain(`| \`${deck.id}\` | ${artist} | <${url}> |`);
        expect(credits).toContain(licenseUrl);
      } else {
        expect(info).toEqual([]);
      }
      act(() => renderer.unmount());
    }
  });

  it.each(CARD_DECKS.flatMap(({ credit }) => (credit ? [credit.url, credit.licenseUrl] : [])))(
    'lets the desktop app open the credit link %s',
    (url) => {
      expect(isOpenableExternalLink(url)).toBe(true);
    },
  );

  it('offers decks only in California Poker', () => {
    expect(packageFor('calpoker').cardDeckIds).toEqual(CARD_DECK_IDS);
    expect(CARD_DECK_IDS).toEqual(CARD_DECKS.map(({ id }) => id));
    expect(packageFor('spacepoker').cardDeckIds).toBeUndefined();
    expect(packageFor('krunk').cardDeckIds).toBeUndefined();
  });

  it('shows the chosen deck and saves a new choice through the host', () => {
    const choose = jest.fn();
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        <CardDeckPicker deck={cardDeck('pixel')} choice={{ id: 'pixel', choose }} />,
      );
    });
    const picker = renderer.root.findByType('select');
    expect(picker.props.value).toBe('pixel');
    expect(picker.findAllByType('option').map((option) => option.props.value)).toEqual(
      CARD_DECK_IDS,
    );
    act(() => picker.props.onChange({ target: { value: 'icons' } }));
    expect(choose).toHaveBeenCalledWith('icons');
    act(() => renderer.unmount());
  });

  it('uses the built-in deck until one is chosen, and rejects unknown decks', () => {
    expect(cardDeck(undefined).id).toBe('default');
    expect(() => cardDeck('removed')).toThrow('Unknown California Poker card deck: removed');
  });

  it('draws a card in the built-in style when its art fails to load', () => {
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        <CardDeckProvider value={cardDeck('traditional')}>
          <CardContent card={kingOfHearts} />
        </CardDeckProvider>,
      );
    });
    const image = renderer.root.findByType('img');
    expect(image.props).toMatchObject({
      src: 'images/cards/traditional/KH.svg',
      alt: 'King of hearts',
    });
    act(() => image.props.onError());
    expect(renderer.root.findAllByType('img')).toEqual([]);
    expect(JSON.stringify(renderer.toJSON())).toContain('K');
    act(() => renderer.unmount());
  });
});
