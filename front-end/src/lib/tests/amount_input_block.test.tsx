import React, { useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { AmountInput } from 'chia-gaming-ui/blocks/amount-input';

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
    unitButton: () =>
      root.find((n) => n.type === 'button' && n.props['aria-label']?.startsWith('Enter in')),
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
    field.type('250');
    expect(field.value()).toBe('250');

    field.type('abc');
    expect(field.value()).toBe('250');
    expect(field.text()).toContain('Enter a positive amount.');
    expect(field.input().props['aria-invalid']).toBe(true);
  });

  it('switches entry to XCH without changing the amount and accepts comma decimals', () => {
    const field = renderField(100_000_000n);
    field.click(field.unitButton());
    expect(field.input().props.value).toBe('0.0001');

    field.type('0,0002');
    expect(field.value()).toBe('200000000');
  });

  it('reports text that becomes valid when the unit switches', () => {
    const field = renderField(10n);
    field.type('1.5');
    expect(field.value()).toBe('10');
    expect(field.text()).toContain('Enter a positive amount.');

    field.click(field.unitButton());
    expect(field.input().props.value).toBe('1.5');
    expect(field.value()).toBe('1500000000000');
    expect(field.input().props['aria-invalid']).toBeUndefined();
  });

  it('offers Use max above the reserve and shows the capped value', () => {
    const field = renderField(10n, 50n);
    field.type('80');
    expect(field.text()).toContain('Exceeds available reserve.');

    field.click(field.useMax());
    expect(field.value()).toBe('50');
    expect(field.input().props.value).toBe('50');
  });
});
