import { Popover } from 'radix-ui';

/**
 * The Rules? button and its popover. The popover renders in place, not in a
 * portal, so it stays inside the game view: whatever covers or disables the
 * game covers and disables the rules too.
 */
export function CalpokerRules() {
  return (
    <Popover.Root>
      <Popover.Trigger className="rounded border border-canvas-line bg-canvas-bg-subtle px-2 py-0.5 text-xs text-canvas-text-contrast hover:bg-canvas-bg-hover">
        Rules?
      </Popover.Trigger>
      <Popover.Content
        align="end"
        sideOffset={4}
        collisionPadding={8}
        className="z-10 w-96 max-w-[calc(100vw-1rem)] max-h-(--radix-popover-content-available-height) overflow-y-auto rounded-md border border-canvas-line bg-canvas-bg p-4 text-left text-sm text-canvas-text-contrast shadow-md outline-hidden"
      >
        <h2 className="text-base font-medium">California Poker rules</h2>
        <h3 className="mt-3 font-semibold">Goal</h3>
        <p className="mt-1">
          Finish with the best five-card poker hand. The winner takes both stakes.
        </p>
        <h3 className="mt-3 font-semibold">How to play</h3>
        <ol className="mt-1 list-decimal space-y-1 pl-5">
          <li>Each player is dealt eight cards from one 52-card deck. Both hands are face up.</li>
          <li>Each player picks four cards to give away, without seeing what the other picked.</li>
          <li>The four cards you picked go to your opponent, and their four come to you.</li>
          <li>Your best five of your eight cards are your hand. The game picks them for you.</li>
        </ol>
        <h3 className="mt-3 font-semibold">Hands, best to worst</h3>
        <ol className="mt-1 list-decimal space-y-1 pl-5">
          <li>Straight flush</li>
          <li>Four of a kind</li>
          <li>Full house</li>
          <li>Flush</li>
          <li>Straight (an ace can be high or low)</li>
          <li>Three of a kind</li>
          <li>Two pair</li>
          <li>Pair</li>
          <li>High card</li>
        </ol>
        <h3 className="mt-3 font-semibold">Ties</h3>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>Hands of the same kind are compared by card rank. Suits never break a tie.</li>
          <li>If the hands are equal, each player gets their stake back.</li>
        </ul>
      </Popover.Content>
    </Popover.Root>
  );
}
