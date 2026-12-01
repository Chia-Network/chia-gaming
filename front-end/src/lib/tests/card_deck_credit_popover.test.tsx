import { createContext, useContext, type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { CardDeckPicker } from '@games/calpoker/ui/CardDeckPicker';
import { cardDeck } from '@games/calpoker/ui/decks';

// Radix needs a DOM. This stand-in keeps its open state and toggles on a
// trigger click unless the click handler prevents it, as Radix does.
// card_deck_credit_dialog.test.tsx covers the real popover in a DOM.
jest.mock('radix-ui', () => {
  const Open = createContext<{ open: boolean; onOpenChange: (open: boolean) => void }>({
    open: false,
    onOpenChange: () => {},
  });
  return {
    Popover: {
      Root: (props: {
        open: boolean;
        onOpenChange: (open: boolean) => void;
        children: ReactNode;
      }) => (
        <Open.Provider value={props}>
          <div data-popover-open={props.open}>{props.children}</div>
        </Open.Provider>
      ),
      Trigger: ({ onClick, ...props }: { onClick: (event: unknown) => void }) => {
        const { open, onOpenChange } = useContext(Open);
        return (
          <button
            {...props}
            onClick={(event: { defaultPrevented: boolean }) => {
              onClick(event);
              if (!event.defaultPrevented) onOpenChange(!open);
            }}
          />
        );
      },
      Content: (props: object) => <div data-popover-content {...props} />,
    },
  };
});

const mouse = { pointerType: 'mouse' };

function cancellable() {
  const event = {
    defaultPrevented: false,
    preventDefault: () => {
      event.defaultPrevented = true;
    },
  };
  return event;
}

describe('card deck credit popover', () => {
  let renderer: ReactTestRenderer;
  const render = () =>
    act(() => {
      renderer = create(
        <CardDeckPicker deck={cardDeck('pixel')} choice={{ id: 'pixel', choose: jest.fn() }} />,
      );
    });
  const isOpen = () =>
    renderer.root.find((node) => node.props['data-popover-open'] !== undefined).props[
      'data-popover-open'
    ];
  const trigger = () => renderer.root.findByType('button');
  const content = () =>
    renderer.root.find((node) => node.props['data-popover-content'] !== undefined);

  beforeEach(() => {
    jest.useFakeTimers();
    render();
  });
  afterEach(() => {
    act(() => renderer.unmount());
    jest.useRealTimers();
  });

  it('opens on hover and closes without moving focus to the button', () => {
    act(() => trigger().props.onPointerEnter(mouse));
    expect(isOpen()).toBe(true);
    const opening = cancellable();
    content().props.onOpenAutoFocus(opening);
    expect(opening.defaultPrevented).toBe(true);

    act(() => trigger().props.onPointerLeave(mouse));
    act(() => jest.advanceTimersByTime(200));
    expect(isOpen()).toBe(false);
    const closing = cancellable();
    content().props.onCloseAutoFocus(closing);
    expect(closing.defaultPrevented).toBe(true);
  });

  it('stays open when the hover card is clicked, and then manages focus', () => {
    act(() => trigger().props.onPointerEnter(mouse));
    act(() => trigger().props.onClick(cancellable()));
    expect(isOpen()).toBe(true);
    act(() => trigger().props.onPointerLeave(mouse));
    act(() => jest.advanceTimersByTime(200));
    expect(isOpen()).toBe(true);

    act(() => trigger().props.onClick(cancellable()));
    expect(isOpen()).toBe(false);
    const closing = cancellable();
    content().props.onCloseAutoFocus(closing);
    expect(closing.defaultPrevented).toBe(false);
  });

  it('toggles on a tap and moves focus into the card', () => {
    act(() => trigger().props.onPointerEnter({ pointerType: 'touch' }));
    expect(isOpen()).toBe(false);
    act(() => trigger().props.onClick(cancellable()));
    expect(isOpen()).toBe(true);
    const opening = cancellable();
    content().props.onOpenAutoFocus(opening);
    expect(opening.defaultPrevented).toBe(false);
    act(() => trigger().props.onClick(cancellable()));
    expect(isOpen()).toBe(false);
  });
});
