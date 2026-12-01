/** The project's GitHub repository. */
export const PROJECT_URL = 'https://github.com/Chia-Network/chia-gaming';

/**
 * The pages the player window may open in the system browser. Every other link
 * is blocked. An entry ending in `/` also covers the pages below it; any other
 * entry covers that page and the pages below it, as `<entry>/...`.
 *
 * Keep this list to pages the app links to on purpose: the project's own pages,
 * and the artists and licences credited for California Poker's card decks
 * (`games/calpoker/ui/decks.ts`, checked by `card_decks.test.tsx`).
 */
export const OPENABLE_LINK_PREFIXES: readonly string[] = [
  PROJECT_URL,
  'https://www.me.uk/cards/',
  'https://kenney.nl/assets/playing-cards-pack',
  'https://github.com/game-icons/icons/tree/master/aussiesim',
  'https://creativecommons.org/publicdomain/zero/1.0/',
  'https://creativecommons.org/licenses/by/3.0/',
];

function parse(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function isUnder(url: URL, prefix: URL): boolean {
  if (url.pathname === prefix.pathname) return true;
  const base = prefix.pathname.endsWith('/') ? prefix.pathname : `${prefix.pathname}/`;
  return url.pathname.startsWith(base);
}

/**
 * Whether a link the player asked to open in a new window may go to the system
 * browser. The link must be https, on the exact origin of an allowed entry and
 * at or below its path, with no credentials or query string. Encoded slashes
 * are refused so a path cannot step out of its entry.
 */
export function isOpenableExternalLink(raw: string): boolean {
  const url = parse(raw);
  if (
    url === null ||
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    /%(2f|5c)/i.test(url.pathname)
  ) {
    return false;
  }
  return OPENABLE_LINK_PREFIXES.some((entry) => {
    const prefix = new URL(entry);
    return url.origin === prefix.origin && isUnder(url, prefix);
  });
}
