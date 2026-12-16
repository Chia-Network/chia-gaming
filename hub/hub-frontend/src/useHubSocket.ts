import { useState, useEffect, useCallback, useRef } from 'react';

import type { HubFrameState } from './parentLink';

export interface Player {
  id: string;
  alias: string;
  walletAddress?: string;
  status: 'waiting' | 'playing' | 'busy';
  opponent_alias?: string;
  busy_reasons?: string[];
  parameters: any;
}

export interface ChallengeReceived {
  challenge_id: string;
  from_id: string;
  from_alias: string;
  challenger_amount: string;
  target_amount: string;
  channel_timeout?: string;
  unroll_timeout?: string;
}

type InboundMessage =
  | { type: 'hub_update'; players: Player[] }
  | { type: 'joined'; id: string; alias: string }
  | {
      type: 'challenge_received';
      challenge_id: string;
      from_id: string;
      from_alias: string;
      challenger_amount: string;
      target_amount: string;
      channel_timeout?: string;
      unroll_timeout?: string;
    }
  | { type: 'challenge_outgoing'; challenge_id: string | null }
  | { type: 'challenge_resolved'; challenge_id: string | null; accepted: boolean }
  | { type: 'alias_result'; alias: string | null }
  | { type: 'keepalive' }
  | { type: 'error'; error?: string };

function toWsUrl(input: string): string {
  const url = new URL(input);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = url.pathname.replace(/\/+$/, '') + '/ws/hub';
  url.search = '';
  url.hash = '';
  return url.toString();
}

