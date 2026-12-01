import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isOpenableExternalLink, OPENABLE_LINK_PREFIXES } from './externalLinks.ts';

describe('desktop external links', () => {
  it('opens every allowed entry', () => {
    for (const url of OPENABLE_LINK_PREFIXES) {
      assert.equal(isOpenableExternalLink(url), true, url);
    }
  });

  it('opens pages below an allowed entry', () => {
    for (const url of [
      'https://github.com/Chia-Network/chia-gaming/blob/main/games/krunk/clsp/krunkwords.txt',
      'https://www.me.uk/cards/makeadeck.cgi',
      'https://kenney.nl/assets/playing-cards-pack/',
      'https://github.com/game-icons/icons/tree/master/aussiesim/card-king-hearts.svg',
      'https://creativecommons.org/licenses/by/3.0/legalcode',
      'https://creativecommons.org/publicdomain/zero/1.0/#summary',
    ]) {
      assert.equal(isOpenableExternalLink(url), true, url);
    }
  });

  it('blocks everything else', () => {
    for (const url of [
      // Neighbouring paths that only share a prefix as text.
      'https://github.com/Chia-Network/chia-gaming-evil',
      'https://github.com/Chia-Network/other',
      'https://github.com/Chia-Network',
      'https://github.com/',
      'https://kenney.nl/assets/playing-cards-pack-2',
      'https://github.com/game-icons/icons/tree/master/aussiesim-other',
      'https://github.com/game-icons/icons/tree/master/lorc',
      'https://www.me.uk/cardsx',
      'https://www.me.uk/',
      'https://creativecommons.org/licenses/by-sa/3.0/',
      'https://creativecommons.org/licenses/by/3.0',
      // Paths that step out of an entry.
      'https://www.me.uk/cards/../other',
      'https://www.me.uk/cards/%2e%2e/other',
      'https://www.me.uk/cards/..%2fother',
      'https://www.me.uk/cards/..%5Cother',
      'https://www.me.uk/cards\\..\\other',
      'https://github.com/Chia-Network/chia-gaming/../other',
      'https://github.com/Chia-Network/chia-gaming/%2e%2e/other',
      'https://github.com/Chia-Network/chia-gaming/..%2fother',
      'https://github.com/Chia-Network/chia-gaming/..%5Cother',
      'https://github.com/Chia-Network/chia-gaming\\..\\other',
      // Other schemes, hosts, ports and credentials.
      'http://github.com/Chia-Network/chia-gaming',
      'http://www.me.uk/cards/',
      'https://www.me.uk:8443/cards/',
      'https://me.uk/cards/',
      'https://github.com:8443/Chia-Network/chia-gaming',
      'https://www.github.com/Chia-Network/chia-gaming',
      'https://github.com.example/Chia-Network/chia-gaming',
      'https://user@github.com/Chia-Network/chia-gaming',
      'https://user:pass@www.me.uk/cards/',
      'https://user:pass@github.com/Chia-Network/chia-gaming',
      // Query strings, which redirectors read.
      'https://www.me.uk/cards/?url=https://example.com/',
      'https://github.com/Chia-Network/chia-gaming/?next=https://example.com/',
      'https://example.com/',
      'chiagaming://app/index.html',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'not a url',
      '',
    ]) {
      assert.equal(isOpenableExternalLink(url), false, url);
    }
  });
});
