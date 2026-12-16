import { createServer, type IncomingMessage } from 'http';
import crypto from 'node:crypto';
import type { Duplex } from 'node:stream';

import cors from 'cors';
import express from 'express';
import minimist from 'minimist';
import {
  decode as decodeBencodex,
  encode as encodeBencodex,
  getBoolean,
  getBytes,
  getText,
  isDictionary,
  type BencodexKey,
  type BencodexValue,
} from 'chia-gaming-bencodex';
import timeoutBounds from 'chia-gaming-protocol-constants';
import { WebSocketServer, WebSocket, type RawData } from 'ws';

import { Hub } from './hubState';
import { deadlineReached, RetentionTimeline } from './retentionTimeline';
import { type BusyReason, normalizeBusyReasons } from './busyReasons';
import type { Challenge, Player } from './types/hub';

const hub = new Hub();
const app = express();
const httpServer = createServer(app);

function parseArgs() {
  const args = minimist(process.argv.slice(2), { boolean: ['verbose'], alias: { verbose: 'v' } });
  if (!args.self) {
    console.warn(
      'usage: hub --self [own-url] --dir [serve-directory] [--redirect-html-to player-app-url] [--verbose]',
    );
    process.exit(1);
  }
  return args;
}

const args = parseArgs();
// --self is the public installation URL, including any directory mount.
const mountPath = new URL(args.self).pathname.replace(/\/+$/, '');
const hubApp = express.Router();
if (mountPath) {
  app.get(mountPath, (req, res, next) => {
    if (req.path !== mountPath) {
      next();
      return;
    }
    const search = new URL(req.originalUrl, 'http://localhost').search;
    res.redirect(308, mountPath + '/' + search);
  });
}
app.use(mountPath || '/', hubApp);

const verbose = Boolean(args.verbose);

type HubInboundMessage =
  | { type: 'join'; id?: string; alias?: string; session_id?: string }
  | { type: 'leave'; id?: string }
  | {
      type: 'challenge';
      from_id?: string;
      target_id: string;
      challenger_amount: string;
      target_amount: string;
      channel_timeout?: string;
      unroll_timeout?: string;
    }
  | { type: 'challenge_accept'; challenge_id: string; accepter_id?: string }
  | { type: 'challenge_decline'; challenge_id: string }
  | { type: 'challenge_cancel'; from_id?: string }
  | { type: 'change_alias'; id?: string; newAlias: string }
  | { type: 'get_alias'; id?: string; session_id?: string }
  | { type: 'set_alias'; id?: string; session_id?: string; alias: string }
  | { type: 'keepalive' };

type GameInboundMessage =
  | { type: 'identify'; session_id: string; busy?: boolean; reasons: BusyReason[] }
  | { type: 'close' }
  | { type: 'set_busy'; busy: boolean; reasons: BusyReason[] }
  | { type: 'relay'; to: string; payload: Uint8Array }
  | { type: 'keepalive' };

type GameOutboundType =
  | 'relay'
  | 'keepalive'
  | 'registered'
  | 'advisory_start'
  | 'delivery_failure'
  | 'alias_updated'
  | 'peer_available'
  | 'peer_unavailable'
  | 'hub_attention'
  | 'closed';

interface HubConnMeta {
  playerId: string;
  sessionId: string;
}

interface GameConnMeta {
  sessionId: string;
  playerId: string;
  busy?: boolean;
  reasons?: BusyReason[];
}

interface RateLimit {
  maxMessages: number;
  maxBytes: number;
}

interface RateBudget {
  windowStartedAt: number;
  messages: number;
  bytes: number;
}

interface ConnectionAttemptBudget {
  windowStartedAt: number;
  attempts: number;
}

const HUB_DISCONNECT_GRACE_MS = 3000;
const GAME_KEEPALIVE_INTERVAL_MS = readPositiveIntegerEnv('GAME_KEEPALIVE_INTERVAL_MS', 15_000);
const CONNECTION_TTL_MS = 60_000;
const SWEEP_INTERVAL_MS = 15_000;
const HUB_UPDATE_INTERVAL_MS = 250;
const PLAYER_ID_BYTES = 16;
const SESSION_ID_BYTES = 16;
const MAX_ALIAS_BYTES = timeoutBounds.aliasBytes.max;
const RECENT_CORRESPONDENT_TTL_MS = readPositiveIntegerEnv(
  'GAME_RECENT_CORRESPONDENT_TTL_MS',
  30 * 60_000,
);
const MAX_RECENT_CORRESPONDENTS = readPositiveIntegerEnv('GAME_MAX_RECENT_CORRESPONDENTS', 16);
const MAX_TOTAL_CONNECTIONS = readPositiveIntegerEnv('HUB_MAX_TOTAL_CONNECTIONS', 2000);
const MAX_CONNECTIONS_PER_IP = readPositiveIntegerEnv('HUB_MAX_CONNECTIONS_PER_IP', 8);
const MAX_PLAYERS = readPositiveIntegerEnv('HUB_MAX_PLAYERS', 1000);
const MAX_PENDING_CHALLENGES_PER_PLAYER = readPositiveIntegerEnv(
  'HUB_MAX_PENDING_CHALLENGES_PER_PLAYER',
  1,
);
// A player can entertain this many incoming challenges at once; newer ones are dismissed.
const MAX_INCOMING_CHALLENGES_PER_PLAYER = readPositiveIntegerEnv(
  'HUB_MAX_INCOMING_CHALLENGES_PER_PLAYER',
  10,
);
const MAX_CHALLENGES = readPositiveIntegerEnv('HUB_MAX_CHALLENGES', 4000);
const MAX_RETAINED_SESSIONS = readPositiveIntegerEnv('HUB_MAX_RETAINED_SESSIONS', 10_000);
const RETAINED_SESSION_TTL_MS = readPositiveIntegerEnv(
  'HUB_RETAINED_SESSION_TTL_MS',
  24 * 60 * 60_000,
);
const RATE_WINDOW_MS = readPositiveIntegerEnv('HUB_RATE_WINDOW_MS', 10_000);
const MAX_CONNECTION_ATTEMPTS_PER_WINDOW = readPositiveIntegerEnv(
  'HUB_MAX_CONNECTION_ATTEMPTS_PER_WINDOW',
  100,
);
// Rust accepts a 10 MiB peer payload; leave room for relay framing and control messages.
const DEFAULT_GAME_BYTES_PER_WINDOW = 11 * 1024 * 1024;
const DEFAULT_HUB_CONTROL_MAX_WS_PAYLOAD_BYTES = 64 * 1024;
const HUB_RATE_LIMIT: RateLimit = {
  maxMessages: readPositiveIntegerEnv('HUB_MAX_MESSAGES_PER_WINDOW', 100),
  maxBytes: readPositiveIntegerEnv('HUB_MAX_BYTES_PER_WINDOW', 1_000_000),
};
const GAME_RATE_LIMIT: RateLimit = {
  maxMessages: readPositiveIntegerEnv('GAME_MAX_MESSAGES_PER_WINDOW', 1000),
  maxBytes: readPositiveIntegerEnv('GAME_MAX_BYTES_PER_WINDOW', DEFAULT_GAME_BYTES_PER_WINDOW),
};
const HUB_CONTROL_MAX_WS_PAYLOAD_BYTES = readPositiveIntegerEnv(
  'HUB_CONTROL_MAX_WS_PAYLOAD_BYTES',
  DEFAULT_HUB_CONTROL_MAX_WS_PAYLOAD_BYTES,
);
const GAME_MAX_WS_PAYLOAD_BYTES = readPositiveIntegerEnv(
  'GAME_MAX_WS_PAYLOAD_BYTES',
  DEFAULT_GAME_BYTES_PER_WINDOW,
);
const MAX_GAME_OUTBOUND_BYTES_PER_CONNECTION = readPositiveIntegerEnv(
  'GAME_MAX_OUTBOUND_BYTES_PER_CONNECTION',
  2 * DEFAULT_GAME_BYTES_PER_WINDOW,
);
const MAX_TOTAL_GAME_OUTBOUND_BYTES = readPositiveIntegerEnv(
  'GAME_MAX_TOTAL_OUTBOUND_BYTES',
  256 * 1024 * 1024,
);
const MAX_HUB_OUTBOUND_BYTES_PER_CONNECTION = readPositiveIntegerEnv(
  'HUB_MAX_OUTBOUND_BYTES_PER_CONNECTION',
  1024 * 1024,
);
const MAX_TOTAL_HUB_OUTBOUND_BYTES = readPositiveIntegerEnv(
  'HUB_MAX_TOTAL_OUTBOUND_BYTES',
  64 * 1024 * 1024,
);
const MAX_HUB_ROSTER_OUTBOUND_BYTES =
  MAX_TOTAL_HUB_OUTBOUND_BYTES -
  Math.min(1024 * 1024, Math.floor(MAX_TOTAL_HUB_OUTBOUND_BYTES / 8));
if (HUB_CONTROL_MAX_WS_PAYLOAD_BYTES > 0x7fffffff) {
  throw new Error('HUB_CONTROL_MAX_WS_PAYLOAD_BYTES must be at most 2147483647');
}
if (GAME_MAX_WS_PAYLOAD_BYTES > 0x7fffffff) {
  throw new Error('GAME_MAX_WS_PAYLOAD_BYTES must be at most 2147483647');
}
const TRUST_PROXY = readBooleanEnv('HUB_TRUST_PROXY', false);
const hubWsServer = new WebSocketServer({
  noServer: true,
  maxPayload: HUB_CONTROL_MAX_WS_PAYLOAD_BYTES,
});
const gameWsServer = new WebSocketServer({
  noServer: true,
  maxPayload: GAME_MAX_WS_PAYLOAD_BYTES,
});
const connectionsByIp = new Map<string, number>();
const connectionAttemptsByIp = new Map<string, ConnectionAttemptBudget>();
let totalConnections = 0;
const queuedGameBytes = new WeakMap<WebSocket, number>();
let totalQueuedGameBytes = 0;
const queuedHubBytes = new WeakMap<WebSocket, number>();
let totalQueuedHubBytes = 0;

function readPositiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`${name} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a safe integer`);
  }
  return value;
}

function readBooleanEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  throw new Error(`${name} must be one of: 0, 1, false, true`);
}

function normalizeIp(ip: string): string {
  const trimmed = ip.trim();
  return trimmed.startsWith('::ffff:') ? trimmed.slice('::ffff:'.length) : trimmed;
}

function clientIp(req: IncomingMessage): string {
  if (TRUST_PROXY) {
    const forwarded = req.headers['x-forwarded-for'];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
    if (first) return normalizeIp(first);
  }
  return normalizeIp(req.socket.remoteAddress ?? 'unknown');
}

function rejectUpgrade(socket: Duplex): void {
  socket.write(
    'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
  );
  socket.destroy();
}

function trackConnection(ws: WebSocket, ip: string): void {
  totalConnections += 1;
  connectionsByIp.set(ip, (connectionsByIp.get(ip) ?? 0) + 1);
  ws.once('close', () => {
    totalConnections -= 1;
    const released = queuedHubBytes.get(ws) ?? 0;
    totalQueuedHubBytes -= released;
    queuedHubBytes.delete(ws);
    if (released > 0) flushDeferredHubUpdates();
    const remaining = (connectionsByIp.get(ip) ?? 1) - 1;
    if (remaining === 0) {
      connectionsByIp.delete(ip);
    } else {
      connectionsByIp.set(ip, remaining);
    }
  });
}

function isConnectionAttemptRateLimited(ip: string): boolean {
  const now = Date.now();
  let budget = connectionAttemptsByIp.get(ip);
  if (!budget || now - budget.windowStartedAt >= RATE_WINDOW_MS) {
    budget = { windowStartedAt: now, attempts: 0 };
    connectionAttemptsByIp.set(ip, budget);
  }
  budget.attempts += 1;
  return budget.attempts > MAX_CONNECTION_ATTEMPTS_PER_WINDOW;
}

function handleUpgrade(
  wsServer: WebSocketServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): void {
  const ip = clientIp(req);
  const ipConnections = connectionsByIp.get(ip) ?? 0;
  const attemptRateLimited = isConnectionAttemptRateLimited(ip);
  if (
    attemptRateLimited ||
    totalConnections >= MAX_TOTAL_CONNECTIONS ||
    ipConnections >= MAX_CONNECTIONS_PER_IP
  ) {
    logHubVerbose('ws_upgrade_rejected_connection_limit', {
      ip,
      total_connections: totalConnections,
      ip_connections: ipConnections,
      attempt_rate_limited: attemptRateLimited,
    });
    rejectUpgrade(socket);
    return;
  }

  wsServer.handleUpgrade(req, socket, head, (ws) => {
    trackConnection(ws, ip);
    wsServer.emit('connection', ws, req);
  });
}

httpServer.on('upgrade', (req, socket, head) => {
  let pathname: string;
  try {
    pathname = new URL(req.url ?? '', 'http://localhost').pathname;
  } catch {
    socket.destroy();
    return;
  }
  if (pathname === mountPath + '/ws/hub') {
    handleUpgrade(hubWsServer, req, socket, head);
  } else if (pathname === mountPath + '/ws/game') {
    handleUpgrade(gameWsServer, req, socket, head);
  } else {
    socket.destroy();
  }
});

const hubConnections = new Map<string, WebSocket>();
const gameConnections = new Map<string, WebSocket>();
const wsHubMeta = new WeakMap<WebSocket, HubConnMeta>();
const wsGameMeta = new WeakMap<WebSocket, GameConnMeta>();

const pendingHubLeaves = new Map<string, ReturnType<typeof setTimeout>>();
const sessionToPlayer = new Map<string, string>();
const playerToSession = new Map<string, string>();
const retentionTimeline = new RetentionTimeline();
const knownAliases = new Map<string, string>();
const recentCorrespondents = new Map<string, Map<string, number>>();
const wsLastActivity = new WeakMap<WebSocket, number>();
const wsIds = new WeakMap<WebSocket, number>();
const wsKeepaliveTimers = new WeakMap<WebSocket, ReturnType<typeof setInterval>>();
const rateBudgets = new WeakMap<WebSocket, RateBudget>();
let nextWsId = 1;

function wsId(ws: WebSocket): number {
  const existing = wsIds.get(ws);
  if (existing) return existing;
  const id = nextWsId++;
  wsIds.set(ws, id);
  return id;
}

function logHub(event: string, fields?: Record<string, unknown>): void {
  const payload = fields ? ` ${JSON.stringify(fields)}` : '';
  console.log(`[hub] ${new Date().toISOString()} ${event}${payload}`);
}

function logHubVerbose(event: string, fields?: Record<string, unknown>): void {
  if (!verbose) return;
  logHub(event, fields);
}

function rawDataByteLength(message: RawData): number {
  if (Array.isArray(message)) {
    return message.reduce((total, part) => total + part.byteLength, 0);
  }
  return message.byteLength;
}

function isOverRateLimit(ws: WebSocket, bytes: number, limit: RateLimit): boolean {
  const now = Date.now();
  let budget = rateBudgets.get(ws);
  if (!budget || now - budget.windowStartedAt >= RATE_WINDOW_MS) {
    budget = { windowStartedAt: now, messages: 0, bytes: 0 };
    rateBudgets.set(ws, budget);
  }
  budget.messages += 1;
  budget.bytes += bytes;
  return budget.messages > limit.maxMessages || budget.bytes > limit.maxBytes;
}

function closeIfRateLimited(
  ws: WebSocket,
  bytes: number,
  limit: RateLimit,
  channel: 'hub' | 'game',
): boolean {
  if (!isOverRateLimit(ws, bytes, limit)) return false;
  logHub('ws_rate_limited', { ws_id: wsId(ws), channel, bytes });
  ws.close(4008, 'rate_limited');
  return true;
}

function requireFixedBytes(
  map: Map<BencodexKey, BencodexValue>,
  key: string,
  length: number,
): Uint8Array {
  const value = getBytes(map, key);
  if (!value || value.byteLength !== length) {
    throw new Error(`${key} must be exactly ${length} bytes`);
  }
  return value;
}

function requireByteString(map: Map<BencodexKey, BencodexValue>, key: string): Uint8Array {
  const value = getBytes(map, key);
  if (!value) throw new Error(`${key} must be a byte string`);
  return value;
}

function playerIdToWire(playerId: string): Uint8Array {
  if (!/^p_[0-9a-f]{32}$/.test(playerId)) {
    throw new Error(`invalid internal player id: ${playerId}`);
  }
  return Buffer.from(playerId.slice(2), 'hex');
}

function playerIdFromWire(bytes: Uint8Array): string {
  if (bytes.byteLength !== PLAYER_ID_BYTES) {
    throw new Error(`player id must be exactly ${PLAYER_ID_BYTES} bytes`);
  }
  return `p_${Buffer.from(bytes).toString('hex')}`;
}

function sessionIdFromWire(bytes: Uint8Array): string {
  if (bytes.byteLength !== SESSION_ID_BYTES) {
    throw new Error(`session id must be exactly ${SESSION_ID_BYTES} bytes`);
  }
  return Buffer.from(bytes).toString('hex');
}

function sessionIdFromHub(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[0-9a-f]{32}$/i.test(value)) {
    return null;
  }
  return value.toLowerCase();
}

function randomPublicId(): string {
  let id: string;
  do {
    id = `p_${crypto.randomBytes(16).toString('hex')}`;
  } while (hub.players[id] || playerToSession.has(id));
  return id;
}

function retainedSessionHasPresence(sessionId: string, playerId: string): boolean {
  return hub.players[playerId] !== undefined || gameConnections.has(sessionId);
}

function markRetainedSessionInactive(playerId: string, now = Date.now()): void {
  const sessionId = playerToSession.get(playerId);
  if (!sessionId || retainedSessionHasPresence(sessionId, playerId)) return;
  retentionTimeline.touch(sessionId, now);
}

function evictOldestInactiveSession(reason: string): boolean {
  const oldest = retentionTimeline.oldest(
    [...sessionToPlayer]
      .filter(([sessionId, playerId]) => !retainedSessionHasPresence(sessionId, playerId))
      .map(([sessionId, playerId]) => ({ sessionId, playerId })),
  );
  if (!oldest) return false;
  retirePlayerArtifacts(oldest.playerId, {
    sessionId: oldest.sessionId,
    retireIdentity: true,
    reason,
  });
  return true;
}

function pruneRetainedSessions(): void {
  for (const [sessionId, playerId] of [...sessionToPlayer]) {
    if (retainedSessionHasPresence(sessionId, playerId)) continue;
    if (retentionTimeline.isExpired(sessionId, RETAINED_SESSION_TTL_MS)) {
      retirePlayerArtifacts(playerId, { sessionId, retireIdentity: true, reason: 'ttl' });
    }
  }
}

