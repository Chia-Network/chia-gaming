import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { ConnectionSetupModal } from '../../components/ConnectionSetupModal';

const fields = {
  balance: { type: 'xch', label: 'Starting balance', default: 1_000_000_000n },
  name: { type: 'string', label: 'Name', default: 'Alice' },
} as const;

describe('connection setup', () => {
  let renderer: ReactTestRenderer;
  beforeEach(() => {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { addEventListener: jest.fn(), removeEventListener: jest.fn(), body: { style: {} } },
    });
  });
  afterEach(() => {
    act(() => renderer.unmount());
    Reflect.deleteProperty(globalThis, 'document');
  });

  function setup() {
    const onConnect = jest.fn();
    const props = { open: true, connecting: false, fields, onConnect };
    act(() => {
      renderer = create(<ConnectionSetupModal {...props} />);
    });
    const inputs = () => renderer.root.findAllByType('input');
    return {
      onConnect,
      inputs,
      button: () => renderer.root.findByType('button'),
      edit: (value: string, index = 0) =>
        act(() => inputs()[index]!.props.onChange({ target: { value } })),
      enter: (nativeEvent = {}) =>
        act(() => inputs()[0]!.props.onKeyDown({ key: 'Enter', nativeEvent })),
      update: (changes: Partial<React.ComponentProps<typeof ConnectionSetupModal>>) =>
        act(() => renderer.update(<ConnectionSetupModal {...props} {...changes} />)),
    };
  }

  it('validates the visible amount and submits mojos and text, including zero', () => {
    const { inputs, button, edit, enter, onConnect, update } = setup();
    expect(inputs().map((input) => input.props.value)).toEqual(['0.001', 'Alice']);
    edit('Bob', 1);
    edit('-1');
    expect(button().props.disabled).toBe(true);
    enter();
    expect(onConnect).not.toHaveBeenCalled();
    edit('0');
    expect(button().props.disabled).toBe(false);
    enter({ isComposing: true });
    expect(onConnect).not.toHaveBeenCalled();
    enter();
    expect(onConnect).toHaveBeenCalledWith({ balance: 0n, name: 'Bob' });
    edit('0.000000000002');
    act(() => button().props.onClick());
    expect(onConnect).toHaveBeenLastCalledWith({ balance: 2n, name: 'Bob' });
    update({ connecting: true });
    expect(inputs().every((input) => input.props.disabled)).toBe(true);
    expect(button().props.disabled).toBe(true);
    enter();
    expect(onConnect).toHaveBeenCalledTimes(2);
  });

  it('resets text and validity together on replacement and reopening', () => {
    const { inputs, button, edit, update, onConnect } = setup();
    edit('-1');
    update({ fields: { ...fields } });
    expect(inputs()[0]!.props.value).toBe('0.001');
    expect(button().props.disabled).toBe(false);
    act(() => button().props.onClick());
    expect(onConnect).toHaveBeenCalledWith({ balance: 1_000_000_000n, name: 'Alice' });
    edit('-1');
    update({ open: false });
    update({ open: true });
    expect(inputs()[0]!.props.value).toBe('0.001');
    expect(button().props.disabled).toBe(false);
  });
});
