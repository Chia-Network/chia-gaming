import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { Popover } from 'radix-ui';
import type { CardDeckChoice } from '../../host';
import { CARD_DECKS, type CardDeck, type CardDeckCredit } from './decks';

/**
 * The deck picker and the selected deck's credit. Everything renders in place,
 * not in a portal, so whatever covers or disables the game covers and disables
 * these too.
 */
export function CardDeckPicker({ deck, choice }: { deck: CardDeck; choice: CardDeckChoice }) {
  return (
    <div className="flex items-center gap-1 text-xs text-canvas-text">
      <label className="flex items-center gap-1">
        Deck
        {/* Styled like the Rules? button beside it, with a chevron of its own. */}
        <span className="relative flex items-center">
          <select
            className="appearance-none rounded border border-canvas-line bg-canvas-bg-subtle py-0.5 pr-6 pl-2 text-xs text-canvas-text-contrast hover:bg-canvas-bg-hover"
            value={deck.id}
            onChange={(event) => choice.choose(event.target.value)}
          >
            {CARD_DECKS.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <ChevronIcon />
        </span>
      </label>
      {deck.credit && <CreditInfo deckName={deck.name} credit={deck.credit} />}
    </div>
  );
}

/**
 * Opens on hover with a mouse, and stays open once clicked. Taps and the
 * keyboard toggle it. Only a click or key press moves focus into the card or
 * back to the button; hovering never takes focus from the game.
 */
function CreditInfo({ deckName, credit }: { deckName: string; credit: CardDeckCredit }) {
  const [open, setOpen] = useState(false);
  // Whether a click or key press opened the card, rather than hover. It stays
  // set through closing so the close knows whether to return focus.
  const pinned = useRef(false);
  const closing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(closing.current), []);
  const hover = (next: boolean) => (event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return;
    clearTimeout(closing.current);
    if (next) {
      if (!open) pinned.current = false;
      setOpen(true);
    }
    // A short delay lets the pointer cross into the card to follow a link.
    else if (!pinned.current) closing.current = setTimeout(() => setOpen(false), 150);
  };
  const keepFocusUnlessPinned = (event: Event) => {
    if (!pinned.current) event.preventDefault();
  };
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        aria-label={`About the ${deckName} cards`}
        className="rounded-full p-0.5 text-canvas-text hover:text-canvas-text-contrast"
        onPointerEnter={hover(true)}
        onPointerLeave={hover(false)}
        onClick={(event) => {
          // A click on a card that hover opened keeps it open rather than closing it.
          if (open && !pinned.current) event.preventDefault();
          if (!open || !pinned.current) pinned.current = true;
        }}
      >
        <InfoIcon />
      </Popover.Trigger>
      <Popover.Content
        align="end"
        sideOffset={4}
        collisionPadding={8}
        className="z-10 w-64 max-w-[calc(100vw-1rem)] rounded-md border border-canvas-line bg-canvas-bg p-3 text-left text-xs text-canvas-text-contrast shadow-md outline-hidden"
        onOpenAutoFocus={keepFocusUnlessPinned}
        onCloseAutoFocus={keepFocusUnlessPinned}
        onPointerEnter={hover(true)}
        onPointerLeave={hover(false)}
      >
        <DeckCredit credit={credit} />
      </Popover.Content>
    </Popover.Root>
  );
}

export function DeckCredit({ credit }: { credit: CardDeckCredit }) {
  return (
    <>
      Cards by{' '}
      <a className="underline" href={credit.url} target="_blank" rel="noopener noreferrer">
        {credit.artist}
      </a>
      , licensed under{' '}
      <a className="underline" href={credit.licenseUrl} target="_blank" rel="noopener noreferrer">
        {credit.license}
      </a>
      .{credit.changes && ` Changes: ${credit.changes}.`}
    </>
  );
}

function InfoIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className="size-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg
      aria-hidden="true"
      className="pointer-events-none absolute right-1.5 size-3 text-canvas-text"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}
