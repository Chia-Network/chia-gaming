import { useEffect, useRef, useState } from 'react';
import type { GameMountView } from '../../host';
import type { KrunkHand } from './serialize';

const WORD_LEN = 5;
const MAX_GUESSES = 5;
const FORMAT_VERSION = 1;
const HEADER_BYTES = 12;

/**
 * The receiving host drops ephemeral frames above 25 a second (burst 40), so
 * this sends at most about 16. Faster typing is coalesced.
 */
const SEND_INTERVAL_MS = 60;
const RETRY_INTERVAL_MS = 1000;
/** Repeats letters that are showing, in case the opponent has reloaded. */
const REPEAT_INTERVAL_MS = 5000;
/**
 * Clearing the letters is repeated this many times, so one lost frame cannot
 * leave deleted letters on the opponent's screen. It then stops, since an
 * empty draft shows nothing to a reloaded opponent either.
 */
const CLEAR_REPEATS = 2;
/**
 * Skipped sequence numbers and sender restarts a receiver tolerates in one
 * hand. Honest senders skip only when typing outpaces the send interval, when
 * a frame cannot be sent, or when they reload.
 */
export const MAX_KRUNK_LIVE_GAPS = 40;

/**
 * What a guesser is entering but has not played: complete guesses waiting to
 * be sent and the letters of the guess being typed. `row` is the number of
 * guesses the sender has played.
 */
export interface KrunkLiveDraft {
  row: number;
  queued: readonly string[];
  typing: string;
}

/**
 * One live draft message. Each frame carries the whole draft rather than a
 * keystroke, so a lost or repeated frame cannot corrupt the picture. `seq`
 * goes up by one for each single edit, which lets the receiver check every
 * step. `epoch` is chosen at random each time a sender starts.
 */
export interface KrunkLiveFrame {
  epoch: number;
  seq: number;
  draft: KrunkLiveDraft;
}

export const EMPTY_KRUNK_LIVE_DRAFT: KrunkLiveDraft = { row: 0, queued: [], typing: '' };

const LETTERS = /^[A-Z]*$/;

/** Whether a draft could come from an honest client, on its own. */
export function isValidKrunkLiveDraft({ row, queued, typing }: KrunkLiveDraft): boolean {
  if (!Number.isInteger(row) || row < 0 || row > MAX_GUESSES) return false;
  if (row + queued.length > MAX_GUESSES) return false;
  if (queued.some((word) => word.length !== WORD_LEN || !LETTERS.test(word))) return false;
  if (typing.length > WORD_LEN || !LETTERS.test(typing)) return false;
  // There is nowhere to type once every guess is played or queued.
  return typing === '' || row + queued.length < MAX_GUESSES;
}

export function isEmptyKrunkLiveDraft(draft: KrunkLiveDraft): boolean {
  return draft.queued.length === 0 && draft.typing === '';
}

function sameDraft(a: KrunkLiveDraft, b: KrunkLiveDraft): boolean {
  return (
    a.row === b.row &&
    a.typing === b.typing &&
    a.queued.length === b.queued.length &&
    a.queued.every((word, index) => word === b.queued[index])
  );
}

/** Board changes: queued guesses get played, or a rejection clears the queue. */
function boardSteps(draft: KrunkLiveDraft): KrunkLiveDraft[] {
  const steps = [draft];
  for (let played = 1; played <= draft.queued.length; played++) {
    steps.push({ ...draft, row: draft.row + played, queued: draft.queued.slice(played) });
  }
  if (draft.queued.length > 0) steps.push({ ...draft, queued: [] });
  return steps;
}

/** One keyboard action, or none. */
function isKeyboardStep(a: KrunkLiveDraft, b: KrunkLiveDraft): boolean {
  if (sameDraft(a, b)) return true;
  const sameBoard =
    a.row === b.row &&
    a.queued.length === b.queued.length &&
    a.queued.every((word, index) => word === b.queued[index]);
  if (sameBoard) {
    // Type one letter at the end, or delete the last one.
    if (b.typing.length === a.typing.length + 1 && b.typing.startsWith(a.typing)) return true;
    if (b.typing.length + 1 === a.typing.length && a.typing.startsWith(b.typing)) return true;
    return false;
  }
  if (a.typing.length !== WORD_LEN || b.typing !== '') return false;
  // Queue the typed guess. It replaces the typing.
  if (
    b.row === a.row &&
    sameDraft({ ...b, typing: '' }, { ...a, queued: [...a.queued, a.typing], typing: '' })
  ) {
    return true;
  }
  // Play the typed guess straight away, which only happens with an empty queue.
  return a.queued.length === 0 && b.queued.length === 0 && b.row === a.row + 1;
}

/**
 * Whether `next` can follow `prev` as a single step: at most one board change
 * and one keyboard action. Clearing everything is always allowed, for the end
 * of a hand. Anything else, such as a six-letter guess or deleting from the
 * start of a guess, is not something an honest client sends.
 */
