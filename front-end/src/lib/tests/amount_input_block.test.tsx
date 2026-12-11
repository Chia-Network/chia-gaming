import React, { useState } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import {
  AmountInput,
  useAmountConfirmation,
  type AmountInputProps,
} from 'chia-gaming-ui/blocks/amount-input';
import { Amount, AmountUnitProvider } from 'chia-gaming-ui/blocks/amount-unit';
import type { AmountUnit, AmountUnitLabels } from 'chia-gaming-ui/lib/amount';

/** The app side: one saved unit for every field below it. */
function UnitHost({
  initialUnit = 'mojo',
  onUnitChange,
  labels,
  children,
}: {
  initialUnit?: AmountUnit;
  onUnitChange?: (unit: AmountUnit) => void;
  labels?: AmountUnitLabels;
  children: React.ReactNode;
}) {
  const [unit, setUnit] = useState(initialUnit);
  return (
    <AmountUnitProvider
      unit={unit}
      onUnitChange={(next) => {
        onUnitChange?.(next);
        setUnit(next);
      }}
      labels={labels}
    >
      {children}
    </AmountUnitProvider>
  );
}

function Field({
  name,
  initial,
  maxMojos = null,
  warnAbove,
}: {
  name: string;
  initial: bigint;
  maxMojos?: bigint | null;
  warnAbove?: bigint;
}) {
  const [value, setValue] = useState(initial);
  const confirmation = useAmountConfirmation(
    value,
    warnAbove !== undefined && value > warnAbove ? 'That is a lot.' : null,
  );
  const props: AmountInputProps = {
    label: name,
    valueMojos: value,
    onChange: setValue,
    maxMojos,
    warning: confirmation.warning,
  };
  return (
    <div data-field={name}>
      <AmountInput {...props} />
      <output>{value.toString()}</output>
      <span data-blocked={confirmation.unconfirmed} />
    </div>
  );
}

function render(node: React.ReactElement) {
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(node);
  });
  return renderer!;
}

