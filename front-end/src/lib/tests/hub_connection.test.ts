import {
  decode as decodeBencodex,
  encode as encodeBencodex,
  isDictionary,
  type BencodexValue,
} from 'chia-gaming-bencodex';
import type { HubEvent } from '../../services/HubConnection';

// ---------------------------------------------------------------------------
// Mock WebSocket
// ---------------------------------------------------------------------------

type WSHandler = ((ev: any) => void) | null;

function arrayBufferOf(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

const SESSION_ID = '000102030405060708090a0b0c0d0e0f';
const SENDER_ID = 'p_101112131415161718191a1b1c1d1e1f';
const TARGET_ID = 'p_202122232425262728292a2b2c2d2e2f';

function playerBytes(playerId: string): Uint8Array {
  return Uint8Array.from(
    playerId
      .slice(2)
      .match(/../g)!
      .map((pair) => Number.parseInt(pair, 16)),
  );
}

function compactHubMessage(message: Record<string, any>): Record<string, BencodexValue> {
  switch (message.type) {
    case 'relay':
      return { t: 'R', f: message.from, a: message.alias, p: message.payload };
    case 'keepalive':
      return { t: 'K' };
    case 'registered':
      return { t: 'RG', pi: message.player_id };
    case 'advisory_start':
      return Object.fromEntries(
        Object.entries({
          t: 'AS',
          pi: message.peer_id,
          pa: message.peer_alias,
          ma: message.my_amount,
          ta: message.their_amount,
          ct: message.channel_timeout,
          ut: message.unroll_timeout,
        }).filter(([, value]) => value !== undefined),
      ) as Record<string, BencodexValue>;
    case 'delivery_failure':
      return { t: 'DF', to: message.to };
    case 'alias_updated':
      return { t: 'AU', a: message.alias };
    case 'peer_available':
      return { t: 'PA', pi: message.player_id };
    case 'peer_unavailable':
      return { t: 'PU', pi: message.player_id };
    case 'hub_attention':
      return { t: 'HA' };
    case 'closed':
      return { t: 'CD' };
    default:
      throw new Error(`unsupported test hub message: ${String(message.type)}`);
  }
}

function expectCompactFixedWireText(value: unknown): void {
  if (value instanceof Uint8Array || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach(expectCompactFixedWireText);
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    expect(new TextEncoder().encode(key).byteLength).toBeLessThanOrEqual(2);
    if (key === 't') {
      expect(typeof item).toBe('string');
      expect(new TextEncoder().encode(item as string).byteLength).toBeLessThanOrEqual(2);
    }
    expectCompactFixedWireText(item);
  }
}

function toPlainObject(value: BencodexValue): unknown {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return value.map(toPlainObject);
  if (isDictionary(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of value.entries()) {
      out[typeof key === 'string' ? key : new TextDecoder().decode(key as Uint8Array)] =
        toPlainObject(item);
    }
    return out;
  }
  return value;
}

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  static instance: MockWebSocket | null = null;
  static autoOpen = true;

  url: string;
  readyState = MockWebSocket.CONNECTING;
  binaryType: string = 'blob';
  onopen: WSHandler = null;
  onmessage: WSHandler = null;
  onerror: WSHandler = null;
  onclose: WSHandler = null;
  sentJson: unknown[] = [];
  sentControl: unknown[] = [];
  sentFrames: Uint8Array[] = [];
  closed = false;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instance = this;
    if (MockWebSocket.autoOpen) {
      queueMicrotask(() => {
        if (this.closed) return;
        this.readyState = MockWebSocket.OPEN;
        this.onopen?.({ type: 'open' });
      });
    }
  }

  send(data: string | Uint8Array | ArrayBuffer) {
    if (typeof data === 'string') {
      this.sentJson.push(JSON.parse(data));
    } else if (data instanceof Uint8Array) {
      this.sentFrames.push(data.slice());
      this.sentControl.push(toPlainObject(decodeBencodex(data) as BencodexValue));
    } else if (data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(data);
      this.sentFrames.push(bytes.slice());
      this.sentControl.push(toPlainObject(decodeBencodex(bytes) as BencodexValue));
    }
  }

  close() {
    this.closed = true;
    this.readyState = MockWebSocket.CLOSED;
  }

  _fire(data: unknown) {
    const bytes = encodeBencodex(compactHubMessage(data as Record<string, any>));
    this.onmessage?.({ data: arrayBufferOf(bytes) });
  }

  _fireWire(data: BencodexValue) {
    const bytes = encodeBencodex(data);
    this.onmessage?.({ data: arrayBufferOf(bytes) });
  }

  _fireRelay(fromId: string, payload: Uint8Array, fromAlias = 'Alice') {
    this._fire({
      type: 'relay',
      from: playerBytes(fromId),
      alias: fromAlias,
      payload,
    });
  }

  _fireError() {
    this.onerror?.({ type: 'error' });
  }

  _fireClose() {
    this.closed = true;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ type: 'close' });
  }
}

const originalWebSocketDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

import { HubConnection } from '../../services/HubConnection';
import type { HubPresence } from '../hubPresence';

let hubDisconnectCount = 0;
let expectedHubDisconnects = 0;
const activeConnections = new Set<HubConnection>();

beforeAll(() => {
  Object.defineProperty(globalThis, 'WebSocket', {
    configurable: true,
    writable: true,
    value: MockWebSocket,
  });
});

afterAll(() => {
  if (originalWebSocketDescriptor) {
    Object.defineProperty(globalThis, 'WebSocket', originalWebSocketDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, 'WebSocket');
  }
});

function makeObserver(presence?: HubPresence) {
  const emit = jest.fn((event: HubEvent) => {
    if (event.type === 'disconnected') hubDisconnectCount++;
  });
  return {
    emit,
    getPresence: jest.fn(() => presence ?? { busy: false }),
    events: (type: HubEvent['type']) =>
      emit.mock.calls.map(([event]) => event).filter((event) => event.type === type),
  };
}

function makeConnection(
  hubUrl: string,
  sessionId: string,
  observer: ReturnType<typeof makeObserver>,
): HubConnection {
  const conn = new HubConnection(
    hubUrl,
    sessionId === 's1' ? SESSION_ID : sessionId,
    observer.emit,
    observer.getPresence,
  );
  activeConnections.add(conn);
  return conn;
}

beforeEach(() => {
  hubDisconnectCount = 0;
  expectedHubDisconnects = 0;
  MockWebSocket.instance = null;
  MockWebSocket.autoOpen = true;
});

afterEach(() => {
  expect(hubDisconnectCount).toBe(expectedHubDisconnects);
  for (const conn of activeConnections) {
    conn.forceDisconnect();
  }
  activeConnections.clear();
});

// ---------------------------------------------------------------------------
// Connection setup
// ---------------------------------------------------------------------------

