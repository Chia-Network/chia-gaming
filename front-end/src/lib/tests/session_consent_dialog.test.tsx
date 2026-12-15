import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { SessionConsentDialog } from '../../components/SessionConsentDialog';

describe('New Session dialog', () => {
  it('accepts a large buy-in without asking for confirmation', () => {
    const onAccept = jest.fn();
    const hundredXch = (100n * 1_000_000_000_000n).toString();
    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(
        <SessionConsentDialog
          invitation="Bob would like to play."
          myAmount={hundredXch}
          theirAmount={hundredXch}
          status={null}
          acceptDisabled={false}
          checkingFunds={false}
          onAccept={onAccept}
          onDecline={() => {}}
        />,
      );
    });
    expect(renderer!.root.findAllByType('strong').map((node) => node.children.join(''))).toContain(
      '100 XCH',
    );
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
