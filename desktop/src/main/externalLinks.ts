/** The project's GitHub repository. */
export const PROJECT_URL = 'https://github.com/Chia-Network/chia-gaming';

/**
 * The pages the player window may open in the system browser. Every other link
 * is blocked. An entry ending in `/` also covers the pages below it; any other
 * entry covers that page and the pages below it, as `<entry>/...`.
 *
 * Keep this list to pages the app links to on purpose. Today that is only the
 * project's own pages, which include the Krunk word list.
 */
export const OPENABLE_LINK_PREFIXES: readonly string[] = [PROJECT_URL];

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
