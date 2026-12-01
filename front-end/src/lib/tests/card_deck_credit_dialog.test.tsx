/**
 * @jest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CardDeckChoice } from '@games/host';
import Calpoker from '@games/calpoker/ui/Calpoker';
import { BetweenHandOverlay } from '../../components/GameSession';

// Radix measures the popover; jsdom has no layout.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const choice: CardDeckChoice = { id: 'pixel', choose: () => {} };

/** California Poker in the game area, with the between-hand dialog arranged as GameSession arranges them. */
function Session({ dialogOpen }: { dialogOpen: boolean }) {
  return (
    <div>
      <div data-testid="game-area" inert={dialogOpen}>
        <Calpoker
          outcome={undefined}
          moveNumber="0"
          playerNumber={1}
          playerHand={[]}
          opponentHand={[]}
          cardSelections={[]}
          setCardSelections={() => {}}
          setHandOrder={() => {}}
          handleMakeMove={() => {}}
          onGameLog={() => {}}
          onSnapshotChange={() => {}}
          frozen
          error={null}
          cardDeck={choice}
        />
      </div>
      {dialogOpen && (
        <BetweenHandOverlay restoreFocus={() => {}}>
          <button type="button">Accept</button>
        </BetweenHandOverlay>
      )}
    </div>
  );
}

function hover(element: Element) {
  const event = new MouseEvent('pointerover', { bubbles: true });
  Object.defineProperty(event, 'pointerType', { value: 'mouse' });
  element.dispatchEvent(event);
}

describe('card deck credits', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const gameArea = () => container.querySelector<HTMLElement>('[data-testid="game-area"]')!;
  const trigger = () =>
    gameArea().querySelector<HTMLButtonElement>('button[aria-label="About the Pixel cards"]')!;
  const credits = () => document.querySelector<HTMLElement>('[role="dialog"][data-state="open"]');

  it.each([
    ['hover', () => hover(trigger())],
    ['a click', () => trigger().click()],
  ])(
    'opened by %s, keeps its credits in the game view and closes them when a proposal takes over',
    (_how, open) => {
      act(() => root.render(<Session dialogOpen={false} />));
      act(open);

      const card = credits();
      expect(card?.textContent).toContain('Cards by Kenney');
      expect(gameArea().contains(card)).toBe(true);

      act(() => root.render(<Session dialogOpen />));

      expect(credits()).toBeNull();
      expect(gameArea().textContent).not.toContain('Cards by Kenney');
      expect(trigger().closest('[inert]')).toBe(gameArea());
      expect(gameArea().querySelector('select')!.closest('[inert]')).toBe(gameArea());
      expect(document.activeElement?.textContent).toBe('Accept');

      act(() => root.render(<Session dialogOpen={false} />));
      expect(credits()).toBeNull();
    },
  );
});