export function useHubSocket(hubUrl: string, sessionId: string) {
  const [players, setPlayers] = useState<Player[]>([]);
  const [hubUpdateReceived, setHubUpdateReceived] = useState(false);
  const [pendingChallenges, setPendingChallengesState] = useState<ChallengeReceived[]>([]);
  const pendingChallengesRef = useRef<ChallengeReceived[]>([]);
  const setPendingChallenges = useCallback((next: ChallengeReceived[]) => {
    pendingChallengesRef.current = next;
    setPendingChallengesState(next);
  }, []);
  const [challengeSent, setChallengeSent] = useState(false);
  const challengeSentRef = useRef(false);
  const outgoingChallengeIdRef = useRef<string | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [hasConnected, setHasConnected] = useState(false);
  const [initialConnectionFailed, setInitialConnectionFailed] = useState(false);
  const [reconnectBlocked, setReconnectBlocked] = useState(false);
  const [savedAlias, setSavedAlias] = useState<string | null>(null);
  const [aliasLoaded, setAliasLoaded] = useState(false);
  const [publicId, setPublicId] = useState<string | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const pendingWsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const keepaliveTimerRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef(0);
  const closingRef = useRef(false);
  const pendingOutboundRef = useRef<Record<string, unknown>[]>([]);
  const joinedAliasRef = useRef<string | null>(null);
  const hasConnectedRef = useRef(false);
  const reconnectNowRef = useRef<() => void>(() => {});
  // Set by a 4001 close: another tab holds this player. Stays until reload,
  // so nothing here dials back in and displaces that tab.
  const blockedRef = useRef(false);

  const send = useCallback((payload: Record<string, unknown>, queueIfClosed = true) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      if (queueIfClosed) {
        pendingOutboundRef.current.push(payload);
      }
      return false;
    }
    ws.send(JSON.stringify(payload));
    return true;
  }, []);

  useEffect(() => {
    if (!sessionId) return;

    const wsUrl = toWsUrl(hubUrl);

    closingRef.current = false;
    blockedRef.current = false;
    setReconnectBlocked(false);
    setInitialConnectionFailed(false);
    hasConnectedRef.current = false;

    // Monotonic backoff: stay out of Firefox's failure queue during cutovers.
    // Connect timeout is long for the same reason: FF may delay the TCP
    // attempt for seconds after a reload interrupt; aborting early worsens it.
    const RECONNECT_DELAYS = [5000, 10000, 20000, 30000, 60000];
    const CONNECT_TIMEOUT_MS = 30_000;

    const connect = () => {
      if (closingRef.current) return;
      const ws = new WebSocket(wsUrl);
      pendingWsRef.current = ws;

      const connectTimeout = window.setTimeout(() => {
        if (ws.readyState !== WebSocket.CONNECTING) return;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }, CONNECT_TIMEOUT_MS);

      ws.onopen = () => {
        clearTimeout(connectTimeout);
        if (pendingWsRef.current !== ws) return;
        pendingWsRef.current = null;
        wsRef.current = ws;
        reconnectAttemptRef.current = 0;
        setReconnectBlocked(false);
        setIsConnected(true);
        setHasConnected(true);
        hasConnectedRef.current = true;
        setInitialConnectionFailed(false);
        ws.send(JSON.stringify({ type: 'get_alias', session_id: sessionId }));
        if (joinedAliasRef.current) {
          const payload = {
            type: 'join',
            session_id: sessionId,
            alias: joinedAliasRef.current,
          };
          ws.send(JSON.stringify(payload));
        }
        if (pendingOutboundRef.current.length > 0) {
          const queued = pendingOutboundRef.current.splice(0, pendingOutboundRef.current.length);
          for (const payload of queued) {
            ws.send(JSON.stringify(payload));
          }
        }
        if (keepaliveTimerRef.current !== null) clearInterval(keepaliveTimerRef.current);
        keepaliveTimerRef.current = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'keepalive' }));
          }
        }, 15_000);
      };

      ws.onmessage = (event: MessageEvent<string>) => {
        if (wsRef.current !== ws) return;
        let msg: InboundMessage | null = null;
        try {
          msg = JSON.parse(event.data) as InboundMessage;
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object' || !('type' in msg)) return;
        switch (msg.type) {
          case 'joined':
            setPublicId(msg.id);
            setSavedAlias(msg.alias);
            setPendingChallenges([]);
            break;
          case 'hub_update':
            if (!Array.isArray(msg.players)) {
              console.error('[hub] hub_update missing players array', msg);
              break;
            }
            setPlayers(msg.players);
            setHubUpdateReceived(true);
            break;
          case 'challenge_received': {
            const current = pendingChallengesRef.current;
            const existing = current.findIndex((c) => c.challenge_id === msg.challenge_id);
            if (existing !== -1) {
              const next = current.slice();
              next[existing] = msg;
              setPendingChallenges(next);
            } else {
              // The hub enforces the incoming-challenge limit.
              setPendingChallenges([...current, msg]);
            }
            break;
          }
          case 'challenge_outgoing':
            outgoingChallengeIdRef.current = msg.challenge_id;
            challengeSentRef.current = msg.challenge_id !== null;
            setChallengeSent(challengeSentRef.current);
            break;
          case 'challenge_resolved':
            if (
              msg.challenge_id === outgoingChallengeIdRef.current &&
              (msg.challenge_id !== null || challengeSentRef.current)
            ) {
              outgoingChallengeIdRef.current = null;
              challengeSentRef.current = false;
              setChallengeSent(false);
            }
            if (
              msg.challenge_id &&
              pendingChallengesRef.current.some((c) => c.challenge_id === msg.challenge_id)
            ) {
              setPendingChallenges(
                pendingChallengesRef.current.filter((c) => c.challenge_id !== msg.challenge_id),
              );
            }
            break;
          case 'alias_result':
            setSavedAlias(msg.alias);
            setAliasLoaded(true);
            break;
          case 'error':
            if (msg.error) console.warn('[hub] hub error:', msg.error);
            break;
          case 'keepalive':
            break;
          default:
            break;
        }
      };

      ws.onclose = (event: CloseEvent) => {
        clearTimeout(connectTimeout);
        if (keepaliveTimerRef.current !== null) {
          clearInterval(keepaliveTimerRef.current);
          keepaliveTimerRef.current = null;
        }
        const isCurrentWs = wsRef.current === ws || pendingWsRef.current === ws;
        if (!isCurrentWs) return;
        setIsConnected(false);
        wsRef.current = null;
        pendingWsRef.current = null;
        if (closingRef.current) return;
        if (!hasConnectedRef.current) {
          setInitialConnectionFailed(true);
        }
        if (event.code === 4001) {
          blockedRef.current = true;
          setReconnectBlocked(true);
          return;
        }
        const base =
          RECONNECT_DELAYS[Math.min(reconnectAttemptRef.current, RECONNECT_DELAYS.length - 1)];
        const delay = Math.round(base * (0.75 + Math.random() * 0.5));
        reconnectAttemptRef.current++;
        reconnectTimerRef.current = window.setTimeout(() => {
          connect();
        }, delay);
      };

      ws.onerror = () => {
        clearTimeout(connectTimeout);
        const isCurrentWs = wsRef.current === ws || pendingWsRef.current === ws;
        if (!isCurrentWs) return;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      };
    };

    connect();

    // Skip any backoff wait; a socket that is open or opening is left alone.
    reconnectNowRef.current = () => {
      if (closingRef.current || blockedRef.current || wsRef.current || pendingWsRef.current) {
        return;
      }
      if (reconnectTimerRef.current !== null) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      reconnectAttemptRef.current = 0;
      connect();
    };

    const onBeforeUnload = () => {
      try {
        wsRef.current?.close();
      } catch {
        /* ignore */
      }
      try {
        pendingWsRef.current?.close();
      } catch {
        /* ignore */
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      reconnectNowRef.current = () => {};
      closingRef.current = true;
      setIsConnected(false);
      if (reconnectTimerRef.current !== null) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (keepaliveTimerRef.current !== null) {
        clearInterval(keepaliveTimerRef.current);
        keepaliveTimerRef.current = null;
      }
      send({ type: 'leave' }, false);
      try {
        wsRef.current?.close();
      } catch {
        /* ignore */
      }
      try {
        pendingWsRef.current?.close();
      } catch {
        /* ignore */
      }
      wsRef.current = null;
      pendingWsRef.current = null;
      pendingOutboundRef.current = [];
    };
  }, [hubUrl, sessionId, send, setPendingChallenges]);

  const joinHub = useCallback(
    (alias: string) => {
      const trimmed = alias.trim();
      if (!trimmed) return;
      joinedAliasRef.current = trimmed;
      send(
        {
          type: 'join',
          session_id: sessionId,
          alias: trimmed,
        },
        false,
      );
    },
    [send, sessionId],
  );

  const setAlias = useCallback(
    (alias: string) => {
      send({ type: 'set_alias', session_id: sessionId, alias });
    },
    [send, sessionId],
  );

  const sendChallenge = useCallback(
    (
      targetId: string,
      challengerAmount: string,
      targetAmount: string,
      channelTimeout?: string,
      unrollTimeout?: string,
    ) => {
      if (challengeSentRef.current) return;
      const payload: Record<string, unknown> = {
        type: 'challenge',
        target_id: targetId,
        challenger_amount: challengerAmount,
        target_amount: targetAmount,
      };
      if (channelTimeout) payload.channel_timeout = channelTimeout;
      if (unrollTimeout) payload.unroll_timeout = unrollTimeout;
      challengeSentRef.current = true;
      setChallengeSent(true);
      send(payload);
    },
    [send],
  );

  const acceptChallenge = useCallback(
    (challengeId: string) => {
      send({
        type: 'challenge_accept',
        challenge_id: challengeId,
      });
      // Clear pending only on challenge_resolved from the hub.
    },
    [send],
  );

  const declineChallenge = useCallback(
    (challengeId: string) => {
      send({
        type: 'challenge_decline',
        challenge_id: challengeId,
      });
      // Clear pending only on challenge_resolved from the hub.
    },
    [send],
  );

  const cancelChallenge = useCallback(() => {
    send({ type: 'challenge_cancel' });
  }, [send]);

  const setHubAlias = useCallback(
    async (id: string, newAlias: string) => {
      const trimmed = newAlias.trim();
      if (id === publicId && trimmed) {
        joinedAliasRef.current = trimmed;
      }
      send({ type: 'change_alias', newAlias: trimmed });
    },
    [send, publicId],
  );

  const isReconnecting = hasConnected && !isConnected;
  const connectionState: HubFrameState = reconnectBlocked
    ? 'blocked'
    : isConnected
      ? 'connected'
      : hasConnected || initialConnectionFailed
        ? 'reconnecting'
        : 'connecting';
  const reconnectNow = useCallback(() => reconnectNowRef.current(), []);

  return {
    players,
    publicId,
    hubUpdateReceived,
    pendingChallenges,
    challengeSent,
    isConnected,
    isReconnecting,
    initialConnectionFailed,
    reconnectBlocked,
    connectionState,
    reconnectNow,
    savedAlias,
    aliasLoaded,
    joinHub,
    setAlias,
    sendChallenge,
    acceptChallenge,
    declineChallenge,
    cancelChallenge,
    setHubAlias,
  };
}
