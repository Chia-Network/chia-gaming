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
      // Paths that step out of an entry.
      'https://github.com/Chia-Network/chia-gaming/../other',
      'https://github.com/Chia-Network/chia-gaming/%2e%2e/other',
      'https://github.com/Chia-Network/chia-gaming/..%2fother',
      'https://github.com/Chia-Network/chia-gaming/..%5Cother',
      'https://github.com/Chia-Network/chia-gaming\\..\\other',
      // Third-party pages the app does not link to.
      'https://www.me.uk/cards/',
      // Other schemes, hosts, ports and credentials.
      'http://github.com/Chia-Network/chia-gaming',
      'https://github.com:8443/Chia-Network/chia-gaming',
      'https://www.github.com/Chia-Network/chia-gaming',
      'https://github.com.example/Chia-Network/chia-gaming',
      'https://user@github.com/Chia-Network/chia-gaming',
      'https://user:pass@github.com/Chia-Network/chia-gaming',
      // Query strings, which redirectors read.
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
