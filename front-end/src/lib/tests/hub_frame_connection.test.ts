import {
  isReconnectRequest,
  postConnectionState,
} from '../../../../hub/hub-frontend/src/parentLink';
import {
  hubBannerStatus,
  hubFrameStateFromMessage,
  installHubFrameConnection,
} from '../../services/hubFrameConnection';

const FRAME_ORIGIN = 'https://hub.example';

function message(source: unknown, data: unknown, origin = FRAME_ORIGIN): MessageEvent {
  return { source, origin, data } as unknown as MessageEvent;
}

describe('hub banner status', () => {
  it('offers Retry only once the player app has given up', () => {
    expect(hubBannerStatus('disconnected', 'connected')).toEqual({
      liveness: 'disconnected',
      canRetry: true,
    });
    expect(hubBannerStatus(null, null)).toEqual({ liveness: 'disconnected', canRetry: true });
    expect(hubBannerStatus('reconnecting', 'connected')).toEqual({
      liveness: 'reconnecting',
      canRetry: false,
    });
  });

  it('reads Connected only when the frame is not reconnecting either', () => {
    expect(hubBannerStatus('connected', 'connected')).toEqual({
      liveness: 'connected',
      canRetry: false,
    });
    expect(hubBannerStatus('connected', 'reconnecting')).toEqual({
      liveness: 'reconnecting',
      canRetry: false,
    });
    // A frame still loading, or showing its other-tab notice, is not a reconnect.
    expect(hubBannerStatus('connected', null).liveness).toBe('connected');
    expect(hubBannerStatus('connected', 'connecting').liveness).toBe('connected');
    expect(hubBannerStatus('connected', 'blocked').liveness).toBe('connected');
  });

  it('keeps the player app inactive state', () => {
    expect(hubBannerStatus('inactive', 'connected').liveness).toBe('inactive');
  });
});

describe('hub frame connection messages', () => {
  const frameWindow = { postMessage: jest.fn() };

  it('accepts a state report only from the hub frame and its origin', () => {
    const report = { type: 'hub-connection', state: 'reconnecting' };
    expect(hubFrameStateFromMessage(message(frameWindow, report), frameWindow, FRAME_ORIGIN)).toBe(
      'reconnecting',
    );
    expect(hubFrameStateFromMessage(message({}, report), frameWindow, FRAME_ORIGIN)).toBeNull();
    expect(
      hubFrameStateFromMessage(
        message(frameWindow, report, 'https://evil.example'),
        frameWindow,
        FRAME_ORIGIN,
      ),
    ).toBeNull();
    expect(
      hubFrameStateFromMessage(
        message(frameWindow, { type: 'hub-connection', state: 'bogus' }),
        frameWindow,
        FRAME_ORIGIN,
      ),
    ).toBeNull();
    expect(
      hubFrameStateFromMessage(
        message(frameWindow, { type: 'hub-auth' }),
        frameWindow,
        FRAME_ORIGIN,
      ),
    ).toBeNull();
  });

  it('delivers reports and sends reconnect requests to the frame origin', () => {
    const handlers = new Set<(event: MessageEvent) => void>();
    const messageTarget = {
      addEventListener: (_type: 'message', handler: (event: MessageEvent) => void) =>
        handlers.add(handler),
      removeEventListener: (_type: 'message', handler: (event: MessageEvent) => void) =>
        handlers.delete(handler),
    };
    const onState = jest.fn();
    const postMessage = jest.fn();
    const link = installHubFrameConnection({
      iframe: { contentWindow: { postMessage } },
      iframeUrl: `${FRAME_ORIGIN}/hub/`,
      onState,
      messageTarget,
    });

    const frame = { postMessage } as unknown;
    for (const handler of handlers) {
      handler(message(frame, { type: 'hub-connection', state: 'connected' }));
    }
    expect(onState).toHaveBeenCalledWith('connected');

    link.reconnectNow();
    expect(postMessage).toHaveBeenCalledWith({ type: 'hub-reconnect-now' }, FRAME_ORIGIN);

    link.dispose();
    expect(handlers.size).toBe(0);
  });

  it('round-trips through the hub frame side of the protocol', () => {
    const parent = { postMessage: jest.fn() } as unknown as Window;
    postConnectionState(parent, 'reconnecting');
    const [[sent]] = (parent.postMessage as jest.Mock).mock.calls;
    expect(hubFrameStateFromMessage(message(frameWindow, sent), frameWindow, FRAME_ORIGIN)).toBe(
      'reconnecting',
    );

    expect(isReconnectRequest(message(parent, { type: 'hub-reconnect-now' }), parent)).toBe(true);
    expect(isReconnectRequest(message({}, { type: 'hub-reconnect-now' }), parent)).toBe(false);
  });
});