function fieldApi(renderer: ReactTestRenderer, name = 'Stake') {
  const root = () => renderer.root.find((n) => n.props['data-field'] === name);
  const within = (predicate: (n: ReactTestInstance) => boolean) => root().find(predicate);
  const input = () => within((n) => n.type === 'input' && n.props.inputMode !== undefined);
  return {
    input,
    value: () => within((n) => n.type === 'output').children.join(''),
    text: () => JSON.stringify(renderer.toJSON()),
    blocked: () => within((n) => n.type === 'span').props['data-blocked'] as boolean,
    hasWarning: () => root().findAll((n) => n.props['data-slot'] === 'amount-warning').length > 0,
    unitButton: () => within((n) => n.type === 'button' && n.props['data-slot'] === 'unit-toggle'),
    useMax: () =>
      within(
        (n) =>
          n.type === 'button' &&
          n.findAll((c) => String(c.children[0] ?? '').startsWith('Use max')).length > 0,
      ),
    confirm: () =>
      act(() => {
        within((n) => n.props['data-slot'] === 'checkbox').props.onCheckedChange(true);
      }),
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

function renderField(initial: bigint, maxMojos: bigint | null = null) {
  return fieldApi(
    render(
      <UnitHost>
        <Field name="Stake" initial={initial} maxMojos={maxMojos} />
      </UnitHost>,
    ),
  );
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

  it('starts in the saved unit', () => {
    const field = fieldApi(
      render(
        <UnitHost initialUnit="xch">
          <Field name="Stake" initial={250_000_000n} />
        </UnitHost>,
      ),
    );
    expect(field.input().props.value).toBe('0.00025');
    expect(field.unitButton().children.join('')).toBe('XCH');
  });

  it('saves the unit and converts every other field when one switches', () => {
    const saved: AmountUnit[] = [];
    const renderer = render(
      <UnitHost onUnitChange={(unit) => saved.push(unit)}>
        <Field name="Fee" initial={500_000_000n} />
        <Field name="Stake" initial={1_000n} />
      </UnitHost>,
    );
    const fee = fieldApi(renderer, 'Fee');
    const stake = fieldApi(renderer, 'Stake');

    fee.click(fee.unitButton());
    expect(saved).toEqual(['xch']);
    expect(fee.input().props.value).toBe('0.0005');
    expect(stake.input().props.value).toBe('0.000000001');
    expect(stake.value()).toBe('1000');

    stake.click(stake.unitButton());
    expect(saved).toEqual(['xch', 'mojo']);
    expect(fee.input().props.value).toBe('500000000');
    expect(stake.input().props.value).toBe('1000');
  });

  it('keeps invalid text as typed when another field changes the unit', () => {
    const renderer = render(
      <UnitHost>
        <Field name="Fee" initial={5n} />
        <Field name="Stake" initial={10n} />
      </UnitHost>,
    );
    const fee = fieldApi(renderer, 'Fee');
    const stake = fieldApi(renderer, 'Stake');
    stake.type('1.5');
    fee.click(fee.unitButton());
    expect(stake.input().props.value).toBe('1.5');
    expect(stake.value()).toBe('1500000000000');
  });

  it('needs explicit confirmation for a soft limit, for the exact amount', () => {
    const field = fieldApi(
      render(
        <UnitHost>
          <Field name="Stake" initial={10n} warnAbove={100n} />
        </UnitHost>,
      ),
    );
    expect(field.hasWarning()).toBe(false);
    expect(field.blocked()).toBe(false);

    field.type('150');
    expect(field.hasWarning()).toBe(true);
    expect(field.text()).toContain('That is a lot.');
    expect(field.blocked()).toBe(true);
    // A soft limit does not make the amount invalid.
    expect(field.input().props['aria-invalid']).toBeUndefined();

    field.confirm();
    expect(field.blocked()).toBe(false);

    // A different amount asks again.
    field.type('160');
    expect(field.blocked()).toBe(true);
    field.type('50');
    expect(field.hasWarning()).toBe(false);
    expect(field.blocked()).toBe(false);
  });

  it('shows the hard reserve limit instead of the soft warning', () => {
    const field = fieldApi(
      render(
        <UnitHost>
          <Field name="Stake" initial={10n} maxMojos={200n} warnAbove={100n} />
        </UnitHost>,
      ),
    );
    field.type('300');
    expect(field.text()).toContain('Exceeds available reserve.');
    expect(field.hasWarning()).toBe(false);
  });

  it('names the unit toggle the same way in fields and read-only amounts', () => {
    const renderer = render(
      <UnitHost>
        <Field name="Stake" initial={10n} />
        <Amount mojos={5n} />
      </UnitHost>,
    );
    const toggles = renderer.root.findAll(
      (n) => n.type === 'button' && n.props['data-slot'] === 'unit-toggle',
    );
    expect(toggles).toHaveLength(2);
    for (const toggle of toggles) {
      // A native button: Enter and Space activate it, and it takes focus.
      expect(toggle.props.type).toBe('button');
      expect(toggle.props['aria-label']).toBe('Show amounts in XCH');
      expect(toggle.props['aria-pressed']).toBe(false);
      expect(toggle.children.join('')).toBe('mojos');
    }
  });

  it("switches every amount and field when a read-only amount's unit is clicked", () => {
    const saved: AmountUnit[] = [];
    const renderer = render(
      <UnitHost onUnitChange={(unit) => saved.push(unit)} labels={{ mojo: 'TMojos', xch: 'TXCH' }}>
        <Field name="Fee" initial={500_000_000n} />
        <div data-balance>
          <Amount mojos={1_500n * 1_000_000_000_000n} />
        </div>
      </UnitHost>,
    );
    const fee = fieldApi(renderer, 'Fee');
    const balance = () => renderer.root.find((n) => n.props['data-balance'] === true);
    const balanceToggle = () =>
      balance().find((n) => n.type === 'button' && n.props['data-slot'] === 'unit-toggle');
    const balanceText = () =>
      balance()
        .findAll(
          (n) => typeof n.type === 'string' && n.children.every((c) => typeof c === 'string'),
        )
        .map((n) => n.children.join(''))
        .join(' ');
    expect(balanceText()).toBe('1,500,000,000,000,000 TMojos');

    fee.type('600000000');
    act(() => {
      balanceToggle().props.onClick();
    });
    expect(saved).toEqual(['xch']);
    expect(balanceText()).toBe('1,500 TXCH');
    expect(balanceToggle().props['aria-pressed']).toBe(true);
    // The typed draft converts, keeping the amount.
    expect(fee.input().props.value).toBe('0.0006');
    expect(fee.value()).toBe('600000000');
    expect(fee.unitButton().children.join('')).toBe('TXCH');

    act(() => {
      balanceToggle().props.onClick();
    });
    expect(saved).toEqual(['xch', 'mojo']);
    expect(balanceText()).toBe('1,500,000,000,000,000 TMojos');
    expect(fee.input().props.value).toBe('600000000');
  });

  it('keeps the unit toggle disabled with its field', () => {
    const renderer = render(
      <UnitHost>
        <div data-field="Stake">
          <AmountInput label="Stake" valueMojos={1n} onChange={() => {}} disabled />
        </div>
      </UnitHost>,
    );
    expect(fieldApi(renderer).unitButton().props.disabled).toBe(true);
  });

  it('requires an AmountUnitProvider', () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() =>
        render(<AmountInput label="Stake" valueMojos={1n} onChange={() => {}} />),
      ).toThrow('inside an AmountUnitProvider');
    } finally {
      error.mockRestore();
    }
  });
});