function ensureSession(sessionId: string): string | null {
  const existing = sessionToPlayer.get(sessionId);
  if (existing) {
    const expired =
      !retainedSessionHasPresence(sessionId, existing) &&
      retentionTimeline.isExpired(sessionId, RETAINED_SESSION_TTL_MS);
    if (!expired) {
      retentionTimeline.touch(sessionId);
      return existing;
    }
    retirePlayerArtifacts(existing, { sessionId, retireIdentity: true, reason: 'ttl' });
  }
  if (sessionToPlayer.size >= MAX_RETAINED_SESSIONS) {
    pruneRetainedSessions();
    if (sessionToPlayer.size >= MAX_RETAINED_SESSIONS && !evictOldestInactiveSession('capacity')) {
      return null;
    }
  }
  const playerId = randomPublicId();
  sessionToPlayer.set(sessionId, playerId);
  playerToSession.set(playerId, sessionId);
  retentionTimeline.touch(sessionId);
  logHub('session_created', { player_id: playerId });
  return playerId;
}

hubApp.use(
  cors({
    origin: '*',
    methods: ['GET', 'POST', 'HEAD', 'OPTIONS'],
  }),
);

hubApp.use((req, res, next) => {
  res.set('Referrer-Policy', 'no-referrer');
  // Nonce /app/* URLs change every rebuild; only root shell/meta are stable.
  const p = req.path;
  let cc: string;
  if (p.startsWith('/app/')) {
    cc = 'public, max-age=31536000, immutable';
  } else if (p === '/build-meta.json') {
    cc = 'no-store';
  } else if (p === '/' || p === '/index.html' || p.endsWith('.html')) {
    cc = 'no-cache';
  } else {
    cc = 'public, max-age=86400';
  }
  res.set('Cache-Control', cc);
  next();
});

hubApp.use(express.json());

// Top-level browser visits to the hub's HTML go to the player app instead. The
// player app embeds this same HTML in an iframe (Sec-Fetch-Dest: iframe), so
// only document navigations are redirected. A request on a `hub.*` host goes to
// the matching `player.*` host (hub.example.com -> player.example.com);
// any other host goes to the --redirect-html-to URL.
const redirectHtmlTo: string | undefined = args['redirect-html-to'];
function redirectTarget(req: express.Request): string {
  const host = req.get('Host') ?? '';
  if (host.startsWith('hub.')) {
    // Scheme-relative: the browser keeps the scheme it used for the hub (e.g.
    // https behind a TLS-terminating proxy) without trusting forwarded headers.
    const target = new URL(redirectHtmlTo!);
    return `//player.${host.slice('hub.'.length)}${target.pathname}${target.search}${target.hash}`;
  }
  return redirectHtmlTo!;
}
if (redirectHtmlTo) {
  hubApp.use((req, res, next) => {
    const p = req.path;
    const isHtml = p === '/' || p.endsWith('.html');
    if (
      (req.method === 'GET' || req.method === 'HEAD') &&
      isHtml &&
      req.get('Sec-Fetch-Dest') === 'document'
    ) {
      res.set('Cache-Control', 'no-store');
      res.redirect(302, redirectTarget(req));
      return;
    }
    next();
  });
}

if (args.dir) {
  hubApp.use(express.static(args.dir));
}

function sendSerializedWs(
  ws: WebSocket,
  type: string,
  serialized: string,
  onSent?: () => void,
  deferWhenGloballyFull = false,
): 'sent' | 'deferred' | 'closed' {
  if (ws.readyState !== WebSocket.OPEN) {
    logHub('send_ws_drop_not_open', { ws_id: wsId(ws), type, ready_state: ws.readyState });
    return 'closed';
  }
  const bytes = Buffer.byteLength(serialized);
  const queued = queuedHubBytes.get(ws) ?? 0;
  if (
    Math.max(queued, ws.bufferedAmount) + bytes > MAX_HUB_OUTBOUND_BYTES_PER_CONNECTION ||
    bytes > MAX_TOTAL_HUB_OUTBOUND_BYTES
  ) {
    logHub('send_ws_backpressure', { ws_id: wsId(ws), type, bytes, queued });
    ws.terminate();
    return 'closed';
  }
  const globalLimit =
    deferWhenGloballyFull && bytes <= MAX_HUB_ROSTER_OUTBOUND_BYTES
      ? MAX_HUB_ROSTER_OUTBOUND_BYTES
      : MAX_TOTAL_HUB_OUTBOUND_BYTES;
  if (totalQueuedHubBytes + bytes > globalLimit) {
    if (deferWhenGloballyFull) return 'deferred';
    logHub('send_ws_backpressure', { ws_id: wsId(ws), type, bytes, queued });
    ws.terminate();
    return 'closed';
  }
  queuedHubBytes.set(ws, queued + bytes);
  totalQueuedHubBytes += bytes;
  try {
    ws.send(serialized, (error) => {
      const current = queuedHubBytes.get(ws);
      if (current !== undefined) {
        const remaining = current - bytes;
        if (remaining > 0) queuedHubBytes.set(ws, remaining);
        else queuedHubBytes.delete(ws);
        totalQueuedHubBytes -= bytes;
      }
      if (error) logHub('send_ws_error', { ws_id: wsId(ws), type, error: error.message });
      flushDeferredHubUpdates();
      onSent?.();
    });
  } catch (error) {
    if (queued > 0) queuedHubBytes.set(ws, queued);
    else queuedHubBytes.delete(ws);
    totalQueuedHubBytes -= bytes;
    throw error;
  }
  logHubVerbose('send_ws_ok', { ws_id: wsId(ws), type });
  return 'sent';
}

function sendWs(ws: WebSocket, type: string, payload: unknown): void {
  sendSerializedWs(
    ws,
    type,
    JSON.stringify({ type, ...((payload as Record<string, unknown>) ?? {}) }),
  );
}

function definedBencodexFields(payload: unknown): Record<string, BencodexValue> {
  const out: Record<string, BencodexValue> = {};
  if (!payload || typeof payload !== 'object') return out;
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (value === undefined) continue;
    if (
      value === null ||
      typeof value === 'boolean' ||
      typeof value === 'bigint' ||
      typeof value === 'string' ||
      value instanceof Uint8Array
    ) {
      out[key] = value;
      continue;
    }
    if (typeof value === 'number' && Number.isSafeInteger(value)) {
      out[key] = BigInt(value);
      continue;
    }
    throw new Error(`unsupported bencodex payload field ${key}`);
  }
  return out;
}

function encodeGameOutbound(type: GameOutboundType, payload: unknown): Uint8Array {
  const fields = definedBencodexFields(payload);
  switch (type) {
    case 'relay':
      return encodeBencodex(
        definedBencodexFields({ t: 'R', f: fields.from, a: fields.alias, p: fields.payload }),
      );
    case 'keepalive':
      return encodeBencodex({ t: 'K' });
    case 'registered':
      return encodeBencodex(definedBencodexFields({ t: 'RG', pi: fields.player_id }));
    case 'advisory_start':
      return encodeBencodex(
        definedBencodexFields({
          t: 'AS',
          pi: fields.peer_id,
          pa: fields.peer_alias,
          ma: fields.my_amount,
          ta: fields.their_amount,
          ct: fields.channel_timeout,
          ut: fields.unroll_timeout,
        }),
      );
    case 'delivery_failure':
      return encodeBencodex(definedBencodexFields({ t: 'DF', to: fields.to }));
    case 'alias_updated':
      return encodeBencodex(definedBencodexFields({ t: 'AU', a: fields.alias }));
    case 'peer_available':
      return encodeBencodex(definedBencodexFields({ t: 'PA', pi: fields.player_id }));
    case 'peer_unavailable':
      return encodeBencodex(definedBencodexFields({ t: 'PU', pi: fields.player_id }));
    case 'hub_attention':
      return encodeBencodex({ t: 'HA' });
    case 'closed':
      return encodeBencodex({ t: 'CD' });
  }
}

function sendGameWs(ws: WebSocket, type: GameOutboundType, payload: unknown): boolean {
  if (ws.readyState !== WebSocket.OPEN) {
    logHub('send_game_ws_drop_not_open', { ws_id: wsId(ws), type, ready_state: ws.readyState });
    return false;
  }
  const encoded = encodeGameOutbound(type, payload);
  const trackedBytes = queuedGameBytes.get(ws) ?? 0;
  const destinationBytes = Math.max(trackedBytes, ws.bufferedAmount);
  if (
    destinationBytes + encoded.byteLength > MAX_GAME_OUTBOUND_BYTES_PER_CONNECTION ||
    totalQueuedGameBytes + encoded.byteLength > MAX_TOTAL_GAME_OUTBOUND_BYTES
  ) {
    logHub('send_game_ws_drop_backpressure', {
      ws_id: wsId(ws),
      type,
      message_bytes: encoded.byteLength,
      destination_bytes: destinationBytes,
      total_queued_bytes: totalQueuedGameBytes,
    });
    return false;
  }

  queuedGameBytes.set(ws, trackedBytes + encoded.byteLength);
  totalQueuedGameBytes += encoded.byteLength;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    const remaining = (queuedGameBytes.get(ws) ?? encoded.byteLength) - encoded.byteLength;
    if (remaining > 0) {
      queuedGameBytes.set(ws, remaining);
    } else {
      queuedGameBytes.delete(ws);
    }
    totalQueuedGameBytes = Math.max(0, totalQueuedGameBytes - encoded.byteLength);
  };
  try {
    ws.send(encoded, (error) => {
      release();
      if (error) {
        logHub('send_game_ws_error', { ws_id: wsId(ws), type, error: error.message });
      }
    });
  } catch (error) {
    release();
    throw error;
  }
  logHubVerbose('send_game_ws_ok', { ws_id: wsId(ws), type });
  return true;
}

function sendHubEvent(playerId: string, type: string, payload: unknown): void {
  const ws = hubConnections.get(playerId);
  if (!ws) {
    logHub('send_hub_event_drop_missing_ws', { player_id: playerId, type });
    return;
  }
  logHubVerbose('send_hub_event', { player_id: playerId, ws_id: wsId(ws), type });
  sendWs(ws, type, payload);
}