export function isKrunkLiveStep(prev: KrunkLiveDraft, next: KrunkLiveDraft): boolean {
  if (next.row < prev.row) return false;
  if (isEmptyKrunkLiveDraft(next)) return true;
  return boardSteps(prev).some((board) => isKeyboardStep(board, next));
}

export function encodeKrunkLiveFrame({ epoch, seq, draft }: KrunkLiveFrame): Uint8Array {
  const letters = draft.queued.join('') + draft.typing;
  const bytes = new Uint8Array(HEADER_BYTES + letters.length);
  const view = new DataView(bytes.buffer);
  bytes[0] = FORMAT_VERSION;
  view.setUint32(1, epoch >>> 0);
  view.setUint32(5, seq >>> 0);
  bytes[9] = draft.row;
  bytes[10] = draft.queued.length;
  bytes[11] = draft.typing.length;
  for (let index = 0; index < letters.length; index++) {
    bytes[HEADER_BYTES + index] = letters.charCodeAt(index);
  }
  return bytes;
}

export type KrunkLiveDecode =
  | { kind: 'frame'; frame: KrunkLiveFrame }
  /** A format this client does not know, such as one from a newer client. */
  | { kind: 'unknown' }
  /** Bytes no honest client of this format would send. */
  | { kind: 'invalid' };

/** Untrusted peer bytes. */
export function decodeKrunkLiveFrame(body: Uint8Array): KrunkLiveDecode {
  if (body.byteLength < 1) return { kind: 'invalid' };
  if (body[0] !== FORMAT_VERSION) return { kind: 'unknown' };
  if (body.byteLength < HEADER_BYTES) return { kind: 'invalid' };
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const row = body[9];
  const queuedCount = body[10];
  const typingLength = body[11];
  if (queuedCount > MAX_GUESSES || typingLength > WORD_LEN) return { kind: 'invalid' };
  if (body.byteLength !== HEADER_BYTES + queuedCount * WORD_LEN + typingLength) {
    return { kind: 'invalid' };
  }
  let letters = '';
  for (let index = HEADER_BYTES; index < body.byteLength; index++) {
    const code = body[index];
    if (code < 65 || code > 90) return { kind: 'invalid' };
    letters += String.fromCharCode(code);
  }
  const queued: string[] = [];
  for (let index = 0; index < queuedCount; index++) {
    queued.push(letters.slice(index * WORD_LEN, (index + 1) * WORD_LEN));
  }
  const draft = { row, queued, typing: letters.slice(queuedCount * WORD_LEN) };
  if (!isValidKrunkLiveDraft(draft)) return { kind: 'invalid' };
  return {
    kind: 'frame',
    frame: { epoch: view.getUint32(1), seq: view.getUint32(5), draft },
  };
}

/** What a receiver knows about the opponent's live draft. */
export interface KrunkLiveReceiver {
  last: { epoch: number; seq: number } | null;
  draft: KrunkLiveDraft | null;
  gaps: number;
  /** Set once the opponent has sent something dishonest; nothing more is shown. */
  ignored: string | null;
}

export const INITIAL_KRUNK_LIVE_RECEIVER: KrunkLiveReceiver = {
  last: null,
  draft: null,
  gaps: 0,
  ignored: null,
};

function ignore(state: KrunkLiveReceiver, reason: string): KrunkLiveReceiver {
  return { ...state, draft: null, ignored: reason };
}

/**
 * Applies one ephemeral body from the opponent. Old and repeated frames are
 * dropped. A frame that skips sequence numbers is checked on its own; a
 * consecutive one must also be a single step from the last. Once the opponent
 * sends something an honest client would not, their drafts are ignored for
 * the rest of the hand.
 */
export function receiveKrunkLiveBody(
  state: KrunkLiveReceiver,
  body: Uint8Array,
): KrunkLiveReceiver {
  if (state.ignored) return state;
  const decoded = decodeKrunkLiveFrame(body);
  if (decoded.kind === 'unknown') return state;
  if (decoded.kind === 'invalid') return ignore(state, 'malformed draft');
  const { epoch, seq, draft } = decoded.frame;
  const last = state.last;
  if (last && last.epoch === epoch) {
    if (seq < last.seq) return state;
    if (seq === last.seq) {
      return state.draft && sameDraft(state.draft, draft)
        ? state
        : ignore(state, 'changed draft without a new sequence number');
    }
    if (seq === last.seq + 1) {
      if (state.draft && !isKrunkLiveStep(state.draft, draft)) {
        return ignore(state, 'impossible edit');
      }
      return { ...state, last: { epoch, seq }, draft };
    }
  }
  // A restarted sender, or frames skipped by the sender or lost on the way.
  const gaps = state.gaps + 1;
  if (gaps > MAX_KRUNK_LIVE_GAPS) return ignore(state, 'too many skipped drafts');
  return { ...state, last: { epoch, seq }, draft, gaps };
}

