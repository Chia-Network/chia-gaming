import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { SessionConsentDialog } from '../../components/SessionConsentDialog';

const XCH = 1_000_000_000_000n;

function render(props: Partial<React.ComponentProps<typeof SessionConsentDialog>> = {}) {
  const onAccept = jest.fn();
  const onDecline = jest.fn();
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(
      <SessionConsentDialog
        invitation="Bob would like to play."
        myAmount={(100n * XCH).toString()}
        theirAmount={(100n * XCH).toString()}
        status={null}
        acceptDisabled={false}
        checkingFunds={false}
        onAccept={onAccept}
        onDecline={onDecline}
        {...props}
      />,
    );
  });
  const button = (label: string) =>
    renderer.root.find((node) => node.type === 'button' && node.props.children === label);
  const amounts = () => renderer.root.findAllByType('strong').map((node) => node.children.join(''));
  return { onAccept, onDecline, button, amounts };
}

describe('New Session dialog', () => {
  it('accepts a large buy-in without any further step', () => {
    const { onAccept, button, amounts } = render();
    expect(amounts()).toContain('100 XCH');
    expect(button('Accept').props.disabled).toBe(false);
    act(() => button('Accept').props.onClick());
    expect(onAccept).toHaveBeenCalledTimes(1);
  });

  it('shows each buy-in when they differ', () => {
    const { amounts } = render({ theirAmount: (5n * XCH).toString() });
    expect(amounts().slice(0, 2)).toEqual(['100 XCH', '5 XCH']);
  });

  it('keeps Decline available while Accept is blocked', () => {
    const { onDecline, button } = render({ acceptDisabled: true, checkingFunds: true });
    expect(button('Checking funds…').props.disabled).toBe(true);
    act(() => button('Decline').props.onClick());
    expect(onDecline).toHaveBeenCalledTimes(1);
  });
});
