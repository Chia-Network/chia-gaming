import { Button } from 'chia-gaming-ui/components/button';
import { Popover } from 'radix-ui';

/** The dictionary that `rust/mod.rs` compiles into the game. */
export const KRUNK_WORD_LIST_URL =
  'https://github.com/Chia-Network/chia-gaming/blob/main/games/krunk/clsp/krunkwords.txt';

/**
 * The Rules? button and its popover. The popover renders in place, not in a
 * portal, so it stays inside the game view: whatever covers or disables the
 * game covers and disables the rules too.
 */
export function KrunkRules() {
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
        <h2 className="text-base font-medium">Krunk rules</h2>
        <h3 className="mt-3 font-semibold">Goal</h3>
        <p className="mt-1">
          Guess your opponent&rsquo;s five-letter word in as few guesses as you can, while they
          guess yours.
        </p>
        <h3 className="mt-3 font-semibold">How to play</h3>
        <ol className="mt-1 list-decimal space-y-1 pl-5">
          <li>
            Each player picks a secret five-letter word from the dictionary.{' '}
            <a
              className="underline"
              href={KRUNK_WORD_LIST_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              See the word list
            </a>
          </li>
          <li>
            Both players guess at the same time, with up to five guesses each. Guesses must also be
            in the dictionary.
          </li>
          <li>After each guess, every letter is marked.</li>
        </ol>
        <h3 className="mt-3 font-semibold">Marks</h3>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>Green: the letter is in the word, in this place.</li>
          <li>Amber: the letter is in the word, in another place.</li>
          <li>Gray: the letter is not in the word, or every copy of it is already marked.</li>
        </ul>
        <h3 className="mt-3 font-semibold">Payouts</h3>
        <p className="mt-1">
          Each player stakes the same amount on their own word. A correct guess wins part of the
          other player&rsquo;s stake:
        </p>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>First or second guess: all of it</li>
          <li>Third guess: 20%</li>
          <li>Fourth guess: 5%</li>
          <li>Fifth guess: 1%</li>
        </ul>
        <p className="mt-1">
          The rest goes back to the player who picked the word. If you never find it, they keep it
          all.
        </p>
      </Popover.Content>
    </Popover.Root>
  );
}
