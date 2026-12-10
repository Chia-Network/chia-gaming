import {
  decode as decodeBencodex,
  encode as encodeBencodex,
  getBytes,
  getInteger,
  getText,
  isDictionary,
  type BencodexKey,
  type BencodexValue,
} from 'chia-gaming-bencodex';
import protocolConstants from 'chia-gaming-protocol-constants';
import type { BusyReason, HubPresence } from '../lib/hubPresence';
import { log } from './log';

export interface AdvisoryStartParams {
  peer_id: string;
  peer_alias: string;
  my_amount: string;
  their_amount: string;
  channel_timeout?: string;
  unroll_timeout?: string;
}

export type HubEvent =
  | { type: 'advisory-start'; params: AdvisoryStartParams }
  | { type: 'peer-message'; fromId: string; fromAlias: string; payload: Uint8Array }
  | { type: 'delivery-failure'; to: string }
  | { type: 'registered' | 'peer-available' | 'peer-unavailable'; playerId: string }
  | { type: 'alias-updated'; alias: string }
  | { type: 'closed' | 'attention' | 'disconnected' | 'reconnected' | 'activity' | 'keepalive' };
export type PeerCarrier = Pick<HubConnection, 'sendToPeer'>;

type HubEnvelope =
  | {
      type: 'advisory_start';
      peer_id: string;
      peer_alias: string;
      my_amount: string;
      their_amount: string;
      channel_timeout?: string;
      unroll_timeout?: string;
    }
  | { type: 'registered'; player_id: string }
  | { type: 'delivery_failure'; to: string }
  | { type: 'alias_updated'; alias: string }
  | { type: 'peer_available'; player_id: string }
  | { type: 'peer_unavailable'; player_id: string }
  | { type: 'relay'; from: string; alias: string; payload: Uint8Array }
  | { type: 'hub_attention' }
  | { type: 'closed' }
  | { type: 'keepalive' };

type HubOutboundEnvelope =
  | { type: 'identify'; session_id: Uint8Array; busy: boolean; reasons?: readonly BusyReason[] }
  | { type: 'set_busy'; busy: boolean; reasons?: readonly BusyReason[] }
  | { type: 'relay'; to: Uint8Array; payload: Uint8Array }
  | { type: 'close' }
  | { type: 'keepalive' };

const WIRE_ID_BYTES = 16;
const MAX_ALIAS_BYTES = protocolConstants.aliasBytes.max;

function requireBytes(
  map: Map<BencodexKey, BencodexValue>,
  key: string,
  length?: number,
): Uint8Array {
  const value = getBytes(map, key);
  if (!value || (length !== undefined && value.byteLength !== length)) {
    throw new Error(
      length === undefined
        ? `missing byte string field: ${key}`
        : `${key} must be exactly ${length} bytes`,
    );
  }
  return value;
}

function requireInteger(map: Map<BencodexKey, BencodexValue>, key: string): bigint {
  const value = getInteger(map, key);
  if (value === undefined) throw new Error(`missing integer field: ${key}`);
  return value;
}

function optionalInteger(map: Map<BencodexKey, BencodexValue>, key: string): bigint | undefined {
  if (!map.has(key)) return undefined;
  const value = getInteger(map, key);
  if (value === undefined) throw new Error(`invalid integer field: ${key}`);
  return value;
}

function requireText(map: Map<BencodexKey, BencodexValue>, key: string): string {
  const value = map.get(key);
  if (typeof value !== 'string') throw new Error(`missing text field: ${key}`);
  return value;
}