function aliasForPlayer(playerId: string): string {
  const liveAlias = hub.players[playerId]?.alias;
  if (liveAlias) return liveAlias;
  const sessionId = playerToSession.get(playerId);
  return sessionId ? (knownAliases.get(sessionId) ?? playerId) : playerId;
}

function normalizeAlias(alias: unknown): string | null {
  if (typeof alias !== 'string') return null;
  const trimmed = alias.trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > MAX_ALIAS_BYTES) return null;
  return trimmed;
}

function setKnownAlias(sessionId: string, playerId: string | undefined, alias: string): void {
  const changed = knownAliases.get(sessionId) !== alias;
  knownAliases.set(sessionId, alias);
  const player = playerId ? hub.players[playerId] : undefined;
  if (player) {
    player.alias = alias;
  }
  if (changed && playerId) {
    sendGameEvent(playerId, 'alias_updated', { alias });
  }
}

function removeCorrespondentEdge(a: string, b: string): void {
  const aPeers = recentCorrespondents.get(a);
  aPeers?.delete(b);
  if (aPeers?.size === 0) recentCorrespondents.delete(a);
  const bPeers = recentCorrespondents.get(b);
  bPeers?.delete(a);
  if (bPeers?.size === 0) recentCorrespondents.delete(b);
}

function trimCorrespondents(sessionId: string): void {
  const peers = recentCorrespondents.get(sessionId);
  while (peers && peers.size > MAX_RECENT_CORRESPONDENTS) {
    let oldestPeer: string | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [peerSessionId, lastRelayedAt] of peers) {
      if (lastRelayedAt < oldestAt) {
        oldestPeer = peerSessionId;
        oldestAt = lastRelayedAt;
      }
    }
    if (!oldestPeer) return;
    removeCorrespondentEdge(sessionId, oldestPeer);
  }
}

function rememberCorrespondence(a: string, b: string, now = Date.now()): void {
  if (a === b) return;
  const aPeers = recentCorrespondents.get(a) ?? new Map<string, number>();
  const bPeers = recentCorrespondents.get(b) ?? new Map<string, number>();
  recentCorrespondents.set(a, aPeers);
  recentCorrespondents.set(b, bPeers);
  aPeers.set(b, now);
  bPeers.set(a, now);
  trimCorrespondents(a);
  trimCorrespondents(b);
}

function pruneRecentCorrespondents(now: number): void {
  for (const [sessionId, peers] of [...recentCorrespondents]) {
    for (const [peerSessionId, lastRelayedAt] of [...peers]) {
      if (deadlineReached(lastRelayedAt, RECENT_CORRESPONDENT_TTL_MS, now)) {
        removeCorrespondentEdge(sessionId, peerSessionId);
      }
    }
  }
}

function notifyRecentCorrespondents(
  sessionId: string,
  playerId: string,
  type: 'peer_available' | 'peer_unavailable',
): void {
  const peers = recentCorrespondents.get(sessionId);
  if (!peers) return;
  const now = Date.now();
  for (const [peerSessionId, lastRelayedAt] of [...peers]) {
    if (deadlineReached(lastRelayedAt, RECENT_CORRESPONDENT_TTL_MS, now)) {
      removeCorrespondentEdge(sessionId, peerSessionId);
      continue;
    }
    const peerWs = gameConnections.get(peerSessionId);
    if (peerWs?.readyState === WebSocket.OPEN) {
      sendGameWs(peerWs, type, { player_id: playerIdToWire(playerId) });
    }
  }
}

function unbindGameConnection(ws: WebSocket): void {
  const meta = wsGameMeta.get(ws);
  if (!meta) return;
  if (gameConnections.get(meta.sessionId) !== ws) return;
  gameConnections.delete(meta.sessionId);
  logHub('game_connection_removed', {
    ws_id: wsId(ws),
    player_id: meta.playerId,
  });
  notifyRecentCorrespondents(meta.sessionId, meta.playerId, 'peer_unavailable');
  markRetainedSessionInactive(meta.playerId);
}

function replayPendingChallengesToPlayer(playerId: string): void {
  let outgoingChallengeId: string | null = null;
  for (const challenge of hub.challenges.values()) {
    if (challenge.from_id === playerId) outgoingChallengeId = challenge.id;
    if (challenge.target_id !== playerId) continue;
    const fromAlias = aliasForPlayer(challenge.from_id);
    sendHubEvent(playerId, 'challenge_received', {
      challenge_id: challenge.id,
      from_id: challenge.from_id,
      from_alias: fromAlias,
      challenger_amount: challenge.challenger_amount,
      target_amount: challenge.target_amount,
      channel_timeout: challenge.channel_timeout,
      unroll_timeout: challenge.unroll_timeout,
    });
  }
  sendHubEvent(playerId, 'challenge_outgoing', { challenge_id: outgoingChallengeId });
}

function sendGameEvent(playerId: string, type: GameOutboundType, payload: unknown): void {
  const sessionId = playerToSession.get(playerId);
  if (!sessionId) {
    logHub('send_game_event_drop_missing_session', { player_id: playerId, type });
    return;
  }
  const ws = gameConnections.get(sessionId);
  if (!ws) {
    logHub('send_game_event_drop_missing_ws', { player_id: playerId, type });
    return;
  }
  logHubVerbose('send_game_event', {
    player_id: playerId,
    ws_id: wsId(ws),
    type,
  });
  sendGameWs(ws, type, payload);
}

function withoutBusyReasons({ busy_reasons: _busyReasons, ...rest }: Player): Player {
  return rest;
}

let hubUpdateTimer: ReturnType<typeof setTimeout> | undefined;
let latestHubUpdate = '';
let latestPrivatePlayers = new Map<string, { start: number; end: number; serialized: string }>();
let hubUpdateVersion = 0;
const hubUpdateInFlight = new WeakSet<WebSocket>();
const deferredHubUpdates = new Map<WebSocket, string>();

function flushDeferredHubUpdates(): void {
  for (const [ws, playerId] of deferredHubUpdates) {
    deferredHubUpdates.delete(ws);
    sendLatestHubUpdate(playerId, ws);
    if (deferredHubUpdates.has(ws)) break;
  }
}

function sendLatestHubUpdate(playerId: string, ws: WebSocket): void {
  if (hubConnections.get(playerId) !== ws || hubUpdateInFlight.has(ws)) return;
  const ownPlayer = latestPrivatePlayers.get(playerId);
  const serialized = ownPlayer
    ? latestHubUpdate.slice(0, ownPlayer.start) +
      ownPlayer.serialized +
      latestHubUpdate.slice(ownPlayer.end)
    : latestHubUpdate;
  const version = hubUpdateVersion;
  hubUpdateInFlight.add(ws);
  const result = sendSerializedWs(
    ws,
    'hub_update',
    serialized,
    () => {
      hubUpdateInFlight.delete(ws);
      if (hubConnections.get(playerId) === ws && hubUpdateVersion > version) {
        sendLatestHubUpdate(playerId, ws);
      }
    },
    true,
  );
  if (result !== 'sent') hubUpdateInFlight.delete(ws);
  if (result === 'deferred') deferredHubUpdates.set(ws, playerId);
}

/** One current roster frame per socket; slow sockets skip superseded snapshots. */
function broadcastHubUpdate(): void {
  if (hubUpdateTimer) return;
  hubUpdateTimer = setTimeout(() => {
    hubUpdateTimer = undefined;
    const players = hub.getPlayers();
    const prefix = '{"type":"hub_update","players":[';
    const publicPlayers = players.map((player) => JSON.stringify(withoutBusyReasons(player)));
    const privatePlayers = new Map<string, { start: number; end: number; serialized: string }>();
    let start = prefix.length;
    for (const [index, player] of players.entries()) {
      const end = start + publicPlayers[index].length;
      if (player.busy_reasons) {
        privatePlayers.set(player.id, { start, end, serialized: JSON.stringify(player) });
      }
      start = end + 1;
    }
    latestHubUpdate = prefix + publicPlayers.join(',') + ']}';
    latestPrivatePlayers = privatePlayers;
    hubUpdateVersion += 1;
    for (const [playerId, ws] of hubConnections) {
      sendLatestHubUpdate(playerId, ws);
    }
  }, HUB_UPDATE_INTERVAL_MS);
}

function cancelPendingHubLeave(playerId: string): void {
  const timer = pendingHubLeaves.get(playerId);
  if (timer) {
    clearTimeout(timer);
    pendingHubLeaves.delete(playerId);
  }
}

function leaveHub(playerId: string): boolean {
  const removed = retirePlayerArtifacts(playerId, {
    retireIdentity: false,
    reason: 'hub_leave',
  });
  if (removed) {
    broadcastHubUpdate();
    return true;
  }
  return false;
}

function hasActiveGameConnection(playerId: string): boolean {
  const sessionId = playerToSession.get(playerId);
  if (!sessionId) return false;
  const ws = gameConnections.get(sessionId);
  return !!ws && ws.readyState === WebSocket.OPEN;
}

function cancelPlayerChallenges(playerId: string): void {
  const toCancel: Array<{ id: string; challenge: Challenge }> = [];
  for (const [id, challenge] of hub.challenges) {
    if (challenge.from_id === playerId || challenge.target_id === playerId) {
      toCancel.push({ id, challenge });
    }
  }
  for (const { id, challenge } of toCancel) {
    hub.removeChallenge(id);
    const resolution = { challenge_id: id, accepted: false };
    sendHubEvent(challenge.from_id, 'challenge_resolved', resolution);
    sendHubEvent(challenge.target_id, 'challenge_resolved', resolution);
    logHub('challenge_cancelled_on_sweep', {
      challenge_id: id,
      swept_player: playerId,
      challenger_id: challenge.from_id,
      target_id: challenge.target_id,
    });
  }
}

