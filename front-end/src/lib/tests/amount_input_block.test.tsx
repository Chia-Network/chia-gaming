import React, { createRef, useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { AmountInput, useAmountConfirmation } from 'chia-gaming-ui/blocks/amount-input';
import { mojosToXch, parsePositiveXch } from 'chia-gaming-ui/lib/currency';
import type { GameProposalFormHandle } from '@games/host';
import { HandProposalForm } from '@games/spacepoker/ui/handProposalForm';
import type { SpacepokerFactoryParameters } from '@games/spacepoker/ui/unitSize';

function Harness({
  initial,
  maxMojos,
  warnAbove,
}: {
  initial: bigint;
  maxMojos: bigint | null;
  warnAbove?: bigint;
}) {
  const [text, setText] = useState(() => mojosToXch(initial));
  const value = parsePositiveXch(text);
  const confirmation = useAmountConfirmation(
    value,
    warnAbove !== undefined && value !== null && value > warnAbove ? 'That is a lot.' : null,
  );
  return (
    <>
      <AmountInput
        label="Stake"
        value={text}
        onChange={setText}
        maxMojos={maxMojos}
        warning={confirmation.warning}
      />
      <output>{value?.toString() ?? 'invalid'}</output>
      <span data-blocked={confirmation.unconfirmed} />
    </>
  );
}

function renderField(initial: bigint, maxMojos: bigint | null = null, warnAbove?: bigint) {
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(React.createElement(Harness, { initial, maxMojos, warnAbove }));
  });
  const root = renderer!.root;
  const input = () => root.find((n) => n.type === 'input');
  return {
    input,
    value: () => root.find((n) => n.type === 'output').children.join(''),
    text: () => JSON.stringify(renderer!.toJSON()),
    blocked: () =>
      root.find((n) => n.type === 'span' && 'data-blocked' in n.props).props[
        'data-blocked'
      ] as boolean,
    checkbox: () => root.find((n) => n.props['data-slot'] === 'checkbox'),
    hasWarning: () => root.findAll((n) => n.props['data-slot'] === 'amount-warning').length > 0,
    confirm: () =>
      act(() => {
        root.find((n) => n.props['data-slot'] === 'checkbox').props.onCheckedChange(true);
      }),
    useMax: () =>
      root.find(
        (n) =>
          n.type === 'button' &&
          n.findAll((c) => String(c.children[0] ?? '').startsWith('Use max')).length > 0,
      ),
    type: (value: string) =>
      act(() => {
        input().props.onChange({ target: { value } });
      }),
    click: (node: { props: { onClick: () => void } }) =>
      act(() => {
        node.props.onClick();
      }),
  };
}

describe('shared AmountInput block', () => {
  it('reports valid typed amounts and flags invalid ones', () => {
    const field = renderField(10n);
    field.type('0.00000000025');
    expect(field.value()).toBe('250');

    field.type('abc');
    expect(field.input().props.value).toBe('abc');
    expect(field.value()).toBe('invalid');
    expect(field.text()).toContain('Enter a positive amount.');
    expect(field.input().props['aria-invalid']).toBe(true);
  });

  it('shows XCH by default and accepts comma decimals', () => {
    const field = renderField(100_000_000n);
    expect(field.input().props.value).toBe('0.0001');
    expect(field.text()).toContain('XCH');
    expect(field.text()).not.toContain('Enter in');

    field.type('0,0002');
    expect(field.value()).toBe('200000000');
  });

  it('rejects amounts finer than one mojo', () => {
    const field = renderField(10n);
    field.type('0.0000000000001');
    expect(field.value()).toBe('invalid');
    expect(field.input().props['aria-invalid']).toBe(true);
  });

  it('offers Use max above the reserve and shows the capped value', () => {
    const field = renderField(10n, 50n);
    field.type('0.00000000008');
    expect(field.text()).toContain('Exceeds available reserve.');

    field.click(field.useMax());
    expect(field.value()).toBe('50');
    expect(field.input().props.value).toBe('0.00000000005');
  });

  it('needs explicit confirmation for a soft limit, for the exact amount', () => {
    const field = renderField(10n, null, 100n);
    expect(field.hasWarning()).toBe(false);
    expect(field.blocked()).toBe(false);

    field.type('0.00000000015');
    expect(field.hasWarning()).toBe(true);
    expect(field.text()).toContain('That is a lot.');
    expect(field.blocked()).toBe(true);
    // A soft limit does not make the amount invalid.
    expect(field.input().props['aria-invalid']).toBeUndefined();

    field.confirm();
    expect(field.blocked()).toBe(false);

    // A different amount asks again.
    field.type('0.00000000016');
    expect(field.blocked()).toBe(true);
    field.type('0.00000000005');
    expect(field.hasWarning()).toBe(false);
    expect(field.blocked()).toBe(false);
  });

  it('forgets a confirmation once the warned amount is left', () => {
    const field = renderField(10n, null, 100n);
    field.type('0.00000000015');
    field.confirm();
    expect(field.blocked()).toBe(false);

    // Like Cancel: back to an unwarned amount, then the same high amount again.
    field.type('0.00000000001');
    field.type('0.00000000015');
    expect(field.blocked()).toBe(true);
    expect(field.checkbox().props.checked).toBe(false);
  });

  it('shows the hard reserve limit instead of the soft warning', () => {
    const field = renderField(10n, 200n, 100n);
    field.type('0.0000000003');
    expect(field.text()).toContain('Exceeds available reserve.');
    expect(field.hasWarning()).toBe(false);
  });
});