function playerIdFromWire(bytes: Uint8Array): string {
  if (bytes.byteLength !== WIRE_ID_BYTES) throw new Error('invalid player id length');
  return `p_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function playerIdToWire(playerId: string): Uint8Array {
  if (!/^p_[0-9a-f]{32}$/.test(playerId)) throw new Error(`invalid player id: ${playerId}`);
  return Uint8Array.from(
    playerId
      .slice(2)
      .match(/../g)!
      .map((pair) => Number.parseInt(pair, 16)),
  );
}

function sessionIdToWire(sessionId: string): Uint8Array {
  if (!/^[0-9a-f]{32}$/.test(sessionId)) throw new Error(`invalid hub session id: ${sessionId}`);
  return Uint8Array.from(sessionId.match(/../g)!.map((pair) => Number.parseInt(pair, 16)));
}

function requireAlias(map: Map<BencodexKey, BencodexValue>, key: string): string {
  const alias = requireText(map, key);
  if (!alias || new TextEncoder().encode(alias).byteLength > MAX_ALIAS_BYTES) {
    throw new Error(`invalid alias field: ${key}`);
  }
  return alias;
}

function busyReasonFields(message: {
  busy: boolean;
  reasons?: readonly BusyReason[];
}): Record<string, BencodexValue> {
  // `br` only ever accompanies a busy report. An older hub ignores it and the
  // availability bit `b` still applies.
  if (!message.busy || !message.reasons || message.reasons.length === 0) return {};
  return { br: [...message.reasons] };
}

function encodeGameEnvelope(message: HubOutboundEnvelope): Uint8Array<ArrayBuffer> {
  switch (message.type) {
    case 'identify':
      return encodeBencodex({
        t: 'I',
        si: message.session_id,
        b: message.busy,
        ...busyReasonFields(message),
      });
    case 'set_busy':
      return encodeBencodex({ t: 'SB', b: message.busy, ...busyReasonFields(message) });
    case 'relay':
      return encodeBencodex({ t: 'R', to: message.to, p: message.payload });
    case 'close':
      return encodeBencodex({ t: 'C' });
    case 'keepalive':
      return encodeBencodex({ t: 'K' });
  }
}

function decodeGameEnvelope(input: ArrayBuffer): HubEnvelope | null {
  const decoded = decodeBencodex(input);
  if (!isDictionary(decoded)) return null;
  const tag = getText(decoded, 't');
  if (!tag) return null;
  switch (tag) {
    case 'AS':
      return {
        type: 'advisory_start',
        peer_id: playerIdFromWire(requireBytes(decoded, 'pi', WIRE_ID_BYTES)),
        peer_alias: requireAlias(decoded, 'pa'),
        my_amount: requireInteger(decoded, 'ma').toString(),
        their_amount: requireInteger(decoded, 'ta').toString(),
        channel_timeout: optionalInteger(decoded, 'ct')?.toString(),
        unroll_timeout: optionalInteger(decoded, 'ut')?.toString(),
      };
    case 'RG':
      return {
        type: 'registered',
        player_id: playerIdFromWire(requireBytes(decoded, 'pi', WIRE_ID_BYTES)),
      };
    case 'DF':
      return {
        type: 'delivery_failure',
        to: playerIdFromWire(requireBytes(decoded, 'to', WIRE_ID_BYTES)),
      };
    case 'AU':
      return { type: 'alias_updated', alias: requireAlias(decoded, 'a') };
    case 'PA':
      return {
        type: 'peer_available',
        player_id: playerIdFromWire(requireBytes(decoded, 'pi', WIRE_ID_BYTES)),
      };
    case 'PU':
      return {
        type: 'peer_unavailable',
        player_id: playerIdFromWire(requireBytes(decoded, 'pi', WIRE_ID_BYTES)),
      };
    case 'R':
      return {
        type: 'relay',
        from: playerIdFromWire(requireBytes(decoded, 'f', WIRE_ID_BYTES)),
        alias: requireAlias(decoded, 'a'),
        payload: requireBytes(decoded, 'p'),
      };
    case 'HA':
      return { type: 'hub_attention' };
    case 'CD':
      return { type: 'closed' };
    case 'K':
      return { type: 'keepalive' };
    default:
      return null;
  }
}

function samePresence(a: HubPresence, b: HubPresence): boolean {
  if (!a.busy || !b.busy) return a.busy === b.busy;
  return (
    a.reasons.length === b.reasons.length &&
    a.reasons.every((reason, index) => reason === b.reasons[index])
  );
}

export class HubConnection {
  private hubUrl: string;
  private sessionId: string;
  private ws: WebSocket | null = null;
  // The attempt still opening; `ws` is only assigned once it has opened.
  private connectingWs: WebSocket | null = null;
  private closed = false;
  private wasDisconnected = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  // Monotonic backoff: stay out of Firefox's failure queue during cutovers.
  private static readonly RECONNECT_DELAYS = [5000, 10000, 20000, 30000, 60000];
  // Firefox can delay WebSocket opens for many seconds
  // after failures; aborting early makes the next attempt slower.
  private static readonly CONNECT_TIMEOUT_MS = 30_000;
  static readonly MAX_RECONNECT_ATTEMPTS = 18;
  // Fail-fast limits for a hub that has never registered this connection: one
  // that cannot be reached at all, and one that is reached but stays silent.
  static readonly FIRST_CONNECT_UNREACHABLE_MS = 10_000;
  static readonly FIRST_CONNECT_UNRESPONSIVE_MS = 30_000;
  // Tighter limits for a hub this app has never registered with: a typo or a
  // server that is not a hub should be reported almost immediately.
  static readonly NEW_HUB_UNREACHABLE_MS = 3_000;
  static readonly NEW_HUB_UNRESPONSIVE_MS = 5_000;
  private readonly startedAt = Date.now();
  private firstConnectTimer: ReturnType<typeof setTimeout> | null = null;
  private registered = false;
  private reconnectAttempt = 0;
  private presence: HubPresence = { busy: false };
  private closePending = false;
  private myPlayerId: string | null = null;

  constructor(
    hubUrl: string,
    sessionId: string,
    private readonly emit: (event: HubEvent) => void,
    private readonly getPresence: () => HubPresence,
    private readonly options: {
      failFastFirstConnect?: boolean;
      /** The hub has never registered this app before; fail fast sooner. */
      newHub?: boolean;
    } = {},
  ) {
    this.hubUrl = hubUrl;
    this.sessionId = sessionId;
    this.presence = this.getPresence();
    this.connectWs();
    if (this.options.failFastFirstConnect && !this.closed) {
      this.firstConnectTimer = globalThis.setTimeout(() => {
        this.firstConnectTimer = null;
        this.abandonFirstConnect('hub did not respond');
      }, this.firstConnectUnresponsiveMs());
      if (typeof this.firstConnectTimer === 'object' && 'unref' in this.firstConnectTimer)
        this.firstConnectTimer.unref();
    }
  }

  private firstConnectUnreachableMs(): number {
    return this.options.newHub
      ? HubConnection.NEW_HUB_UNREACHABLE_MS
      : HubConnection.FIRST_CONNECT_UNREACHABLE_MS;
  }

  private firstConnectUnresponsiveMs(): number {
    return this.options.newHub
      ? HubConnection.NEW_HUB_UNRESPONSIVE_MS
      : HubConnection.FIRST_CONNECT_UNRESPONSIVE_MS;
  }

  private awaitingFirstConnect(): boolean {
    return this.options.failFastFirstConnect === true && !this.registered;
  }

  private clearFirstConnectTimer(): void {
    if (this.firstConnectTimer !== null) {
      globalThis.clearTimeout(this.firstConnectTimer);
      this.firstConnectTimer = null;
    }
  }

  private abandonFirstConnect(reason: string): void {
    if (this.closed || !this.awaitingFirstConnect()) return;
    log(`[hub] first connection abandoned: ${reason}`);
    this.disconnect();
    this.emit({ type: 'closed' });
  }

  private getWsUrl(): string {
    const url = new URL(this.hubUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = url.pathname.replace(/\/+$/, '') + '/ws/game';
    url.search = '';
    url.hash = '';
    return url.toString();
  }

  private sendWs(payload: HubOutboundEnvelope): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      log(`[hub] sendWs dropped (ws not open) type=${String(payload.type ?? '?')}`);
      return false;
    }
    ws.send(encodeGameEnvelope(payload));
    return true;
  }

  private presencePayload(type: 'identify' | 'set_busy'): HubOutboundEnvelope {
    const busy = this.presence.busy;
    const reasons = this.presence.busy ? this.presence.reasons : undefined;
    if (type === 'identify') {
      return {
        type,
        session_id: sessionIdToWire(this.sessionId),
        busy,
        reasons,
      };
    }
    return { type, busy, reasons };
  }

  private connectWs(): void {
    if (this.closed) return;
    let wsUrl: string;
    try {
      wsUrl = this.getWsUrl();
    } catch {
      this.closed = true;
      const msg = `Invalid hub URL: ${this.hubUrl}`;
      log(`[hub] ${msg}`);
      throw new Error(msg);
    }
    const ws = new WebSocket(wsUrl);
    this.connectingWs = ws;

    const connectTimeout = globalThis.setTimeout(() => {
      if (this.ws === ws || this.closed) return;
      log('[hub] connection timeout, closing attempt');
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }, HubConnection.CONNECT_TIMEOUT_MS);
    if (typeof connectTimeout === 'object' && 'unref' in connectTimeout) connectTimeout.unref();

    ws.onopen = () => {
      globalThis.clearTimeout(connectTimeout);
      if (this.connectingWs === ws) this.connectingWs = null;
      if (this.closed) {
        ws.close();
        return;
      }
      this.ws = ws;
      this.reconnectAttempt = 0;
      this.presence = this.getPresence();
      this.sendWs(this.presencePayload('identify'));
      if (this.closePending) {
        this.sendCloseRequest();
      }
      if (this.wasDisconnected) {
        log('[hub] reconnected to hub');
        this.emit({ type: 'reconnected' });
      }
      this.wasDisconnected = false;
      if (this.reconnectTimer !== null) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.startKeepaliveTimer();
    };

    ws.binaryType = 'arraybuffer';

    ws.onmessage = (evt: MessageEvent) => {
      if (this.ws !== ws) return;
      this.emit({ type: 'activity' });

      if (evt.data instanceof ArrayBuffer) {
        if (this.closed) return;
        this.dispatchHubEnvelope(evt.data);
        return;
      }

      log('[hub] recv unexpected text ws frame');
    };

    ws.onerror = () => {
      globalThis.clearTimeout(connectTimeout);
      this.stopKeepaliveTimer();
      if (!this.closed && !this.wasDisconnected) {
        this.wasDisconnected = true;
        log('[hub] WS connection error, will auto-reconnect');
        this.emit({ type: 'disconnected' });
      }
    };

    ws.onclose = () => {
      globalThis.clearTimeout(connectTimeout);
      if (this.connectingWs === ws) this.connectingWs = null;
      this.stopKeepaliveTimer();
      if (this.closed) return;
      if (!this.wasDisconnected) {
        this.wasDisconnected = true;
        this.emit({ type: 'disconnected' });
      }
      if (this.ws === ws) {
        this.ws = null;
      }
      if (this.reconnectTimer === null) {
        const unreachableBudget = this.awaitingFirstConnect()
          ? this.firstConnectUnreachableMs() - (Date.now() - this.startedAt)
          : null;
        if (unreachableBudget !== null && unreachableBudget <= 0) {
          this.abandonFirstConnect('hub could not be reached');
          return;
        }
        if (this.reconnectAttempt >= HubConnection.MAX_RECONNECT_ATTEMPTS) {
          log('[hub] reconnect budget exhausted, declaring connection dead');
          this.closed = true;
          this.emit({ type: 'closed' });
          return;
        }
        const base =
          HubConnection.RECONNECT_DELAYS[
            Math.min(this.reconnectAttempt, HubConnection.RECONNECT_DELAYS.length - 1)
          ];
        const jitter = Math.round(base * (0.75 + Math.random() * 0.5));
        // The last first-connection attempt lands on its deadline, not after it.
        const delay = unreachableBudget === null ? jitter : Math.min(jitter, unreachableBudget);
        this.reconnectAttempt++;
        this.reconnectTimer = globalThis.setTimeout(() => {
          this.reconnectTimer = null;
          this.connectWs();
        }, delay);
        if (typeof this.reconnectTimer === 'object' && 'unref' in this.reconnectTimer)
          this.reconnectTimer.unref();
      }
    };
  }

  private dispatchHubEnvelope(buf: ArrayBuffer): void {
    let msg: HubEnvelope | null;
    try {
      msg = decodeGameEnvelope(buf);
    } catch {
      log('[hub] recv malformed bencodex envelope');
      return;
    }
    if (!msg || typeof msg !== 'object' || !('type' in msg)) {
      log('[hub] recv malformed ws envelope');
      return;
    }

    switch (msg.type) {
      case 'advisory_start': {
        const params: AdvisoryStartParams = {
          peer_id: msg.peer_id,
          peer_alias: msg.peer_alias,
          my_amount: msg.my_amount,
          their_amount: msg.their_amount,
          channel_timeout: msg.channel_timeout,
          unroll_timeout: msg.unroll_timeout,
        };
        log(
          `[hub] advisory_start peer=${params.peer_id} alias=${params.peer_alias} my_amount=${params.my_amount} their_amount=${params.their_amount}`,
        );
        this.emit({ type: 'advisory-start', params: params });
        break;
      }
      case 'registered':
        this.registered = true;
        this.clearFirstConnectTimer();
        this.myPlayerId = msg.player_id;
        log(`[hub] registered as player_id=${msg.player_id}`);
        this.emit({ type: 'registered', playerId: msg.player_id });
        break;
      case 'delivery_failure':
        log(`[hub] delivery_failure to=${msg.to}`);
        this.emit({ type: 'delivery-failure', to: msg.to });
        break;
      case 'alias_updated':
        this.emit({ type: 'alias-updated', alias: msg.alias });
        break;
      case 'peer_available':
        this.emit({ type: 'peer-available', playerId: msg.player_id });
        break;
      case 'peer_unavailable':
        this.emit({ type: 'peer-unavailable', playerId: msg.player_id });
        break;
      case 'relay':
        this.dispatchRelay(msg.from, msg.alias, msg.payload);
        break;
      case 'hub_attention':
        this.emit({ type: 'attention' });
        break;
      case 'closed':
        this.closePending = false;
        this.emit({ type: 'closed' });
        break;
      case 'keepalive':
        this.emit({ type: 'keepalive' });
        break;
      default:
        break;
    }
  }

  sendToPeer(targetId: string, payload: Uint8Array): boolean {
    const sent = this.sendWs({ type: 'relay', to: playerIdToWire(targetId), payload });
    if (!sent) {
      log(`[hub] sendToPeer dropped (ws not open) to=${targetId} len=${payload.byteLength}`);
      return false;
    }
    log(`[hub] send to=${targetId} len=${payload.byteLength}`);
    return true;
  }

  getPlayerId(): string | null {
    return this.myPlayerId;
  }

  forceDisconnect() {
    if (this.closed) return;
    this.closed = true;
    log('[hub] force disconnect');
    this.stopKeepaliveTimer();
    this.clearFirstConnectTimer();
    this.closeSockets();
  }

  private closeSockets(): void {
    this.connectingWs?.close();
    this.connectingWs = null;
    this.ws?.close();
    this.ws = null;
  }

  /**
   * Re-derive presence and resend it if it drifted from what the hub last
   * heard. The hub only reflects what we report, so a missed setBusy after
   * some state change would otherwise leave us stuck busy (or free) until the
   * next reconnect.
   */
  private reconcilePresence(): void {
    let next: HubPresence;
    try {
      next = this.getPresence();
    } catch (error) {
      // Never let a presence read failure stop the keepalive.
      log(`[hub] presence reconcile skipped: ${String(error)}`);
      return;
    }
    if (samePresence(next, this.presence)) return;
    log(`[hub] presence drift corrected busy=${String(next.busy)}`);
    this.setBusy(next);
  }

  setBusy(presence: HubPresence) {
    this.presence = presence;
    this.sendWs(this.presencePayload('set_busy'));
  }

  close() {
    if (this.closed) return;
    if (this.closePending) {
      this.sendCloseRequest();
      return;
    }
    this.closePending = true;
    log('[hub] requesting close');
    this.sendCloseRequest();
  }

  private sendCloseRequest() {
    this.sendWs({ type: 'close' });
  }

  disconnect() {
    this.closed = true;
    this.stopKeepaliveTimer();
    this.clearFirstConnectTimer();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.closeSockets();
  }

  private dispatchRelay(fromId: string, fromAlias: string, payload: Uint8Array): void {
    log(`[hub] recv from=${fromId} len=${payload.byteLength}`);
    this.emit({ type: 'peer-message', fromId: fromId, fromAlias: fromAlias, payload: payload });
  }

  private startKeepaliveTimer() {
    this.stopKeepaliveTimer();
    this.keepaliveTimer = setInterval(() => {
      this.reconcilePresence();
      this.sendWs({ type: 'keepalive' });
    }, 15_000);
    if (typeof this.keepaliveTimer === 'object' && 'unref' in this.keepaliveTimer)
      this.keepaliveTimer.unref();
  }

  private stopKeepaliveTimer() {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }
}
