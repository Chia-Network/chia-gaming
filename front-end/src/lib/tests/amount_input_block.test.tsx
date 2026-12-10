import React, { createRef, useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { AmountInput } from 'chia-gaming-ui/blocks/amount-input';
import type { GameProposalFormHandle } from '@games/host';
import { HandProposalForm } from '@games/spacepoker/ui/handProposalForm';
import type { SpacepokerFactoryParameters } from '@games/spacepoker/ui/unitSize';

function Harness({ initial, maxMojos }: { initial: bigint; maxMojos: bigint | null }) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <AmountInput label="Stake" valueMojos={value} onChange={setValue} maxMojos={maxMojos} />
      <output>{value.toString()}</output>
    </>
  );
}

function renderField(initial: bigint, maxMojos: bigint | null = null) {
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(React.createElement(Harness, { initial, maxMojos }));
  });
  const root = renderer!.root;
  const input = () => root.find((n) => n.type === 'input');
  return {
    input,
    value: () => root.find((n) => n.type === 'output').children.join(''),
    text: () => JSON.stringify(renderer!.toJSON()),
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
    expect(field.value()).toBe('250');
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
    expect(field.value()).toBe('10');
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
