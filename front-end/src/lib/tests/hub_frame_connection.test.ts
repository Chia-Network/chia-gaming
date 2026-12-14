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
      state: 'disconnected',
      canRetry: true,
    });
    expect(hubBannerStatus(null, null)).toEqual({ state: 'disconnected', canRetry: true });
    expect(hubBannerStatus('reconnecting', 'connected')).toEqual({
      state: 'reconnecting',
      canRetry: false,
    });
  });

  it('reads Connected only when the frame is not reconnecting either', () => {
    expect(hubBannerStatus('connected', 'connected')).toEqual({
      state: 'connected',
      canRetry: false,
    });
    expect(hubBannerStatus('connected', 'reconnecting')).toEqual({
      state: 'reconnecting',
      canRetry: false,
    });
    // A frame still loading is not a reconnect.
    expect(hubBannerStatus('connected', null).state).toBe('connected');
    expect(hubBannerStatus('connected', 'connecting').state).toBe('connected');
  });

  it('says so when another tab holds the lobby, never Connected', () => {
    expect(hubBannerStatus('connected', 'blocked')).toEqual({ state: 'blocked', canRetry: false });
    expect(hubBannerStatus('reconnecting', 'blocked').state).toBe('blocked');
    // A player app that has given up still offers Retry.
    expect(hubBannerStatus('disconnected', 'blocked')).toEqual({
      state: 'disconnected',
      canRetry: true,
    });
  });

  it('keeps the player app inactive state', () => {
    expect(hubBannerStatus('inactive', 'connected').state).toBe('inactive');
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
    // The frame is not mounted when the link is installed (e.g. during resume).
    let iframe: { contentWindow: { postMessage: jest.Mock } } | null = null;
    const link = installHubFrameConnection({
      getIframe: () => iframe,
      iframeUrl: `${FRAME_ORIGIN}/hub/`,
      onState,
      messageTarget,
    });
    link.reconnectNow();
    expect(postMessage).not.toHaveBeenCalled();

    iframe = { contentWindow: { postMessage } };
    const frame = iframe.contentWindow as unknown;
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
