import type { HubLiveness } from '../types/ChiaGaming';

/**
 * The hub frame's own socket state. Mirrors `HubFrameState` in
 * hub/hub-frontend/src/parentLink.ts; the apps are separate packages, so the
 * two are kept in sync manually.
 */
export type HubFrameState = 'connecting' | 'connected' | 'reconnecting' | 'blocked';

const FRAME_STATES: ReadonlySet<string> = new Set<HubFrameState>([
  'connecting',
  'connected',
  'reconnecting',
  'blocked',
]);

type HubFrameWindow = Pick<Window, 'postMessage'>;

type MessageTarget = {
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
};

type HubFrameConnectionOptions = {
  /** Looked up on use: the frame can mount after this is installed. */
  getIframe: () => { readonly contentWindow: HubFrameWindow | null } | null;
  iframeUrl: string;
  onState: (state: HubFrameState) => void;
  messageTarget?: MessageTarget;
};

/** A connection-state report from this hub frame, or null for any other message. */
export function hubFrameStateFromMessage(
  event: MessageEvent,
  frameWindow: HubFrameWindow | null,
  frameOrigin: string,
): HubFrameState | null {
  if (event.source !== frameWindow || event.origin !== frameOrigin) return null;
  const data = event.data as { type?: unknown; state?: unknown } | null;
  if (data === null || typeof data !== 'object' || data.type !== 'hub-connection') return null;
  return typeof data.state === 'string' && FRAME_STATES.has(data.state)
    ? (data.state as HubFrameState)
    : null;
}

/** Listen for the frame's connection state; `reconnectNow` skips its backoff. */
export function installHubFrameConnection({
  getIframe,
  iframeUrl,
  onState,
  messageTarget = window,
}: HubFrameConnectionOptions): { reconnectNow(): void; dispose(): void } {
  const frameOrigin = new URL(iframeUrl).origin;
  const handleMessage = (event: MessageEvent) => {
    const frameWindow = getIframe()?.contentWindow ?? null;
    if (frameWindow === null) return;
    const state = hubFrameStateFromMessage(event, frameWindow, frameOrigin);
    if (state !== null) onState(state);
  };
  messageTarget.addEventListener('message', handleMessage);
  return {
    reconnectNow: () =>
      getIframe()?.contentWindow?.postMessage({ type: 'hub-reconnect-now' }, frameOrigin),
    dispose: () => messageTarget.removeEventListener('message', handleMessage),
  };
}

/** What the hub banner reports: a connection state, or a lobby held by another tab. */
export type HubBannerState = HubLiveness | 'blocked';

/**
 * The one hub banner, combining the player app's hub connection with the hub
 * frame's. Both talk to the same hub, so the banner reads Connected only when
 * neither is reconnecting. A lobby refused because another tab holds this
 * player says so. Retry is offered only once the player app's connection has
 * given up; it restarts both.
 */
export function hubBannerStatus(
  liveness: HubLiveness | null,
  frame: HubFrameState | null,
): { state: HubBannerState; canRetry: boolean } {
  const player = liveness ?? 'disconnected';
  if (player === 'disconnected') return { state: 'disconnected', canRetry: true };
  if (frame === 'blocked') return { state: 'blocked', canRetry: false };
  if (player === 'connected' && frame === 'reconnecting') {
    return { state: 'reconnecting', canRetry: false };
  }
  return { state: player, canRetry: false };
}