interface PlayerRetirement {
  sessionId?: string;
  retireIdentity: boolean;
  reason: string;
  now?: number;
}

/**
 * Synchronously retires every registry artifact owned by a player.
 *
 * Lobby departure keeps the retained identity available for reconnect. TTL and
 * capacity eviction additionally remove the identity, alias, and correspondent
 * graph. Challenge resolution notifications are emitted before references are
 * discarded so connected counterparts cannot retain stale challenge UI.
 */
function retirePlayerArtifacts(playerId: string, retirement: PlayerRetirement): boolean {
  const sessionId = retirement.sessionId ?? playerToSession.get(playerId);
  if (retirement.retireIdentity) {
    if (!sessionId || sessionToPlayer.get(sessionId) !== playerId) {
      throw new Error(`cannot retire inconsistent retained session for ${playerId}`);
    }
    if (retainedSessionHasPresence(sessionId, playerId)) {
      throw new Error(`cannot evict active retained session for ${playerId}`);
    }
  }

  cancelPlayerChallenges(playerId);
  const removedPlayer = hub.removePlayer(playerId);

  if (!retirement.retireIdentity) {
    markRetainedSessionInactive(playerId, retirement.now);
    return removedPlayer;
  }

  if (!sessionId) {
    throw new Error(`cannot retire missing retained session for ${playerId}`);
  }
  cancelPendingHubLeave(playerId);
  sessionToPlayer.delete(sessionId);
  playerToSession.delete(playerId);
  retentionTimeline.delete(sessionId);
  knownAliases.delete(sessionId);
  for (const peerSessionId of [...(recentCorrespondents.get(sessionId)?.keys() ?? [])]) {
    removeCorrespondentEdge(sessionId, peerSessionId);
  }
  logHub('session_evicted', { player_id: playerId, reason: retirement.reason });
  return removedPlayer;
}

function applyPlayerBusy(playerId: string, busy: boolean, reasons: BusyReason[] = []): void {
  const status = busy ? 'busy' : 'waiting';
  // Not in hub yet: busy is held on game meta and applied on join.
  if (!hub.setPlayerStatus(playerId, status, undefined, busy ? reasons : undefined)) {
    return;
  }
  if (busy) {
    cancelPlayerChallenges(playerId);
  }
}

// --- Hub channel handlers ---

function onHubJoin(ws: WebSocket, msg: Extract<HubInboundMessage, { type: 'join' }>): void {
  const { alias, session_id } = msg;
  const sessionId = sessionIdFromHub(session_id);
  if (!sessionId) {
    sendWs(ws, 'error', { error: 'Invalid hub session.' });
    return;
  }
  if (wsHubMeta.has(ws)) {
    sendWs(ws, 'error', { error: 'This hub socket has already joined.' });
    return;
  }

  const suppliedAlias = alias === undefined ? undefined : normalizeAlias(alias);
  if (alias !== undefined && !suppliedAlias) {
    sendWs(ws, 'error', { error: `Alias must be 1-${MAX_ALIAS_BYTES} UTF-8 bytes.` });
    return;
  }
  logHub('hub_join', { ws_id: wsId(ws), alias: suppliedAlias ?? null });
  const resolvedAlias = suppliedAlias ?? knownAliases.get(sessionId);
  if (!resolvedAlias) {
    sendWs(ws, 'error', { error: 'Missing lobby alias.' });
    return;
  }

  const existingPlayerId = sessionToPlayer.get(sessionId);
  if (
    (!existingPlayerId || !hub.players[existingPlayerId]) &&
    Object.keys(hub.players).length >= MAX_PLAYERS
  ) {
    sendWs(ws, 'error', { error: 'The hub player limit has been reached.' });
    return;
  }

  const playerId = ensureSession(sessionId);
  if (!playerId) {
    sendWs(ws, 'error', { error: 'The retained session limit has been reached.' });
    return;
  }
  wsHubMeta.set(ws, { playerId, sessionId });
  cancelPendingHubLeave(playerId);
  const previous = hubConnections.get(playerId);
  if (previous && previous !== ws) {
    try {
      previous.close(4001, 'replaced_by_new_connection');
    } catch {}
  }
  hubConnections.set(playerId, ws);

  if (!hub.players[playerId]) {
    hub.addPlayer({
      id: playerId,
      alias: resolvedAlias,
      status: 'waiting',
    });
  } else {
    hub.players[playerId].alias = resolvedAlias;
  }
  setKnownAlias(sessionId, playerId, resolvedAlias);
  sendWs(ws, 'joined', { id: playerId, alias: resolvedAlias });
  replayPendingChallengesToPlayer(playerId);
  broadcastHubUpdate();

  // If the game channel was already identified, apply busy status
  const gameWs = gameConnections.get(sessionId);
  if (gameWs) {
    const meta = wsGameMeta.get(gameWs);
    if (meta) meta.playerId = playerId;
    if (meta?.busy !== undefined) {
      applyPlayerBusy(playerId, meta.busy, meta.reasons);
      broadcastHubUpdate();
    }
  }
}

function onHubLeave(ws: WebSocket, _msg: Extract<HubInboundMessage, { type: 'leave' }>): void {
  const playerId = getHubSenderId(ws);
  if (!playerId) return;
  logHub('hub_leave', { player_id: playerId });
  cancelPendingHubLeave(playerId);
  leaveHub(playerId);
  sendWs(ws, 'hub_update', { players: hub.getPlayers().map(withoutBusyReasons) });
  if (hubConnections.get(playerId) === ws) {
    hubConnections.delete(playerId);
  }
  wsHubMeta.delete(ws);
}

function getHubSenderId(ws: WebSocket): string | undefined {
  return wsHubMeta.get(ws)?.playerId;
}

const MAX_AMOUNT_MOJOS = 1_000_000_000_000_000_000n; // 1,000,000 XCH — sanity cap, not a business limit

function validateAmount(raw: string | undefined): string | null {
  if (!raw || !/^[1-9][0-9]{0,18}$/.test(raw)) return 'Invalid amount: must be a positive integer.';
  if (BigInt(raw) > MAX_AMOUNT_MOJOS) return 'Amount exceeds sanity limit.';
  return null;
}

const MIN_TIMEOUT_BLOCKS = timeoutBounds.sessionTimeoutBlocks.min;
const MAX_TIMEOUT_BLOCKS = timeoutBounds.sessionTimeoutBlocks.max;

function validateTimeout(raw: string | undefined, label: string): string | null {
  if (raw === undefined) return null;
  if (!/^[0-9]{1,3}$/.test(raw)) {
    return `${label} must be an integer between ${MIN_TIMEOUT_BLOCKS} and ${MAX_TIMEOUT_BLOCKS}.`;
  }
  const n = BigInt(raw);
  if (n < BigInt(MIN_TIMEOUT_BLOCKS) || n > BigInt(MAX_TIMEOUT_BLOCKS)) {
    return `${label} must be an integer between ${MIN_TIMEOUT_BLOCKS} and ${MAX_TIMEOUT_BLOCKS}.`;
  }
  return null;
}