/**
 * Rows of letters to show from board row `playedRows` on: the queued guesses
 * and then the guess being typed. Moves and drafts arrive separately, so rows
 * that have since been played are skipped, and a draft ahead of the board
 * waits for its move.
 */
export function krunkLiveRows(draft: KrunkLiveDraft | null, playedRows: number): string[] {
  if (!draft || draft.row > playedRows) return [];
  const rows = draft.typing === '' ? [...draft.queued] : [...draft.queued, draft.typing];
  return rows.slice(playedRows - draft.row);
}

/**
 * Makes a local draft safe to send: letters only, at most five a row, and no
 * typing once every guess is played or queued.
 */
export function sanitizeKrunkLiveDraft(draft: KrunkLiveDraft): KrunkLiveDraft {
  const clean = (text: string) =>
    text
      .toUpperCase()
      .replace(/[^A-Z]/g, '')
      .slice(0, WORD_LEN);
  const row = Math.min(Math.max(0, Math.trunc(draft.row)), MAX_GUESSES);
  const queued = draft.queued
    .map(clean)
    .filter((word) => word.length === WORD_LEN)
    .slice(0, MAX_GUESSES - row);
  const typing = row + queued.length < MAX_GUESSES ? clean(draft.typing) : '';
  return { row, queued, typing };
}

/**
 * The sequence number for sending `draft` after `sent` went out as `seq`. A
 * repeat keeps its number. A single step takes the next one; anything else,
 * such as edits coalesced by the send interval, skips one so the receiver
 * checks the draft on its own.
 */
export function nextKrunkLiveSeq(
  sent: KrunkLiveDraft | null,
  seq: number,
  draft: KrunkLiveDraft,
): number {
  if (sent && sameDraft(sent, draft)) return seq;
  return seq + (sent && isKrunkLiveStep(sent, draft) ? 1 : 2);
}

function randomEpoch(): number {
  const bytes = new Uint32Array(1);
  globalThis.crypto.getRandomValues(bytes);
  return bytes[0];
}

/**
 * Share this player's unplayed guesses and return the opponent's. Only guesses
 * may be passed here: the opponent already knows the word they are for. The
 * secret word draft must never be shared.
 */
export function useKrunkLiveDraft(
  view: GameMountView<KrunkHand>,
  mine: KrunkLiveDraft,
): KrunkLiveDraft | null {
  const port = view.frozen ? null : view.port;
  const [theirs, setTheirs] = useState<KrunkLiveDraft | null>(null);
  const receiver = useRef(INITIAL_KRUNK_LIVE_RECEIVER);
  const sender = useRef<{
    epoch: number;
    seq: number;
    sent: KrunkLiveDraft | null;
    at: number;
    clearsLeft: number;
  } | null>(null);

  useEffect(() => {
    if (!port?.onEphemeral) return;
    const unsubscribe = port.onEphemeral((body) => {
      const before = receiver.current;
      const after = receiveKrunkLiveBody(before, body);
      if (after === before) return;
      receiver.current = after;
      if (after.ignored && !before.ignored) {
        console.warn(`[krunk] ignoring the opponent's live guesses: ${after.ignored}`);
      }
      setTheirs(after.draft);
    });
    return () => {
      unsubscribe();
      setTheirs(null);
    };
  }, [port]);

  const draft = sanitizeKrunkLiveDraft(mine);
  const key = `${draft.row}:${draft.queued.join(',')}:${draft.typing}`;
  useEffect(() => {
    if (!port?.sendEphemeral) return;
    sender.current ??= { epoch: randomEpoch(), seq: 0, sent: null, at: 0, clearsLeft: 0 };
    const state = sender.current;
    if (
      isEmptyKrunkLiveDraft(draft) &&
      (state.sent === null || isEmptyKrunkLiveDraft(state.sent)) &&
      state.clearsLeft === 0
    ) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const send = () => {
      const seq = nextKrunkLiveSeq(state.sent, state.seq, draft);
      const frame = { epoch: state.epoch, seq, draft };
      if (!port.sendEphemeral!(encodeKrunkLiveFrame(frame))) {
        timer = setTimeout(send, RETRY_INTERVAL_MS);
        return;
      }
      const clearing = isEmptyKrunkLiveDraft(draft);
      const clearsLeft = !clearing
        ? CLEAR_REPEATS
        : state.sent && !isEmptyKrunkLiveDraft(state.sent)
          ? CLEAR_REPEATS
          : state.clearsLeft - 1;
      Object.assign(state, { seq, sent: draft, at: Date.now(), clearsLeft });
      if (!clearing || clearsLeft > 0) timer = setTimeout(send, REPEAT_INTERVAL_MS);
    };
    const wait = state.at + SEND_INTERVAL_MS - Date.now();
    if (wait <= 0) send();
    else timer = setTimeout(send, wait);
    return () => clearTimeout(timer);
    // `key` identifies `draft`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [port, key]);

  return theirs;
}
