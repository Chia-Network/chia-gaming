/**
 * @jest-environment jsdom
 */
import { act, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CalpokerRules } from '@games/calpoker/ui/CalpokerRules';
import { KRUNK_WORD_LIST_URL, KrunkRules } from '@games/krunk/ui/KrunkRules';
import { SpacePokerRules } from '@games/spacepoker/ui/SpacePokerRules';
import { BetweenHandOverlay } from '../../components/GameSession';

// Radix measures the popover; jsdom has no layout.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

/** The game area and between-hand dialog arranged as GameSession arranges them. */
function Session({ Rules, dialogOpen }: { Rules: ComponentType; dialogOpen: boolean }) {
  return (
    <div>
      <div data-testid="game-area" inert={dialogOpen}>
        <Rules />
      </div>
      {dialogOpen && (
        <BetweenHandOverlay restoreFocus={() => {}}>
          <button type="button">Accept</button>
        </BetweenHandOverlay>
      )}
    </div>
  );
}

describe('game rules popover', () => {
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
    [...gameArea().querySelectorAll('button')].find((b) => b.textContent === 'Rules?')!;
  const popover = () => document.querySelector<HTMLElement>('[role="dialog"][data-state="open"]');

  it.each([
    ['California Poker', CalpokerRules],
    ['Krunk', KrunkRules],
    ['Space Poker', SpacePokerRules],
  ])(
    '%s keeps its rules in the game view and closes them when a proposal takes over',
    (name, Rules) => {
      act(() => root.render(<Session Rules={Rules} dialogOpen={false} />));
      act(() => trigger().click());

      const open = popover();
      expect(open?.textContent).toContain(`${name} rules`);
      expect(gameArea().contains(open)).toBe(true);

      act(() => root.render(<Session Rules={Rules} dialogOpen />));

      expect(popover()).toBeNull();
      expect(gameArea().textContent).not.toContain(`${name} rules`);
      expect(trigger().closest('[inert]')).toBe(gameArea());
      expect(document.activeElement?.textContent).toBe('Accept');
    },
  );

  it('links the Krunk word list', () => {
    act(() => root.render(<Session Rules={KrunkRules} dialogOpen={false} />));
    act(() => trigger().click());
    const link = popover()!.querySelector('a')!;
    expect(link.href).toBe(KRUNK_WORD_LIST_URL);
    expect(link.href).toMatch(/games\/krunk\/clsp\/krunkwords\.txt$/);
    expect(link.target).toBe('_blank');
  });

  it('explains Space Poker boosts and its turn order', () => {
    act(() => root.render(<Session Rules={SpacePokerRules} dialogOpen={false} />));
    act(() => trigger().click());
    const headings = [...popover()!.querySelectorAll('h3')].map((h) => h.textContent);
    expect(headings).toEqual(
      expect.arrayContaining(['Who goes first', 'Boosted hands', 'Why it works this way']),
    );
  });
});