function onChallenge(ws: WebSocket, msg: Extract<HubInboundMessage, { type: 'challenge' }>): void {
  const senderId = getHubSenderId(ws);
  const { target_id, challenger_amount, target_amount } = msg;
  logHub('challenge_received', {
    ws_id: wsId(ws),
    sender_id: senderId ?? null,
    target_id,
    challenger_amount: challenger_amount ?? '100',
    target_amount: target_amount ?? '100',
  });
  const fromPlayer = senderId ? hub.players[senderId] : undefined;
  if (!fromPlayer) {
    logHub('challenge_drop_unknown_sender', { sender_id: senderId ?? null, target_id });
    sendWs(ws, 'error', { error: 'Unknown challenger. Rejoin hub and retry.' });
    sendWs(ws, 'challenge_resolved', { challenge_id: null, accepted: false });
    return;
  }
  if (target_id === senderId) {
    logHub('challenge_drop_self', { sender_id: senderId });
    sendWs(ws, 'error', { error: 'Cannot challenge yourself.' });
    sendWs(ws, 'challenge_resolved', { challenge_id: null, accepted: false });
    return;
  }
  const targetPlayer = hub.players[target_id];
  if (!targetPlayer) {
    logHub('challenge_drop_unknown_target', { sender_id: senderId, target_id });
    sendWs(ws, 'error', { error: 'Unknown target.' });
    sendWs(ws, 'challenge_resolved', { challenge_id: null, accepted: false });
    return;
  }
  if (!hasActiveGameConnection(target_id)) {
    logHub('challenge_drop_target_no_game_conn', { sender_id: senderId, target_id });
    sendWs(ws, 'error', { error: 'Peer is not connected.' });
    sendWs(ws, 'challenge_resolved', { challenge_id: null, accepted: false });
    return;
  }
  if (fromPlayer.status !== 'waiting') {
    logHub('challenge_drop_sender_unavailable', {
      sender_id: senderId,
      target_id,
      status: fromPlayer.status,
    });
    sendWs(ws, 'error', { error: 'You are in an active session. Finish it first.' });
    sendWs(ws, 'challenge_resolved', { challenge_id: null, accepted: false });
    return;
  }
  if (targetPlayer.status !== 'waiting') {
    logHub('challenge_drop_target_unavailable', {
      sender_id: senderId,
      target_id,
      status: targetPlayer.status,
    });
    sendWs(ws, 'error', { error: 'That player is in an active session.' });
    sendWs(ws, 'challenge_resolved', { challenge_id: null, accepted: false });
    return;
  }

  const challengerErr = validateAmount(challenger_amount);
  if (challengerErr) {
    sendWs(ws, 'error', { error: challengerErr });
    sendWs(ws, 'challenge_resolved', { challenge_id: null, accepted: false });
    return;
  }
  const targetErr = validateAmount(target_amount);
  if (targetErr) {
    sendWs(ws, 'error', { error: targetErr });
    sendWs(ws, 'challenge_resolved', { challenge_id: null, accepted: false });
    return;
  }

  const channelTimeoutErr = validateTimeout(msg.channel_timeout, 'Channel timeout');
  if (channelTimeoutErr) {
    sendWs(ws, 'error', { error: channelTimeoutErr });
    sendWs(ws, 'challenge_resolved', { challenge_id: null, accepted: false });
    return;
  }
  const unrollTimeoutErr = validateTimeout(msg.unroll_timeout, 'Unroll timeout');
  if (unrollTimeoutErr) {
    sendWs(ws, 'error', { error: unrollTimeoutErr });
    sendWs(ws, 'challenge_resolved', { challenge_id: null, accepted: false });
    return;
  }

  if (hub.challenges.size >= MAX_CHALLENGES) {
    logHub('challenge_drop_global_limit', {
      sender_id: senderId,
      target_id,
      limit: MAX_CHALLENGES,
    });
    sendWs(ws, 'error', { error: 'The hub has too many pending challenges. Retry later.' });
    sendWs(ws, 'challenge_resolved', { challenge_id: null, accepted: false });
    return;
  }
  if (hub.findChallenge(fromPlayer.id, target_id)) {
    logHub('challenge_drop_duplicate', { sender_id: senderId, target_id });
    sendWs(ws, 'error', { error: 'You already challenged that player.' });
    sendWs(ws, 'challenge_resolved', { challenge_id: null, accepted: false });
    return;
  }
  if (hub.countChallengesFrom(fromPlayer.id) >= MAX_PENDING_CHALLENGES_PER_PLAYER) {
    logHub('challenge_drop_player_limit', {
      sender_id: senderId,
      target_id,
      limit: MAX_PENDING_CHALLENGES_PER_PLAYER,
    });
    sendWs(ws, 'error', { error: 'Too many pending challenges.' });
    sendWs(ws, 'challenge_resolved', { challenge_id: null, accepted: false });
    return;
  }
  if (hub.countChallengesTo(target_id) >= MAX_INCOMING_CHALLENGES_PER_PLAYER) {
    logHub('challenge_drop_target_limit', {
      sender_id: senderId,
      target_id,
      limit: MAX_INCOMING_CHALLENGES_PER_PLAYER,
    });
    sendWs(ws, 'error', {
      error: 'That player has too many pending challenges. Retry later.',
    });
    sendWs(ws, 'challenge_resolved', { challenge_id: null, accepted: false });
    return;
  }
  const challenge = hub.createChallenge(
    fromPlayer.id,
    target_id,
    challenger_amount,
    target_amount,
    msg.channel_timeout,
    msg.unroll_timeout,
  );

  sendHubEvent(target_id, 'challenge_received', {
    challenge_id: challenge.id,
    from_id: fromPlayer.id,
    from_alias: fromPlayer.alias,
    challenger_amount: challenge.challenger_amount,
    target_amount: challenge.target_amount,
    channel_timeout: challenge.channel_timeout,
    unroll_timeout: challenge.unroll_timeout,
  });
  sendWs(ws, 'challenge_outgoing', { challenge_id: challenge.id });
  sendGameEvent(target_id, 'hub_attention', {});
}

function onChallengeAccept(
  ws: WebSocket,
  msg: Extract<HubInboundMessage, { type: 'challenge_accept' }>,
): void {
  const accepter_id = getHubSenderId(ws);
  const { challenge_id } = msg;
  const challenge = hub.getChallenge(challenge_id);
  if (!challenge || !accepter_id || accepter_id !== challenge.target_id) {
    logHub('challenge_accept_drop_invalid_accepter', {
      ws_id: wsId(ws),
      challenge_id,
      accepter_id: accepter_id ?? null,
      expected_target_id: challenge?.target_id ?? null,
    });
    sendWs(ws, 'error', { error: 'Invalid or unknown challenge accept.' });
    sendWs(ws, 'challenge_resolved', { challenge_id: challenge_id ?? null, accepted: false });
    return;
  }
  const challenger = hub.players[challenge.from_id];
  const accepter = hub.players[challenge.target_id];
  if (challenger?.status !== 'waiting' || accepter?.status !== 'waiting') {
    logHub('challenge_accept_drop_player_unavailable', {
      challenge_id,
      challenger_status: challenger?.status ?? null,
      accepter_status: accepter?.status ?? null,
    });
    hub.removeChallenge(challenge_id);
    sendWs(ws, 'error', { error: 'One or both players are no longer available.' });
    sendWs(ws, 'challenge_resolved', { challenge_id, accepted: false });
    sendHubEvent(challenge.from_id, 'challenge_resolved', { challenge_id, accepted: false });
    return;
  }
  if (!hasActiveGameConnection(challenge.from_id) || !hasActiveGameConnection(accepter_id)) {
    logHub('challenge_accept_drop_missing_game_conn', {
      challenge_id,
      challenger_connected: hasActiveGameConnection(challenge.from_id),
      accepter_connected: hasActiveGameConnection(accepter_id),
    });
    hub.removeChallenge(challenge_id);
    const errorMsg = 'Game connection not available for both players.';
    sendWs(ws, 'error', { error: errorMsg });
    sendWs(ws, 'challenge_resolved', { challenge_id, accepted: false });
    sendHubEvent(challenge.from_id, 'error', { error: errorMsg });
    sendHubEvent(challenge.from_id, 'challenge_resolved', { challenge_id, accepted: false });
    return;
  }

  hub.removeChallenge(challenge_id);
  // The clients are authoritative for busy state. The hub only cleans up
  // challenge records it knows are now stale.
  cancelPlayerChallenges(challenge.target_id);
  cancelPlayerChallenges(challenge.from_id);
  broadcastHubUpdate();
  logHub('challenge_accepted_advisory', {
    challenge_id,
    initiator_id: challenge.from_id,
    target_id: challenge.target_id,
    challenger_amount: challenge.challenger_amount,
    target_amount: challenge.target_amount,
  });

  const challengerAlias = hub.players[challenge.from_id]?.alias ?? challenge.from_id;

  // Notify both hub sides that the challenge was accepted.
  sendHubEvent(challenge.from_id, 'challenge_resolved', {
    challenge_id,
    accepted: true,
  });
  sendWs(ws, 'challenge_resolved', {
    challenge_id,
    accepted: true,
  });

  // Send advisory_start to the ACCEPTER (target) who becomes the initiator.
  // Map to the accepter's perspective: my_amount = target_amount, their_amount = challenger_amount.
  const advisoryPayload: Record<string, unknown> = {
    peer_id: playerIdToWire(challenge.from_id),
    peer_alias: challengerAlias,
    my_amount: BigInt(challenge.target_amount),
    their_amount: BigInt(challenge.challenger_amount),
  };
  if (challenge.channel_timeout) {
    advisoryPayload.channel_timeout = BigInt(challenge.channel_timeout);
  }
  if (challenge.unroll_timeout) {
    advisoryPayload.unroll_timeout = BigInt(challenge.unroll_timeout);
  }
  sendGameEvent(challenge.target_id, 'advisory_start', advisoryPayload);
}

function onChallengeDecline(
  ws: WebSocket,
  msg: Extract<HubInboundMessage, { type: 'challenge_decline' }>,
): void {
  const playerId = getHubSenderId(ws);
  const challenge = hub.getChallenge(msg.challenge_id);
  if (!challenge || !playerId || challenge.target_id !== playerId) {
    logHub('challenge_decline_drop_missing', { challenge_id: msg.challenge_id });
    return;
  }
  logHub('challenge_declined', {
    challenge_id: msg.challenge_id,
    challenger_id: challenge.from_id,
    target_id: challenge.target_id,
  });
  hub.removeChallenge(msg.challenge_id);
  sendHubEvent(challenge.from_id, 'challenge_resolved', {
    challenge_id: msg.challenge_id,
    accepted: false,
  });
  sendWs(ws, 'challenge_resolved', {
    challenge_id: msg.challenge_id,
    accepted: false,
  });
}

function onChallengeCancel(
  ws: WebSocket,
  _msg: Extract<HubInboundMessage, { type: 'challenge_cancel' }>,
): void {
  const senderId = getHubSenderId(ws);
  if (!senderId) return;
  const toCancel: Array<{ id: string; challenge: Challenge }> = [];
  for (const [id, challenge] of hub.challenges) {
    if (challenge.from_id === senderId) {
      toCancel.push({ id, challenge });
    }
  }
  if (toCancel.length === 0) return;
  for (const { id, challenge } of toCancel) {
    logHub('challenge_cancelled', {
      challenge_id: id,
      challenger_id: senderId,
      target_id: challenge.target_id,
    });
    hub.removeChallenge(id);
    sendHubEvent(challenge.target_id, 'challenge_resolved', { challenge_id: id, accepted: false });
    sendWs(ws, 'challenge_resolved', { challenge_id: id, accepted: false });
  }
}

function onChangeAlias(
  ws: WebSocket,
  msg: Extract<HubInboundMessage, { type: 'change_alias' }>,
): void {
  const meta = wsHubMeta.get(ws);
  if (!meta) return;
  const playerId = meta.playerId;
  const alias = normalizeAlias(msg.newAlias);
  if (!alias) {
    sendWs(ws, 'error', { error: `Alias must be 1-${MAX_ALIAS_BYTES} UTF-8 bytes.` });
    return;
  }
  logHub('alias_change', { ws_id: wsId(ws), player_id: playerId, new_alias: alias });
  setKnownAlias(meta.sessionId, playerId, alias);
  broadcastHubUpdate();
}

