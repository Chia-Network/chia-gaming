import { Button } from 'chia-gaming-ui/components/button';
import { Popover } from 'radix-ui';

/**
 * The Rules? button and its popover. The popover renders in place, not in a
 * portal, so it stays inside the game view: whatever covers or disables the
 * game covers and disables the rules too.
 */
export function SpacePokerRules() {
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Button variant="outline" size="xs">
          Rules?
        </Button>
      </Popover.Trigger>
      <Popover.Content
        align="end"
        sideOffset={4}
        collisionPadding={8}
        className="z-10 w-96 max-w-[calc(100vw-1rem)] max-h-(--radix-popover-content-available-height) overflow-y-auto rounded-md border border-canvas-line bg-canvas-bg p-4 text-left text-sm text-canvas-text-contrast shadow-md outline-hidden"
      >
        <h2 className="text-base font-medium">Space Poker rules</h2>
        <h3 className="mt-3 font-semibold">Goal</h3>
        <p className="mt-1">
          Win the pot with the best five-card hand, or by getting your opponent to fold.
        </p>
        <h3 className="mt-3 font-semibold">Cards</h3>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>Cards have ranks from 2 to ace and no suits.</li>
          <li>
            Every card is drawn separately, as if from an endless deck, so any rank can come up any
            number of times.
          </li>
        </ul>
        <h3 className="mt-3 font-semibold">How to play</h3>
        <ol className="mt-1 list-decimal space-y-1 pl-5">
          <li>Each player puts one bet unit into the pot and is dealt two hole cards.</li>
          <li>
            After a round of betting, three shared cards are dealt. A fourth and a fifth follow,
            with betting after each.
          </li>
          <li>
            On your turn you can check or call, raise up to what you have left, or fold. Folding
            loses what you have put in.
          </li>
          <li>
            After the last bet is called, the best five of your hole cards and the shared cards are
            your hand.
          </li>
        </ol>
        <h3 className="mt-3 font-semibold">Who goes first</h3>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>A coin toss decides who acts first at the start of the hand.</li>
          <li>
            After that, each round of betting is opened by the player who did not end the previous
            round by calling.
          </li>
          <li>
            A check at the start of a round does not end it. The other player still gets to act.
          </li>
          <li>
            At the showdown, the player who called the last bet reveals first. In regular poker it
            is the other way around.
          </li>
        </ul>
        <h3 className="mt-3 font-semibold">Hands, best to worst</h3>
        <ol className="mt-1 list-decimal space-y-1 pl-5">
          <li>Five of a kind</li>
          <li>Four of a kind</li>
          <li>Straight (an ace is only high)</li>
          <li>Full house</li>
          <li>Three of a kind</li>
          <li>Two pair</li>
          <li>Pair</li>
          <li>High card</li>
        </ol>
        <h3 className="mt-3 font-semibold">Boosted hands</h3>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>
            Each player has a 1 in 3 chance of being boosted, shown as a + beside their hole cards.
          </li>
          <li>
            Boost is the first tiebreak after the kind of hand. A boosted hand beats any unboosted
            hand of the same kind, whatever the ranks.
          </li>
          <li>
            After that, hands of the same kind are compared by rank. Equal hands split the pot.
          </li>
        </ul>
        <h3 className="mt-3 font-semibold">Why it works this way</h3>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>
            The endless deck avoids some cryptographic problems with dealing from a shared deck.
          </li>
          <li>
            Boosting brings back something like suited hole cards, which a deck without suits would
            lose.
          </li>
          <li>
            The turn order cuts the number of turns, so a hand played out on chain is less slow.
          </li>
        </ul>
      </Popover.Content>
    </Popover.Root>
  );
}