describe('connection setup', () => {
  it.each(['https://example.org/hubs/beta', 'https://example.org/hubs/beta/'])(
    'preserves the hub directory for %s',
    async (url) => {
      makeConnection(url, 's1', makeObserver());
      await Promise.resolve();
      expect(MockWebSocket.instance!.url).toBe('wss://example.org/hubs/beta/ws/game');
    },
  );

  it('sends identify with busy=false over ws on open', async () => {
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    const ws = MockWebSocket.instance!;
    expect(ws.url).toBe('ws://t/ws/game');
    expect(ws.sentControl).toEqual([
      {
        t: 'I',
        si: Uint8Array.from({ length: 16 }, (_, index) => index),
        b: false,
      },
    ]);
    const ascii = new TextEncoder();
    expect(ws.sentFrames[0]).toEqual(
      concatBytes(
        ascii.encode('du1:bfu2:si16:'),
        Uint8Array.from({ length: 16 }, (_, index) => index),
        ascii.encode('u1:tu1:Ie'),
      ),
    );
  });

  it('sends identify with busy=true and reasons from getPresence over ws on open', async () => {
    const cb = makeObserver({ busy: true, reasons: ['in-session', 'wallet-disconnected'] });
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    const ws = MockWebSocket.instance!;
    expect(ws.sentControl).toEqual([
      {
        t: 'I',
        si: Uint8Array.from({ length: 16 }, (_, index) => index),
        b: true,
        br: ['in-session', 'wallet-disconnected'],
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Event routing
// ---------------------------------------------------------------------------

describe('event routing', () => {
  it('routes advisory_start to onAdvisoryStart', async () => {
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    MockWebSocket.instance!._fire({
      type: 'advisory_start',
      peer_id: playerBytes(SENDER_ID),
      peer_alias: 'Bob',
      my_amount: 100n,
      their_amount: 100n,
    });
    expect(cb.emit).toHaveBeenCalledWith({
      type: 'advisory-start',
      params: {
        peer_id: SENDER_ID,
        peer_alias: 'Bob',
        my_amount: '100',
        their_amount: '100',
        channel_timeout: undefined,
        unroll_timeout: undefined,
      },
    });
  });

  it('routes registered to onRegistered', async () => {
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    MockWebSocket.instance!._fire({ type: 'registered', player_id: playerBytes(SENDER_ID) });
    expect(cb.emit).toHaveBeenCalledWith({ type: 'registered', playerId: SENDER_ID });
  });

  it('routes delivery_failure to onDeliveryFailure', async () => {
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    MockWebSocket.instance!._fire({ type: 'delivery_failure', to: playerBytes(TARGET_ID) });
    expect(cb.emit).toHaveBeenCalledWith({ type: 'delivery-failure', to: TARGET_ID });
  });

  it('routes alias and peer availability updates independently of registration', async () => {
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    MockWebSocket.instance!._fire({ type: 'alias_updated', alias: 'Alice' });
    MockWebSocket.instance!._fire({
      type: 'peer_available',
      player_id: playerBytes(TARGET_ID),
    });
    expect(cb.emit).toHaveBeenCalledWith({ type: 'alias-updated', alias: 'Alice' });
    expect(cb.emit).toHaveBeenCalledWith({ type: 'peer-available', playerId: TARGET_ID });
    MockWebSocket.instance!._fire({
      type: 'peer_unavailable',
      player_id: playerBytes(TARGET_ID),
    });
    expect(cb.emit).toHaveBeenCalledWith({ type: 'peer-unavailable', playerId: TARGET_ID });
  });

  it('routes hub_attention and closed while accepting keepalive', async () => {
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    MockWebSocket.instance!._fire({ type: 'hub_attention' });
    MockWebSocket.instance!._fire({ type: 'closed' });
    MockWebSocket.instance!._fire({ type: 'keepalive' });
    expect(cb.events('attention')).toHaveLength(1);
    expect(cb.events('closed')).toHaveLength(1);
    expect(cb.events('activity')).toHaveLength(3);
    expect(cb.events('keepalive')).toHaveLength(1);
  });

  it('rejects old verbose discriminator and tags', async () => {
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    MockWebSocket.instance!._fireWire({
      type: 'registered',
      player_id: playerBytes(SENDER_ID),
    });
    MockWebSocket.instance!._fireWire({ t: 'registered', pi: playerBytes(SENDER_ID) });
    expect(cb.events('registered')).toHaveLength(0);
  });

  it('rejects malformed fixed-width ids and non-integer advisory amounts', async () => {
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    MockWebSocket.instance!._fire({ type: 'registered', player_id: new Uint8Array(15) });
    MockWebSocket.instance!._fire({
      type: 'advisory_start',
      peer_id: playerBytes(SENDER_ID),
      peer_alias: 'Bob',
      my_amount: '100',
      their_amount: 100n,
    });
    expect(cb.events('registered')).toHaveLength(0);
    expect(cb.events('advisory-start')).toHaveLength(0);
  });

  it('fires onHubDisconnected on ws error', async () => {
    expectedHubDisconnects = 1;
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    MockWebSocket.instance!._fireError();
    expect(cb.emit).toHaveBeenCalledWith({ type: 'disconnected' });
  });

  it('fires onHubReconnected on ws reopen after error', async () => {
    expectedHubDisconnects = 1;
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    MockWebSocket.instance!._fireError();
    MockWebSocket.instance!.onopen?.({ type: 'open' });
    expect(cb.emit).toHaveBeenCalledWith({ type: 'reconnected' });
  });
});

// ---------------------------------------------------------------------------
// Binary message relay
// ---------------------------------------------------------------------------

describe('binary message relay', () => {
  it('dispatches binary peer messages to onPeerMessage', async () => {
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    const payload = new TextEncoder().encode('hello');
    MockWebSocket.instance!._fireRelay(SENDER_ID, payload);
    expect(cb.emit).toHaveBeenCalledWith({
      type: 'peer-message',
      fromId: SENDER_ID,
      fromAlias: 'Alice',
      payload: payload,
    });
  });

  it('keeps bencodex peer payloads opaque', async () => {
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    const appMessage = {
      type: 'session_proposal',
      proposer_amount: '500',
      responder_amount: '500',
    };
    const payload = encodeBencodex(appMessage);
    MockWebSocket.instance!._fireRelay(SENDER_ID, payload);
    expect(cb.emit).toHaveBeenCalledWith({
      type: 'peer-message',
      fromId: SENDER_ID,
      fromAlias: 'Alice',
      payload: payload,
    });
  });

  it('does not decode semantic fields from relay payloads', async () => {
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    const appMessage = {
      type: 'session_proposal',
      proposer_amount: '500',
      responder_amount: '500',
      network: 'testnet',
    };
    const payload = encodeBencodex(appMessage);
    MockWebSocket.instance!._fireRelay(SENDER_ID, payload);
    expect(cb.emit).toHaveBeenCalledWith({
      type: 'peer-message',
      fromId: SENDER_ID,
      fromAlias: 'Alice',
      payload: payload,
    });
  });

  it('passes distinct alias from binary frame header', async () => {
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    const payload = new TextEncoder().encode('data');
    MockWebSocket.instance!._fireRelay(SENDER_ID, payload, 'Bob');
    expect(cb.emit).toHaveBeenCalledWith({
      type: 'peer-message',
      fromId: SENDER_ID,
      fromAlias: 'Bob',
      payload: payload,
    });
  });

  it('accepts the byte-exact compact hub-to-player relay vector', async () => {
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();

    const ascii = new TextEncoder();
    const payload = ascii.encode('hello');
    const frame = concatBytes(
      ascii.encode('du1:au3:Bobu1:f16:'),
      playerBytes(SENDER_ID),
      ascii.encode('u1:p5:hellou1:tu1:Re'),
    );
    MockWebSocket.instance!._fireWire(decodeBencodex(frame));
    expect(cb.emit).toHaveBeenCalledWith({
      type: 'peer-message',
      fromId: SENDER_ID,
      fromAlias: 'Bob',
      payload: payload,
    });
    expect(encodeBencodex(decodeBencodex(frame))).toEqual(frame);
  });
});

// ---------------------------------------------------------------------------
// Outbound message format
// ---------------------------------------------------------------------------

describe('outbound message format', () => {
  it('sendToPeer returns false when ws is not open', async () => {
    const cb = makeObserver();
    const conn = makeConnection('http://t', 's1', cb);
    await Promise.resolve();
    const ws = MockWebSocket.instance!;
    ws.readyState = MockWebSocket.CONNECTING;

    const payload = new TextEncoder().encode('payload');
    expect(conn.sendToPeer(TARGET_ID, payload)).toBe(false);
    expect(ws.sentControl).toHaveLength(1);
  });

  it('sendToPeer posts a relay dictionary with a binary target and payload', async () => {
    const cb = makeObserver();
    const conn = makeConnection('http://t', 's1', cb);
    await Promise.resolve();
    const ws = MockWebSocket.instance!;
    ws.sentControl = [];

    const payload = new TextEncoder().encode('payload');
    expect(conn.sendToPeer(TARGET_ID, payload)).toBe(true);
    expect(ws.sentControl).toEqual([{ t: 'R', to: playerBytes(TARGET_ID), p: payload }]);
  });

  it('sends already-framed semantic bytes without interpretation', async () => {
    const cb = makeObserver();
    const conn = makeConnection('http://t', 's1', cb);
    await Promise.resolve();
    const ws = MockWebSocket.instance!;
    ws.sentControl = [];

    const payloadBytes = encodeBencodex({
      type: 'session_proposal',
      proposer_amount: '100',
      responder_amount: '100',
    });
    conn.sendToPeer(TARGET_ID, payloadBytes);
    expect(ws.sentControl).toHaveLength(1);

    const relay = ws.sentControl[0] as {
      t: string;
      to: Uint8Array;
      p: Uint8Array;
    };
    expect(relay.t).toBe('R');
    expect(relay.to).toEqual(playerBytes(TARGET_ID));
    expect(relay.p).toEqual(payloadBytes);
    const parsed = toPlainObject(decodeBencodex(relay.p) as BencodexValue);
    expect(parsed).toEqual({
      type: 'session_proposal',
      proposer_amount: '100',
      responder_amount: '100',
    });
  });
});

// ---------------------------------------------------------------------------
// forceDisconnect lifecycle
// ---------------------------------------------------------------------------

describe('forceDisconnect lifecycle', () => {
  it('forceDisconnect closes underlying ws', async () => {
    const cb = makeObserver();
    const conn = makeConnection('http://t', 's1', cb);
    await Promise.resolve();
    conn.forceDisconnect();
    expect(MockWebSocket.instance!.closed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// setBusy
// ---------------------------------------------------------------------------

describe('setBusy', () => {
  it('sends set_busy with busy=false', async () => {
    const cb = makeObserver();
    const conn = makeConnection('http://t', 's1', cb);
    await Promise.resolve();
    const ws = MockWebSocket.instance!;
    ws.sentControl = [];
    conn.setBusy({ busy: false });
    expect(ws.sentControl).toEqual([{ t: 'SB', b: false }]);
  });

  it('sends set_busy with busy=true and its reasons', async () => {
    const cb = makeObserver();
    const conn = makeConnection('http://t', 's1', cb);
    await Promise.resolve();
    const ws = MockWebSocket.instance!;
    ws.sentControl = [];
    conn.setBusy({ busy: true, reasons: ['starting'] });
    expect(ws.sentControl).toEqual([{ t: 'SB', b: true, br: ['starting'] }]);
  });

  it('sends compact keepalive on the interval', async () => {
    jest.useFakeTimers();
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();
    const ws = MockWebSocket.instance!;
    ws.sentControl = [];

    jest.advanceTimersByTime(15_000);
    expect(ws.sentControl.slice(-1)).toEqual([{ t: 'K' }]);
    jest.useRealTimers();
  });

  it('resends presence on the keepalive tick when it drifted', async () => {
    // Keep the mock socket's open microtask real so the connection is open
    // (and has sent identify) before the test sets up drift.
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    const cb = makeObserver();
    const conn = makeConnection('http://t', 's1', cb);
    await Promise.resolve();
    const ws = MockWebSocket.instance!;
    // The last explicit report said busy, but the app has since become free
    // without reporting it.
    conn.setBusy({ busy: true, reasons: ['starting'] });
    ws.sentControl = [];

    jest.advanceTimersByTime(15_000);
    expect(ws.sentControl).toEqual([{ t: 'SB', b: false }, { t: 'K' }]);
    jest.useRealTimers();
  });

  it('resends presence when only the busy reasons drifted', async () => {
    // Keep the mock socket's open microtask real so the connection is open
    // (and has sent identify) before the test sets up drift.
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    const cb = makeObserver();
    (cb.getPresence as jest.Mock).mockReturnValue({ busy: true, reasons: ['in-session'] });
    const conn = makeConnection('http://t', 's1', cb);
    await Promise.resolve();
    const ws = MockWebSocket.instance!;
    conn.setBusy({ busy: true, reasons: ['starting'] });
    ws.sentControl = [];

    jest.advanceTimersByTime(15_000);
    expect(ws.sentControl).toEqual([{ t: 'SB', b: true, br: ['in-session'] }, { t: 'K' }]);
    jest.useRealTimers();
  });

  it('does not resend unchanged presence on the keepalive tick', async () => {
    // Keep the mock socket's open microtask real so the connection is open
    // (and has sent identify) before the test sets up drift.
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    const cb = makeObserver();
    (cb.getPresence as jest.Mock).mockReturnValue({ busy: true, reasons: ['in-session'] });
    const conn = makeConnection('http://t', 's1', cb);
    await Promise.resolve();
    const ws = MockWebSocket.instance!;
    conn.setBusy({ busy: true, reasons: ['in-session'] });
    ws.sentControl = [];

    jest.advanceTimersByTime(15_000);
    expect(ws.sentControl).toEqual([{ t: 'K' }]);
    jest.useRealTimers();
  });

  it('still sends keepalive when reading presence fails', async () => {
    // Keep the mock socket's open microtask real so the connection is open
    // (and has sent identify) before the test sets up drift.
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();
    const ws = MockWebSocket.instance!;
    ws.sentControl = [];
    (cb.getPresence as jest.Mock).mockImplementation(() => {
      throw new Error('storage unavailable');
    });

    jest.advanceTimersByTime(15_000);
    expect(ws.sentControl).toEqual([{ t: 'K' }]);
    jest.useRealTimers();
  });

  it('uses getPresence for identify on reconnect', async () => {
    jest.useFakeTimers();
    const cb = makeObserver();
    (cb.getPresence as jest.Mock).mockReturnValue({ busy: true, reasons: ['restoring'] });
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();
    expectedHubDisconnects = 1;

    const ws1 = MockWebSocket.instance!;
    ws1._fireClose();
    // First reconnect delay is 5000ms ± 25% jitter.
    jest.advanceTimersByTime(7500);
    await Promise.resolve();

    const ws2 = MockWebSocket.instance!;
    expect(ws2).not.toBe(ws1);
    const identifyMsg = ws2.sentControl.find((m: any) => m.t === 'I') as any;
    expect(identifyMsg).toBeDefined();
    expect(identifyMsg.b).toBe(true);
    expect(identifyMsg.br).toEqual(['restoring']);
    jest.useRealTimers();
  });

  it('does not include an alias in identify on reconnect', async () => {
    jest.useFakeTimers();
    const cb = makeObserver();
    (cb.getPresence as jest.Mock).mockReturnValue({ busy: true, reasons: ['in-session'] });
    makeConnection('http://t', 's1', cb);
    await Promise.resolve();
    expectedHubDisconnects = 1;

    const ws1 = MockWebSocket.instance!;
    ws1._fireClose();
    jest.advanceTimersByTime(7500);
    await Promise.resolve();

    const ws2 = MockWebSocket.instance!;
    expect(ws2).not.toBe(ws1);
    const identifyMsg = ws2.sentControl.find((m: any) => m.t === 'I') as any;
    expect(identifyMsg).toMatchObject({
      t: 'I',
      si: Uint8Array.from({ length: 16 }, (_, index) => index),
      b: true,
    });
    expect(identifyMsg).not.toHaveProperty('a');
    jest.useRealTimers();
  });
});

// ---------------------------------------------------------------------------
// close
// ---------------------------------------------------------------------------

describe('close', () => {
  it('sends close without session_id', async () => {
    const cb = makeObserver();
    const conn = makeConnection('http://t', 's1', cb);
    await Promise.resolve();
    const ws = MockWebSocket.instance!;
    ws.sentControl = [];

    conn.close();

    expect(ws.sentControl).toEqual([{ t: 'C' }]);
  });
});

// ---------------------------------------------------------------------------
// Retry budget
// ---------------------------------------------------------------------------

describe('retry budget', () => {
  it('MAX_RECONNECT_ATTEMPTS is a positive number', () => {
    expect(HubConnection.MAX_RECONNECT_ATTEMPTS).toBeGreaterThan(0);
  });
});

describe('first connection fail-fast', () => {
  beforeEach(() => {
    // Fake timers flush queued microtasks when advancing retries. Keep each
    // socket connecting until the test explicitly opens or refuses it.
    MockWebSocket.autoOpen = false;
  });

  function makeFailFastConnection(
    observer: ReturnType<typeof makeObserver>,
    options: { newHub?: boolean } = {},
  ): HubConnection {
    const conn = new HubConnection('http://t', SESSION_ID, observer.emit, observer.getPresence, {
      failFastFirstConnect: true,
      ...options,
    });
    activeConnections.add(conn);
    return conn;
  }
  // Fail the newest socket as a refused or unresolvable host does.
  const refuse = () => MockWebSocket.instance!._fireClose();
  const open = () => {
    const ws = MockWebSocket.instance!;
    ws.readyState = MockWebSocket.OPEN;
    ws.onopen?.({ type: 'open' });
  };

  afterEach(() => {
    jest.useRealTimers();
  });

  it('gives up 10 seconds after an unreachable hub keeps refusing', () => {
    jest.useFakeTimers();
    expectedHubDisconnects = 1;
    const cb = makeObserver();
    makeFailFastConnection(cb);
    refuse();
    // First retry is 5000ms ± 25% jitter.
    jest.advanceTimersByTime(7500);
    refuse();
    expect(cb.events('closed')).toHaveLength(0);

    // The final attempt lands on the 10 second deadline.
    jest.advanceTimersByTime(2500);
    const last = MockWebSocket.instance!;
    refuse();
    expect(cb.events('closed')).toHaveLength(1);

    jest.advanceTimersByTime(120_000);
    expect(MockWebSocket.instance).toBe(last);
    expect(cb.events('closed')).toHaveLength(1);
  });

  it('gives up after 30 seconds when the hub never answers the connection', () => {
    jest.useFakeTimers();
    const cb = makeObserver();
    makeFailFastConnection(cb);

    jest.advanceTimersByTime(29_999);
    expect(cb.events('closed')).toHaveLength(0);
    jest.advanceTimersByTime(1);
    expect(cb.events('closed')).toHaveLength(1);
  });

  it('closes a still-connecting retry when it gives up, and ignores its late open', () => {
    jest.useFakeTimers();
    expectedHubDisconnects = 1;
    const cb = makeObserver();
    makeFailFastConnection(cb);
    refuse();
    jest.advanceTimersByTime(7500);
    // The retry hangs: it neither opens nor fails.
    const retry = MockWebSocket.instance!;
    expect(retry.readyState).toBe(MockWebSocket.CONNECTING);
    const close = jest.spyOn(retry, 'close');

    jest.advanceTimersByTime(22_500);
    expect(cb.events('closed')).toHaveLength(1);
    expect(close).toHaveBeenCalled();

    retry.readyState = MockWebSocket.OPEN;
    retry.onopen?.({ type: 'open' });
    expect(retry.sentControl).toEqual([]);
    expect(cb.events('reconnected')).toHaveLength(0);
  });

  it('gives up after 30 seconds when the socket opens but the hub never registers', () => {
    jest.useFakeTimers();
    const cb = makeObserver();
    makeFailFastConnection(cb);
    open();

    jest.advanceTimersByTime(30_000);
    expect(cb.events('closed')).toHaveLength(1);
  });

  it('keeps the normal retry budget once the hub has registered', () => {
    jest.useFakeTimers();
    expectedHubDisconnects = 1;
    const cb = makeObserver();
    makeFailFastConnection(cb);
    open();
    MockWebSocket.instance!._fire({ type: 'registered', player_id: playerBytes(SENDER_ID) });

    jest.advanceTimersByTime(30_000);
    const first = MockWebSocket.instance!;
    first._fireClose();
    jest.advanceTimersByTime(7500);
    expect(MockWebSocket.instance).not.toBe(first);
    expect(cb.events('closed')).toHaveLength(0);
  });

  it('gives up after 3 seconds when a never-registered hub keeps refusing', () => {
    jest.useFakeTimers();
    expectedHubDisconnects = 1;
    const cb = makeObserver();
    makeFailFastConnection(cb, { newHub: true });
    refuse();
    // The only retry lands on the 3 second deadline.
    jest.advanceTimersByTime(2999);
    expect(cb.events('closed')).toHaveLength(0);
    jest.advanceTimersByTime(1);
    refuse();
    expect(cb.events('closed')).toHaveLength(1);
  });

  it('gives up after 5 seconds when a never-registered hub does not answer', () => {
    jest.useFakeTimers();
    const cb = makeObserver();
    makeFailFastConnection(cb, { newHub: true });
    open();

    jest.advanceTimersByTime(4999);
    expect(cb.events('closed')).toHaveLength(0);
    jest.advanceTimersByTime(1);
    expect(cb.events('closed')).toHaveLength(1);
  });

  it('keeps retrying an unreachable hub when fail-fast is not requested', () => {
    jest.useFakeTimers();
    expectedHubDisconnects = 1;
    const cb = makeObserver();
    makeConnection('http://t', 's1', cb);
    refuse();
    jest.advanceTimersByTime(7500);
    refuse();
    jest.advanceTimersByTime(15_000);
    refuse();
    expect(cb.events('closed')).toHaveLength(0);
  });
});

describe('compact wire invariant', () => {
  it('keeps every fixed game-wire key and tag within two UTF-8 bytes', () => {
    const id = playerBytes(SENDER_ID);
    const frames = [
      { t: 'I', si: new Uint8Array(16), b: false },
      { t: 'SB', b: true },
      { t: 'R', to: id, p: new Uint8Array([1]) },
      { t: 'C' },
      { t: 'K' },
      compactHubMessage({ type: 'relay', from: id, alias: 'Alias', payload: new Uint8Array([1]) }),
      compactHubMessage({ type: 'registered', player_id: id }),
      compactHubMessage({
        type: 'advisory_start',
        peer_id: id,
        peer_alias: 'Alias',
        my_amount: 1n,
        their_amount: 2n,
        channel_timeout: 3n,
        unroll_timeout: 4n,
      }),
      compactHubMessage({ type: 'delivery_failure', to: id }),
      compactHubMessage({ type: 'alias_updated', alias: 'Alias' }),
      compactHubMessage({ type: 'peer_available', player_id: id }),
      compactHubMessage({ type: 'peer_unavailable', player_id: id }),
      compactHubMessage({ type: 'hub_attention' }),
      compactHubMessage({ type: 'closed' }),
      compactHubMessage({ type: 'keepalive' }),
    ];
    frames.forEach(expectCompactFixedWireText);
  });
});
