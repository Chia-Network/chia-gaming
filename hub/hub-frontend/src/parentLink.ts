/**
 * Connection status shared with the player app, which shows the only hub
 * connection banner. Mirrors `HubFrameState` in the player app's
 * `services/hubFrameConnection.ts`; the apps are separate packages, so the two
 * are kept in sync manually.
 */
export type HubFrameState = 'connecting' | 'connected' | 'reconnecting' | 'blocked';

/** The player app embedding this frame, or null when there is none. */
export function embeddingParent(): Window | null {
  const parent = window.parent as Window | undefined;
  return parent && parent !== window ? parent : null;
}

export function postConnectionState(parentWindow: Window, state: HubFrameState): void {
  // Carries no secret, and the player app checks this frame as the source.
  parentWindow.postMessage({ type: 'hub-connection', state }, '*');
}

/** The player app asks the frame to reconnect now instead of waiting out its backoff. */
export function isReconnectRequest(event: MessageEvent, parentWindow: Window): boolean {
  return event.source === parentWindow && event.data?.type === 'hub-reconnect-now';
}