function onGetAlias(ws: WebSocket, msg: Extract<HubInboundMessage, { type: 'get_alias' }>): void {
  const sessionId = sessionIdFromHub(msg.session_id);
  if (!sessionId) {
    sendWs(ws, 'error', { error: 'Invalid hub session.' });
    return;
  }
  const alias = knownAliases.get(sessionId) ?? null;
  logHubVerbose('get_alias', {
    ws_id: wsId(ws),
    found: alias !== null,
  });
  sendWs(ws, 'alias_result', { alias });
}

function onSetAlias(ws: WebSocket, msg: Extract<HubInboundMessage, { type: 'set_alias' }>): void {
  const boundSessionId = wsHubMeta.get(ws)?.sessionId;
  const sessionId =
    msg.session_id === undefined ? boundSessionId : sessionIdFromHub(msg.session_id);
  if (!sessionId) {
    sendWs(ws, 'error', { error: 'Invalid hub session.' });
    return;
  }
  const playerId = sessionToPlayer.get(sessionId);
  if (!playerId) {
    sendWs(ws, 'error', { error: 'Unknown hub session.' });
    return;
  }
  const alias = normalizeAlias(msg.alias);
  if (!alias) {
    sendWs(ws, 'error', { error: `Alias must be 1-${MAX_ALIAS_BYTES} UTF-8 bytes.` });
    return;
  }
  logHub('set_alias', {
    ws_id: wsId(ws),
    player_id: playerId,
    alias,
  });
  setKnownAlias(sessionId, playerId, alias);
  if (hub.players[playerId]) broadcastHubUpdate();
  sendWs(ws, 'alias_result', { alias });
}

// --- Game channel handlers ---

function onIdentify(ws: WebSocket, msg: Extract<GameInboundMessage, { type: 'identify' }>): void {
  if (wsGameMeta.has(ws)) {
    logHub('identify_drop_already_identified', { ws_id: wsId(ws) });
    ws.close(4003, 'already_identified');
    return;
  }
  const playerId = ensureSession(msg.session_id);
  if (!playerId) {
    logHub('identify_rejected_session_limit', { ws_id: wsId(ws) });
    ws.close(4009, 'session_limit');
    return;
  }
  logHub('identify', {
    ws_id: wsId(ws),
    player_id: playerId,
  });
  const previousGameConn = gameConnections.get(msg.session_id);
  if (previousGameConn && previousGameConn !== ws) {
    logHub('game_connection_replaced', {
      ws_id: wsId(previousGameConn),
      player_id: playerId,
    });
    try {
      previousGameConn.close(4001, 'replaced_by_new_connection');
    } catch {}
  }
  wsGameMeta.set(ws, { sessionId: msg.session_id, playerId, busy: msg.busy, reasons: msg.reasons });
  gameConnections.set(msg.session_id, ws);

  // Apply busy status if hub player exists
  if (msg.busy !== undefined && hub.players[playerId]) {
    applyPlayerBusy(playerId, msg.busy, msg.reasons);
    broadcastHubUpdate();
  }

  sendGameWs(ws, 'registered', { player_id: playerIdToWire(playerId) });
  const alias = knownAliases.get(msg.session_id);
  if (alias) {
    sendGameWs(ws, 'alias_updated', { alias });
  }
  notifyRecentCorrespondents(msg.session_id, playerId, 'peer_available');
  logHub('identify_registered', {
    ws_id: wsId(ws),
    player_id: playerId,
  });
}

function onGameRelay(ws: WebSocket, targetId: string, payload: Uint8Array): void {
  const meta = wsGameMeta.get(ws);
  if (!meta?.playerId) {
    logHub('game_relay_drop_no_player', { ws_id: wsId(ws) });
    return;
  }

  const targetSessionId = playerToSession.get(targetId);
  if (targetSessionId) {
    rememberCorrespondence(meta.sessionId, targetSessionId);
  }
  const targetWs = targetSessionId ? gameConnections.get(targetSessionId) : undefined;

  if (!targetWs || targetWs.readyState !== WebSocket.OPEN) {
    logHub('game_relay_delivery_failure', {
      from: meta.playerId,
      to: targetId,
      reason: targetSessionId ? 'peer_offline' : 'unknown_peer',
    });
    sendGameWs(ws, 'delivery_failure', { to: playerIdToWire(targetId) });
    return;
  }

  const fromAlias = aliasForPlayer(meta.playerId);
  const delivered = sendGameWs(targetWs, 'relay', {
    from: playerIdToWire(meta.playerId),
    alias: fromAlias,
    payload,
  });
  if (!delivered) {
    sendGameWs(ws, 'delivery_failure', { to: playerIdToWire(targetId) });
    return;
  }
  logHubVerbose('game_relay', {
    from: meta.playerId,
    to: targetId,
    payload_bytes: payload.byteLength,
  });
}

function onGameClose(ws: WebSocket): void {
  const meta = wsGameMeta.get(ws);
  if (!meta) {
    logHub('game_close_drop_unidentified', { ws_id: wsId(ws) });
    return;
  }
  const playerId = meta.playerId;
  logHub('game_close', { player_id: playerId });
  sendGameEvent(playerId, 'closed', {});
}

function onSetBusy(ws: WebSocket, msg: Extract<GameInboundMessage, { type: 'set_busy' }>): void {
  const meta = wsGameMeta.get(ws);
  if (!meta) {
    logHub('set_busy_drop_unidentified', { ws_id: wsId(ws) });
    return;
  }
  const playerId = meta.playerId;
  meta.busy = msg.busy;
  meta.reasons = msg.reasons;
  logHub('set_busy', { player_id: playerId, busy: msg.busy, reasons: msg.reasons });
  applyPlayerBusy(playerId, msg.busy, msg.reasons);
  broadcastHubUpdate();
}

// --- Message parsing ---

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function parseHubInbound(raw: string): HubInboundMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const msg = parsed as Record<string, unknown>;
  const { type } = msg;
  switch (type) {
    case 'join': {
      const { id, alias, session_id } = msg;
      if (!isOptionalString(id) || !isOptionalString(alias) || !isOptionalString(session_id)) {
        return null;
      }
      return { type, id, alias, session_id };
    }
    case 'leave':
      if (!isOptionalString(msg.id)) return null;
      return { type, id: msg.id };
    case 'challenge': {
      const {
        from_id,
        target_id,
        challenger_amount,
        target_amount,
        channel_timeout,
        unroll_timeout,
      } = msg;
      if (
        !isOptionalString(from_id) ||
        typeof target_id !== 'string' ||
        typeof challenger_amount !== 'string' ||
        typeof target_amount !== 'string' ||
        !isOptionalString(channel_timeout) ||
        !isOptionalString(unroll_timeout)
      ) {
        return null;
      }
      return {
        type,
        from_id,
        target_id,
        challenger_amount,
        target_amount,
        channel_timeout,
        unroll_timeout,
      };
    }
    case 'challenge_accept': {
      const { challenge_id, accepter_id } = msg;
      if (typeof challenge_id !== 'string' || !isOptionalString(accepter_id)) return null;
      return { type, challenge_id, accepter_id };
    }
    case 'challenge_decline':
      if (typeof msg.challenge_id !== 'string') return null;
      return { type, challenge_id: msg.challenge_id };
    case 'challenge_cancel':
      if (!isOptionalString(msg.from_id)) return null;
      return { type, from_id: msg.from_id };
    case 'change_alias': {
      const { id, newAlias } = msg;
      if (!isOptionalString(id) || typeof newAlias !== 'string') return null;
      return { type, id, newAlias };
    }
    case 'get_alias': {
      const { id, session_id } = msg;
      if (!isOptionalString(id) || !isOptionalString(session_id)) return null;
      return { type, id, session_id };
    }
    case 'set_alias': {
      const { id, session_id, alias } = msg;
      if (!isOptionalString(id) || !isOptionalString(session_id) || typeof alias !== 'string') {
        return null;
      }
      return { type, id, session_id, alias };
    }
    case 'keepalive':
      return { type };
    default:
      return null;
  }
}

function rawDataToBuffer(message: RawData): Buffer {
  if (Buffer.isBuffer(message)) return message;
  if (Array.isArray(message)) return Buffer.concat(message);
  return Buffer.from(message);
}

