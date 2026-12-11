import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import { AmountUnitProvider } from 'chia-gaming-ui/blocks/amount-unit';

import { SessionConsentDialog } from '../../components/SessionConsentDialog';

describe('New Session dialog', () => {
  it('accepts a large buy-in without asking for confirmation', () => {
    const onAccept = jest.fn();
    const hundredXch = (100n * 1_000_000_000_000n).toString();
    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(
        <AmountUnitProvider unit="xch" onUnitChange={() => {}}>
          <SessionConsentDialog
            invitation="Bob would like to play."
            myAmount={hundredXch}
            theirAmount={hundredXch}
            status={null}
            acceptDisabled={false}
            checkingFunds={false}
            onAccept={onAccept}
            onDecline={() => {}}
          />
        </AmountUnitProvider>,
      );
    });
    const amount = renderer!.root.findByProps({ 'data-slot': 'amount' });
    const textOf = (node: ReactTestInstance | string): string =>
      typeof node === 'string' ? node : node.children.map(textOf).join(' ');
    expect(textOf(amount)).toBe('100 XCH');
    expect(renderer!.root.findAllByProps({ 'data-slot': 'amount-warning' })).toHaveLength(0);
    expect(renderer!.root.findAllByProps({ 'data-slot': 'checkbox' })).toHaveLength(0);

    const accept = renderer!.root.find(
      (node) => node.type === 'button' && node.props.children === 'Accept',
    );
    expect(accept.props.disabled).toBe(false);
    act(() => accept.props.onClick());
    expect(onAccept).toHaveBeenCalledTimes(1);
  });
});
