import React, { useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { FeeSetting } from '../../components/FeeSetting';

const XCH = 1_000_000_000_000n;
const SAVED_FEE = 500_000_000n;

type Wallet = { balance: bigint | undefined; balancePollFailed: boolean };

function Host({ wallet, onSet }: { wallet: Wallet; onSet: (fee: bigint) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <FeeSetting
      fee={SAVED_FEE}
      balance={wallet.balance}
      balancePollFailed={wallet.balancePollFailed}
      draft={draft}
      onDraftChange={setDraft}
      onSet={onSet}
    />
  );
}

function renderFee(wallet: Wallet) {
  const onSet = jest.fn();
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(<Host wallet={wallet} onSet={onSet} />);
  });
  const root = renderer!.root;
  const button = (label: string) =>
    root.find((node) => node.type === 'button' && node.props.children === label);
  return {
    onSet,
    setWallet: (next: Wallet) =>
      act(() => {
        renderer!.update(<Host wallet={next} onSet={onSet} />);
      }),
    type: (value: string) =>
      act(() => {
        root.find((node) => node.type === 'input').props.onChange({ target: { value } });
      }),
    confirm: () =>
      act(() => {
        root.find((node) => node.props['data-slot'] === 'checkbox').props.onCheckedChange(true);
      }),
    checkboxes: () => root.findAll((node) => node.props['data-slot'] === 'checkbox'),
    click: (label: string) =>
      act(() => {
        button(label).props.onClick();
      }),
    setDisabled: () => button('Set fee').props.disabled as boolean,
  };
}

describe('FeeSetting', () => {
  it('needs a new confirmation after Cancel, for the same high fee', () => {
    const fee = renderFee({ balance: XCH, balancePollFailed: false });
    fee.type('0.02');
    fee.confirm();
    expect(fee.setDisabled()).toBe(false);

    fee.click('Cancel');
    fee.type('0.02');
    expect(fee.checkboxes()[0]!.props.checked).toBe(false);
    expect(fee.setDisabled()).toBe(true);
  });

  it('keeps the last balance through a failed poll but not across a wallet switch', () => {
    // 0.002 XCH is more than 10% of a 0.01 XCH balance, and under 10% of 1 XCH.
    const fee = renderFee({ balance: XCH / 100n, balancePollFailed: false });
    fee.type('0.002');
    expect(fee.setDisabled()).toBe(true);

    // A failed poll leaves the warning in place.
    fee.setWallet({ balance: undefined, balancePollFailed: true });
    expect(fee.setDisabled()).toBe(true);

    // Switching to another wallet or vault clears the balance without an
    // error. The old wallet's balance no longer applies: a richer old wallet
    // must not wave the fee through while the new balance is unknown.
    fee.setWallet({ balance: XCH, balancePollFailed: false });
    expect(fee.setDisabled()).toBe(false);
    fee.setWallet({ balance: undefined, balancePollFailed: false });
    expect(fee.setDisabled()).toBe(true);
    // ... including when the new wallet's first poll fails.
    fee.setWallet({ balance: undefined, balancePollFailed: true });
    expect(fee.setDisabled()).toBe(true);

    // The new wallet's own balance applies once it arrives.
    fee.setWallet({ balance: XCH / 100n, balancePollFailed: false });
    expect(fee.setDisabled()).toBe(true);
  });
});
