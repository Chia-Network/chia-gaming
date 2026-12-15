/**
 * @jest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SpacePokerTable } from './SpacePokerTable';

const amounts: Record<string, string> = {
  10: '1,234,567,890 mojos',
  20: '2,469,135,780 mojos',
  7: '0.00246913578 XCH',
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function renderTable() {
  act(() =>
    root.render(
      <SpacePokerTable
        opponentName="Opponent"
        playerName="You"
        opponentIndicator=""
        playerIndicator=""
        opponentStack={10n}
        playerStack={7n}
        pot={20n}
        opponentHoleCards={null}
        playerHoleCards={[14n, 13n]}
        opponentBoost={null}
        playerBoost={false}
        communityCards={[12n, 11n, 10n, null, null]}
        opponentHandDescription=""
        playerHandDescription=""
        opponentBanner={null}
        playerBanner={null}
        outcome={null}
        showPrivateShowdown={false}
        formatBet={(units) => amounts[String(units)]}
      />,
    ),
  );
}

describe('SpacePokerTable amounts', () => {
  it('shows each stack and pot amount in full, in its own row with its cards', () => {
    renderTable();
    const rows = [...container.querySelectorAll('.\\@container')];
    expect(rows.map((row) => row.querySelector('.tabular-nums')?.textContent)).toEqual([
      '1,234,567,890 mojos',
      '2,469,135,780 mojos',
      '0.00246913578 XCH',
    ]);
    // Two hole cards, five community slots, two hole cards.
    expect(rows.map((row) => row.querySelectorAll('.h-14').length)).toEqual([2, 5, 2]);
  });

  it('offers line breaks only after thousands separators within a number', () => {
    renderTable();
    const pot = container.querySelectorAll('.\\@container')[1].querySelector('.tabular-nums')!;
    const breaks = [...pot.querySelectorAll('wbr')];
    expect(breaks).toHaveLength(3);
    for (const wbr of breaks) expect(wbr.previousSibling?.textContent).toBe(',');
  });
});