function parseGameInbound(raw: Buffer): GameInboundMessage | null {
  try {
    const decoded = decodeBencodex(raw);
    if (!isDictionary(decoded)) return null;
    const tag = getText(decoded, 't');
    if (!tag) return null;
    switch (tag) {
      case 'I':
        return {
          type: 'identify',
          session_id: sessionIdFromWire(requireFixedBytes(decoded, 'si', SESSION_ID_BYTES)),
          busy: getBoolean(decoded, 'b'),
          reasons: normalizeBusyReasons(decoded.get('br')),
        };
      case 'SB': {
        const busy = getBoolean(decoded, 'b');
        if (busy === undefined) return null;
        return {
          type: 'set_busy',
          busy,
          reasons: normalizeBusyReasons(decoded.get('br')),
        };
      }
      case 'R':
        return {
          type: 'relay',
          to: playerIdFromWire(requireFixedBytes(decoded, 'to', PLAYER_ID_BYTES)),
          payload: requireByteString(decoded, 'p'),
        };
      case 'C':
        return { type: 'close' };
      case 'K':
        return { type: 'keepalive' };
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function setupHubKeepalive(ws: WebSocket): void {
  const kaTimer = setInterval(() => {
    if (ws.readyState === ws.OPEN) {
      sendWs(ws, 'keepalive', {});
    }
  }, 15_000);
  wsKeepaliveTimers.set(ws, kaTimer);
}

function setupGameKeepalive(ws: WebSocket): void {
  const kaTimer = setInterval(() => {
    if (ws.readyState === ws.OPEN) {
      sendGameWs(ws, 'keepalive', {});
    }
  }, GAME_KEEPALIVE_INTERVAL_MS);
  wsKeepaliveTimers.set(ws, kaTimer);
}

function clearKeepalive(ws: WebSocket): void {
  const timer = wsKeepaliveTimers.get(ws);
  if (timer) {
    clearInterval(timer);
    wsKeepaliveTimers.delete(ws);
  }
}

// --- Hub WebSocket server ---

hubWsServer.on('connection', (ws) => {
  const currentWsId = wsId(ws);
  wsLastActivity.set(ws, Date.now());
  logHub('hub_ws_connected', { ws_id: currentWsId });
  setupHubKeepalive(ws);

  ws.on('message', (message) => {
    try {
      wsLastActivity.set(ws, Date.now());
      if (closeIfRateLimited(ws, rawDataByteLength(message), HUB_RATE_LIMIT, 'hub')) return;
      const text = typeof message === 'string' ? message : message.toString();
      const parsed = parseHubInbound(text);
      if (!parsed) {
        logHub('hub_ws_message_parse_drop', { ws_id: currentWsId, bytes: text.length });
        return;
      }
      logHubVerbose('hub_ws_message', {
        ws_id: currentWsId,
        type: parsed.type,
        bytes: text.length,
      });

      switch (parsed.type) {
        case 'join':
          onHubJoin(ws, parsed);
          break;
        case 'leave':
          onHubLeave(ws, parsed);
          break;
        case 'challenge':
          onChallenge(ws, parsed);
          break;
        case 'challenge_accept':
          onChallengeAccept(ws, parsed);
          break;
        case 'challenge_decline':
          onChallengeDecline(ws, parsed);
          break;
        case 'challenge_cancel':
          onChallengeCancel(ws, parsed);
          break;
        case 'change_alias':
          onChangeAlias(ws, parsed);
          break;
        case 'get_alias':
          onGetAlias(ws, parsed);
          break;
        case 'set_alias':
          onSetAlias(ws, parsed);
          break;
        case 'keepalive':
          break;
        default:
          break;
      }
    } catch (error) {
      logHub('hub_ws_message_error', {
        ws_id: currentWsId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      ws.terminate();
    }
  });

  ws.on('error', (err) => {
    logHub('hub_ws_error', { ws_id: currentWsId, error: err.message });
  });

  ws.on('close', (code, reason) => {
    clearKeepalive(ws);
    deferredHubUpdates.delete(ws);
    logHub('hub_ws_closed', { ws_id: currentWsId, code, reason: reason.toString() });
    const hubMeta = wsHubMeta.get(ws);
    if (hubMeta) {
      const playerId = hubMeta.playerId;
      if (hubConnections.get(playerId) === ws) {
        hubConnections.delete(playerId);
      }
      cancelPendingHubLeave(playerId);
      if (!shuttingDown) {
        const timer = setTimeout(() => {
          pendingHubLeaves.delete(playerId);
          if (!hubConnections.has(playerId)) {
            logHub('hub_grace_timeout_leave', { player_id: playerId });
            leaveHub(playerId);
          }
        }, HUB_DISCONNECT_GRACE_MS);
        pendingHubLeaves.set(playerId, timer);
      }
    }
  });
});

// --- Game WebSocket server ---

gameWsServer.on('connection', (ws) => {
  const currentWsId = wsId(ws);
  wsLastActivity.set(ws, Date.now());
  logHub('game_ws_connected', { ws_id: currentWsId });
  setupGameKeepalive(ws);

  ws.on('message', (message, isBinary) => {
    try {
      wsLastActivity.set(ws, Date.now());
      if (closeIfRateLimited(ws, rawDataByteLength(message), GAME_RATE_LIMIT, 'game')) return;
      const buf = rawDataToBuffer(message);

      if (!isBinary) {
        const text = typeof message === 'string' ? message : message.toString();
        logHub('game_ws_text_frame_drop', { ws_id: currentWsId, bytes: text.length });
        return;
      }

      const parsed = parseGameInbound(buf);
      if (!parsed) {
        logHub('game_ws_message_parse_drop', { ws_id: currentWsId, bytes: buf.byteLength });
        return;
      }
      logHubVerbose('game_ws_message', {
        ws_id: currentWsId,
        type: parsed.type,
        bytes: buf.byteLength,
      });

      switch (parsed.type) {
        case 'identify':
          onIdentify(ws, parsed);
          break;
        case 'close':
          onGameClose(ws);
          break;
        case 'set_busy':
          onSetBusy(ws, parsed);
          break;
        case 'relay':
          onGameRelay(ws, parsed.to, parsed.payload);
          break;
        case 'keepalive':
          break;
        default:
          break;
      }
    } catch (error) {
      logHub('game_ws_message_error', {
        ws_id: currentWsId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      ws.terminate();
    }
  });

  ws.on('error', (err) => {
    logHub('game_ws_error', { ws_id: currentWsId, error: err.message });
  });

  ws.on('close', (code, reason) => {
    clearKeepalive(ws);
    logHub('game_ws_closed', { ws_id: currentWsId, code, reason: reason.toString() });
    unbindGameConnection(ws);
  });
});

// --- Sweep / liveness ---

function sweepHubConnections(now: number): boolean {
  let changed = false;
  const expired: string[] = [];
  for (const [playerId, ws] of hubConnections) {
    const lastSeen = wsLastActivity.get(ws) ?? 0;
    if (now - lastSeen > CONNECTION_TTL_MS) {
      expired.push(playerId);
    }
  }
  for (const playerId of expired) {
    const ws = hubConnections.get(playerId);
    if (ws) {
      logHub('hub_sweep_expired', { player_id: playerId, ws_id: wsId(ws) });
      try {
        ws.close(4002, 'idle_timeout');
      } catch {}
    }
    hubConnections.delete(playerId);
    cancelPendingHubLeave(playerId);
    if (
      retirePlayerArtifacts(playerId, {
        retireIdentity: false,
        reason: 'hub_idle_timeout',
        now,
      })
    ) {
      changed = true;
    }
  }
  return changed;
}

function sweepGameConnections(now: number): void {
  const expired: string[] = [];
  for (const [sessionId, ws] of gameConnections) {
    const lastSeen = wsLastActivity.get(ws) ?? 0;
    if (now - lastSeen > CONNECTION_TTL_MS) {
      expired.push(sessionId);
    }
  }
  for (const sessionId of expired) {
    const ws = gameConnections.get(sessionId);
    const meta = ws ? wsGameMeta.get(ws) : undefined;
    const playerId = meta?.playerId;
    logHub('game_sweep_expired', {
      player_id: playerId ?? null,
      ws_id: ws ? wsId(ws) : null,
    });
    if (ws) {
      unbindGameConnection(ws);
      try {
        ws.close(4002, 'idle_timeout');
      } catch {}
    } else {
      gameConnections.delete(sessionId);
    }
  }
}

function pruneConnectionAttemptBudgets(now: number): void {
  for (const [ip, budget] of connectionAttemptsByIp) {
    if (now - budget.windowStartedAt >= RATE_WINDOW_MS) {
      connectionAttemptsByIp.delete(ip);
    }
  }
}

const sweepTimer = setInterval(() => {
  const now = Date.now();
  const hubChanged = sweepHubConnections(now);
  sweepGameConnections(now);
  pruneConnectionAttemptBudgets(now);
  pruneRecentCorrespondents(now);
  pruneRetainedSessions();
  if (hubChanged) {
    broadcastHubUpdate();
  }
  logHubVerbose('state_snapshot', {
    players: Object.keys(hub.players).length,
    challenges: hub.challenges.size,
    hub_connections: hubConnections.size,
    game_connections: gameConnections.size,
    pending_hub_leaves: pendingHubLeaves.size,
    session_to_player: sessionToPlayer.size,
    player_to_session: playerToSession.size,
    session_last_used_at: retentionTimeline.size,
    recent_correspondent_sessions: recentCorrespondents.size,
  });
}, SWEEP_INTERVAL_MS);

const port = process.env.PORT || 5801;
httpServer.keepAliveTimeout = 5_000;
httpServer.headersTimeout = 6_000;
// HUB_LISTEN_HOST narrows the bind address, as tools/try-bundle-run.sh does
// to keep a pull request's hub off the local network. Default: all interfaces.
const host = process.env.HUB_LISTEN_HOST || '::';
httpServer.listen({ host, port }, () => {
  const address = httpServer.address();
  const listeningPort = typeof address === 'object' && address ? address.port : port;
  console.log(`Server running on port ${listeningPort}`);
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; shutting down`);
  clearInterval(sweepTimer);
  for (const timer of pendingHubLeaves.values()) clearTimeout(timer);
  pendingHubLeaves.clear();

  for (const ws of [...hubWsServer.clients, ...gameWsServer.clients]) {
    try {
      ws.close(1001, 'server_shutdown');
    } catch {}
  }

  let pendingClosures = 3;
  const deadline = setTimeout(() => {
    for (const ws of [...hubWsServer.clients, ...gameWsServer.clients]) {
      try {
        ws.terminate();
      } catch {}
    }
    httpServer.closeAllConnections?.();
    process.exit();
  }, 5_000);
  const closed = (err?: Error): void => {
    if (err) {
      console.error(`Shutdown failed: ${err.message}`);
      process.exitCode = 1;
    }
    pendingClosures -= 1;
    if (pendingClosures === 0) {
      clearTimeout(deadline);
    }
  };

  hubWsServer.close(closed);
  gameWsServer.close(closed);
  httpServer.close(closed);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