it('bounds Space Poker stacks and preserves the maximum request when reserves are lower', () => {
  const ref = createRef<GameProposalFormHandle<SpacepokerFactoryParameters>>();
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(
      <HandProposalForm
        ref={ref}
        disabled={false}
        defaultContribution={500n}
        initialValues={null}
        maxPerHandMojos={95n}
        onSubmit={() => {}}
      />,
    );
  });
  const inputs = () => renderer!.root.findAllByType('input');
  const stackField = () => inputs()[1]!;
  const editStack = (value: string) =>
    act(() => stackField().props.onChange({ target: { value } }));
  const editRaise = (value: string) =>
    act(() => inputs()[0]!.props.onChange({ target: { value } }));
  const shallowWarning = () => renderer!.root.findAllByProps({ role: 'status' });
  const getProposal = () => {
    let proposal;
    act(() => {
      proposal = ref.current!.getProposal();
    });
    return proposal;
  };

  expect(stackField().props.value).toBe('50');
  expect(inputs()[0]!.props.value).toBe('0.00000000001');
  expect(renderer!.root.findAllByType('p').map((node) => node.children.join(''))).toContain(
    '9 units · 0.00000000009 XCH per player with current reserves',
  );
  expect(getProposal()).toEqual({ ok: true, parameters: { stackSize: 50n, betUnitMojos: 10n } });

  expect(shallowWarning()).toHaveLength(1);

  editStack('1001');
  expect(stackField().props.value).toBe('50');
  expect(JSON.stringify(renderer!.toJSON())).toContain('Stack size cannot exceed 1,000.');

  const useMax = renderer!.root.find(
    (node) => node.type === 'button' && node.children.includes('Use max'),
  );
  act(() => useMax.props.onClick());
  expect(stackField().props.value).toBe('0');
  expect(getProposal()).toEqual({ ok: true, parameters: { stackSize: 0n, betUnitMojos: 10n } });

  editRaise('0.000000000004');
  editStack('20');
  expect(shallowWarning()).toHaveLength(0);
  editStack('19');
  expect(shallowWarning()).toHaveLength(1);
  expect(getProposal()).toMatchObject({ ok: true });
  editStack('1');
  expect(stackField().props['aria-invalid']).toBe(true);
  expect(getProposal()).toMatchObject({ ok: false, error: expect.stringContaining('ante') });

  editStack('0');
  editRaise('0.000000000048');
  expect(inputs()[0]!.props['aria-invalid']).toBe(true);
  expect(getProposal()).toMatchObject({ ok: false, error: expect.stringContaining('ante') });
  editRaise('0.000000000047');
  expect(shallowWarning()).toHaveLength(1);
  expect(getProposal()).toMatchObject({ ok: true });

  editRaise('0.0000000000001');
  expect(getProposal()).toMatchObject({ ok: false });
  act(() => renderer!.unmount());
});
