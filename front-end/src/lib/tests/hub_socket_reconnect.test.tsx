import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { useHubSocket } from '../../../../hub/hub-frontend/src/useHubSocket';

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = FakeSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  send() {}
  close() {}
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  closeWith(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

type Hub = ReturnType<typeof useHubSocket>;

function mount(): { hub: () => Hub; renderer: ReactTestRenderer } {
  let latest!: Hub;
  function Probe() {
    latest = useHubSocket('https://hub.example/', '00'.repeat(16));
    return null;
  }
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(React.createElement(Probe));
  });
  return { hub: () => latest, renderer };
}

describe('hub frame socket reconnect requests', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    FakeSocket.instances = [];
    Object.assign(globalThis, { WebSocket: FakeSocket });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      },
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'WebSocket');
  });

  it('reconnects at once instead of waiting out the backoff', () => {
    const { hub, renderer } = mount();
    act(() => FakeSocket.instances[0].open());
    act(() => FakeSocket.instances[0].closeWith(1006));
    expect(hub().connectionState).toBe('reconnecting');

    act(() => hub().reconnectNow());
    expect(FakeSocket.instances).toHaveLength(2);
    act(() => renderer.unmount());
  });

  it('never dials back in after another tab took this player', () => {
    const { hub, renderer } = mount();
    act(() => FakeSocket.instances[0].open());
    act(() => FakeSocket.instances[0].closeWith(4001));
    expect(hub().connectionState).toBe('blocked');

    act(() => hub().reconnectNow());
    act(() => {
      jest.advanceTimersByTime(120_000);
    });
    expect(FakeSocket.instances).toHaveLength(1);
    expect(hub().connectionState).toBe('blocked');
    act(() => renderer.unmount());
  });
});
