import { useEffect, useRef, useState } from 'react';
import type { GameMountView } from '../../host';
import { KrunkHandler, type KrunkGameState, type KrunkHand } from './serialize';

const WORD_LEN = 5;
const MAX_GUESSES = 5;
const FORMAT_VERSION = 1;
const HEADER_BYTES = 11;

/**
 * Outgoing frames share a token bucket: a burst of `KRUNK_LIVE_SEND_BURST`,
 * refilled at `KRUNK_LIVE_SEND_PER_SECOND`. That is well inside the receiving
 * host's limit (burst 40, refilled at 25 a second; see PEER_PROTOCOL.md
 * section 5.8), and roomy enough that every keystroke of normal typing goes
 * out as its own frame, so the receiver can check each step. Only typing
 * faster than this for longer than the burst is coalesced.
 */
export const KRUNK_LIVE_SEND_BURST = 20;
export const KRUNK_LIVE_SEND_PER_SECOND = 12;
const RETRY_INTERVAL_MS = 1000;
/**
 * A sender repeats a draft that shows anything this often, as a heartbeat: the
 * receiver hides a draft it has not heard for `KRUNK_LIVE_EXPIRY_MS`. Losing
 * two heartbeats in a row still leaves the draft showing.
 */
export const KRUNK_LIVE_REPEAT_MS = 2500;
export const KRUNK_LIVE_EXPIRY_MS = 10_000;
/**
 * A clear is repeated this many times, so one lost frame cannot leave deleted
 * letters on the opponent's screen until they expire. It then stops: an empty
 * draft shows nothing to a reloaded opponent either. A starting sender sends
 * a clear too, for letters it showed before it reloaded. A clear for a new
 * row, sent when a queued guess is played, is repeated the same way.
 */
const CLEAR_REPEATS = 2;
/**
 * Skipped sequence numbers and sender restarts a receiver tolerates in one
 * hand. Honest senders skip only when a frame is lost or cannot be sent, when
 * they reload, or when typing outpaces the send budget for a sustained burst.
 */
export const MAX_KRUNK_LIVE_GAPS = 40;

/**
 * The guess a player is typing on their turn. `row` is the number of guesses
 * the sender has played, so `typing` is for the board row after them.
 */
export interface KrunkLiveDraft {
  row: number;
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

const LETTERS = /^[A-Z]*$/;

/** Whether a draft could come from an honest client, on its own. */
export function isValidKrunkLiveDraft({ row, typing }: KrunkLiveDraft): boolean {
  if (!Number.isInteger(row) || row < 0 || row > MAX_GUESSES) return false;
  if (typing.length > WORD_LEN || !LETTERS.test(typing)) return false;
  // There is nowhere to type once every guess is played.
  return typing === '' || row < MAX_GUESSES;
}

export function isEmptyKrunkLiveDraft(draft: KrunkLiveDraft): boolean {
  return draft.typing === '';
}

function sameDraft(a: KrunkLiveDraft, b: KrunkLiveDraft): boolean {
  return a.row === b.row && a.typing === b.typing;
}

/**
 * Whether `next` can follow `prev` as a single step: a letter typed at the
 * end, the last letter deleted, or a clear, which is always allowed. A turn
 * starts with whatever was typed while waiting for it, so after an empty
 * draft, or on a later row, any typing is a single step. The row never goes
 * back. Anything else, such as a sixth letter or deleting from the start of a
 * guess, is not something an honest client sends.
 */
export function isKrunkLiveStep(prev: KrunkLiveDraft, next: KrunkLiveDraft): boolean {
  if (next.row < prev.row) return false;
  if (isEmptyKrunkLiveDraft(next)) return true;
  if (next.row > prev.row || isEmptyKrunkLiveDraft(prev)) return true;
  const [shorter, longer] = next.typing.length > prev.typing.length ? [prev, next] : [next, prev];
  return (
    longer.typing.length === shorter.typing.length + 1 && longer.typing.startsWith(shorter.typing)
  );
}

export function encodeKrunkLiveFrame({ epoch, seq, draft }: KrunkLiveFrame): Uint8Array {
  const letters = draft.typing;
  const bytes = new Uint8Array(HEADER_BYTES + letters.length);
  const view = new DataView(bytes.buffer);
  bytes[0] = FORMAT_VERSION;
  view.setUint32(1, epoch >>> 0);
  view.setUint32(5, seq >>> 0);
  bytes[9] = draft.row;
  bytes[10] = letters.length;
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
  const typingLength = body[10];
  if (body.byteLength !== HEADER_BYTES + typingLength) return { kind: 'invalid' };
  let letters = '';
  for (let index = HEADER_BYTES; index < body.byteLength; index++) {
    const code = body[index];
    if (code < 65 || code > 90) return { kind: 'invalid' };
    letters += String.fromCharCode(code);
  }
  const draft = { row, typing: letters };
  if (!isValidKrunkLiveDraft(draft)) return { kind: 'invalid' };
  return {
    kind: 'frame',
    frame: { epoch: view.getUint32(1), seq: view.getUint32(5), draft },
  };
}

/** What a receiver knows about the opponent's live draft. */
export interface KrunkLiveReceiver {
  last: { epoch: number; seq: number } | null;
  /** The last draft accepted, kept after it expires to check the next step. */
  draft: KrunkLiveDraft | null;
  /** When `draft` was last sent or repeated; see `KRUNK_LIVE_EXPIRY_MS`. */
  heardAt: number;
  gaps: number;
  /** Set once the opponent has sent something dishonest; nothing more is shown. */
  ignored: string | null;
}

export const INITIAL_KRUNK_LIVE_RECEIVER: KrunkLiveReceiver = {
  last: null,
  draft: null,
  heardAt: 0,
  gaps: 0,
  ignored: null,
};

function ignore(state: KrunkLiveReceiver, reason: string): KrunkLiveReceiver {
  return { ...state, draft: null, ignored: reason };
}

/**
 * Applies one ephemeral body from the opponent, received at `now`. Old frames
 * are dropped, and a repeat only refreshes the draft's expiry. A frame that
 * skips sequence numbers is checked on its own; a consecutive one must also be
 * a single step from the last. Once the opponent sends something an honest
 * client would not, their drafts are ignored for the rest of the hand.
 *
 * An honest opponent shares typing only on their turn to guess, which starts
 * once this player's word is committed, so typing that arrives before
 * `ownWordCommitted` counts as dishonest: it could steer the word still being
 * picked. Whether the draft's row matches the board is left to
 * `krunkLiveTyping`, because drafts and moves arrive separately.
 */
export function receiveKrunkLiveBody(
  state: KrunkLiveReceiver,
  body: Uint8Array,
  now: number,
  ownWordCommitted: boolean,
): KrunkLiveReceiver {
  if (state.ignored) return state;
  const decoded = decodeKrunkLiveFrame(body);
  if (decoded.kind === 'unknown') return state;
  if (decoded.kind === 'invalid') return ignore(state, 'malformed draft');
  const { epoch, seq, draft } = decoded.frame;
  if (!ownWordCommitted && !isEmptyKrunkLiveDraft(draft)) {
    return ignore(state, 'guess shared before our word was committed');
  }
  const last = state.last;
  if (last && last.epoch === epoch) {
    if (seq < last.seq) return state;
    if (seq === last.seq) {
      return state.draft && sameDraft(state.draft, draft)
        ? { ...state, heardAt: now }
        : ignore(state, 'changed draft without a new sequence number');
    }
    if (seq === last.seq + 1) {
      if (state.draft && !isKrunkLiveStep(state.draft, draft)) {
        return ignore(state, 'impossible edit');
      }
      return { ...state, last: { epoch, seq }, draft, heardAt: now };
    }
  }
  // A restarted sender, or frames skipped by the sender or lost on the way.
  const gaps = state.gaps + 1;
  if (gaps > MAX_KRUNK_LIVE_GAPS) return ignore(state, 'too many skipped drafts');
  return { ...state, last: { epoch, seq }, draft, heardAt: now, gaps };
}

/**
 * The opponent's draft to show at `now`. A sender repeats a draft while it
 * shows anything, so one not heard for `KRUNK_LIVE_EXPIRY_MS` is stale: its
 * clear was lost, or the sender went away.
 */
export function shownKrunkLiveDraft(state: KrunkLiveReceiver, now: number): KrunkLiveDraft | null {
  const { draft } = state;
  if (!draft || isEmptyKrunkLiveDraft(draft)) return null;
  return now - state.heardAt < KRUNK_LIVE_EXPIRY_MS ? draft : null;
}

/**
 * The opponent's typing to show on their next board row, given the
 * `playedRows` guesses of theirs on this player's board. Moves and drafts
 * arrive separately: a draft behind the board is stale and hidden, and one
 * ahead of it waits for its move.
 */
export function krunkLiveTyping(draft: KrunkLiveDraft | null, playedRows: number): string | null {
  if (!draft || isEmptyKrunkLiveDraft(draft) || draft.row !== playedRows) return null;
  return draft.typing;
}

/**
 * The draft to share for the guessing half `guessing` while `typing` is
 * entered. Typing is shared only on this player's turn to guess with nothing
 * queued, when it is the next guess to be played. That keeps it private while
 * the opponent picks a word and while a clue is pending, and queued guesses
 * are seen only once played. The draft is made safe to send: letters only,
 * at most five, and none once every guess is played.
 */
export function krunkLiveDraftToShare(
  guessing: Pick<KrunkGameState, 'handler' | 'guesses' | 'queuedGuesses'>,
  typing: string,
): KrunkLiveDraft {
  const row = Math.min(guessing.guesses.length, MAX_GUESSES);
  const myTurn = guessing.handler === KrunkHandler.BobGuess && guessing.queuedGuesses.length === 0;
  const clean = typing
    .toUpperCase()
    .replace(/[^A-Z]/g, '')
    .slice(0, WORD_LEN);
  return { row, typing: myTurn && row < MAX_GUESSES ? clean : '' };
}

/**
 * The sequence number for sending `draft` after `sent` went out as `seq`. A
 * repeat keeps its number. A single step takes the next one; anything else,
 * such as edits coalesced while out of send budget, skips one so the receiver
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

/** What a sender has sent, and its send budget. */
export interface KrunkLiveSender {
  epoch: number;
  seq: number;
  /** The last draft that went out, or null before the first. */
  sent: KrunkLiveDraft | null;
  sentAt: number;
  /** Repeats of an empty draft still to send; see `CLEAR_REPEATS`. */
  clearsLeft: number;
  tokens: number;
  refilledAt: number;
}

export function newKrunkLiveSender(epoch: number, now: number): KrunkLiveSender {
  return {
    epoch,
    seq: 0,
    sent: null,
    sentAt: 0,
    clearsLeft: 0,
    tokens: KRUNK_LIVE_SEND_BURST,
    refilledAt: now,
  };
}

function refill(state: KrunkLiveSender, now: number): number {
  const elapsed = Math.max(0, now - state.refilledAt);
  return Math.min(
    KRUNK_LIVE_SEND_BURST,
    state.tokens + (elapsed * KRUNK_LIVE_SEND_PER_SECOND) / 1000,
  );
}

export type KrunkLiveSendPlan =
  { kind: 'send'; frame: KrunkLiveFrame } | { kind: 'wait'; ms: number } | { kind: 'idle' };

/**
 * What the sender should do about `draft` at `now`: send a frame, ask again
 * after a wait, or nothing until the draft changes. A changed draft is due at
 * once, including the first, which clears anything shown before a reload. A
 * sent draft that shows anything is repeated as a heartbeat, and a clear a few
 * times.
 */
export function planKrunkLiveSend(
  state: KrunkLiveSender,
  draft: KrunkLiveDraft,
  now: number,
): KrunkLiveSendPlan {
  const changed = state.sent === null || !sameDraft(state.sent, draft);
  if (!changed && isEmptyKrunkLiveDraft(draft) && state.clearsLeft === 0) return { kind: 'idle' };
  const dueIn = changed ? 0 : state.sentAt + KRUNK_LIVE_REPEAT_MS - now;
  if (dueIn > 0) return { kind: 'wait', ms: dueIn };
  const tokens = refill(state, now);
  if (tokens < 1) {
    return { kind: 'wait', ms: Math.ceil(((1 - tokens) * 1000) / KRUNK_LIVE_SEND_PER_SECOND) };
  }
  const seq = nextKrunkLiveSeq(state.sent, state.seq, draft);
  return { kind: 'send', frame: { epoch: state.epoch, seq, draft } };
}

/** Records that `frame`, planned by `planKrunkLiveSend`, went out at `now`. */
export function recordKrunkLiveSend(
  state: KrunkLiveSender,
  frame: KrunkLiveFrame,
  now: number,
): KrunkLiveSender {
  // Only a repeat of the same clear uses one up. A clear on a new row, sent
  // when a queued guess is played, starts its own repeats.
  const repeatedClear =
    isEmptyKrunkLiveDraft(frame.draft) && state.sent !== null && sameDraft(state.sent, frame.draft);
  const clearsLeft = repeatedClear ? state.clearsLeft - 1 : CLEAR_REPEATS;
  return {
    ...state,
    seq: frame.seq,
    sent: frame.draft,
    sentAt: now,
    clearsLeft,
    tokens: refill(state, now) - 1,
    refilledAt: now,
  };
}

function randomEpoch(): number {
  const bytes = new Uint32Array(1);
  globalThis.crypto.getRandomValues(bytes);
  return bytes[0];
}

/**
 * Share this player's typing as `krunkLiveDraftToShare` allows, and return the
 * opponent's draft, accepted as `receiveKrunkLiveBody` allows. Only guesses
 * are shared: the opponent already knows the word they are for. The secret
 * word draft must never be shared.
 *
 * Both effects are keyed on the port. Once the game goes on chain the host
 * mounts a port without ephemeral frames, so sending stops and the opponent's
 * draft is cleared.
 */
export function useKrunkLiveDraft(
  view: GameMountView<KrunkHand>,
  {
    guessing,
    typing,
    ownWordCommitted,
  }: {
    guessing: Pick<KrunkGameState, 'handler' | 'guesses' | 'queuedGuesses'>;
    typing: string;
    ownWordCommitted: boolean;
  },
): KrunkLiveDraft | null {
  const port = view.frozen ? null : view.port;
  const [theirs, setTheirs] = useState<KrunkLiveDraft | null>(null);
  const receiver = useRef(INITIAL_KRUNK_LIVE_RECEIVER);
  const sender = useRef<KrunkLiveSender | null>(null);

  useEffect(() => {
    if (!port?.onEphemeral) return;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const show = () => {
      clearTimeout(expiry);
      const now = Date.now();
      const shown = shownKrunkLiveDraft(receiver.current, now);
      setTheirs(shown);
      if (shown) {
        expiry = setTimeout(show, receiver.current.heardAt + KRUNK_LIVE_EXPIRY_MS - now);
      }
    };
    const unsubscribe = port.onEphemeral((body) => {
      const before = receiver.current;
      const after = receiveKrunkLiveBody(before, body, Date.now(), ownWordCommitted);
      if (after === before) return;
      receiver.current = after;
      if (after.ignored && !before.ignored) {
        console.warn(`[krunk] ignoring the opponent's live guesses: ${after.ignored}`);
      }
      show();
    });
    return () => {
      unsubscribe();
      clearTimeout(expiry);
      setTheirs(null);
    };
  }, [port, ownWordCommitted]);

  const draft = krunkLiveDraftToShare(guessing, typing);
  const key = `${draft.row}:${draft.typing}`;
  useEffect(() => {
    const send = port?.sendEphemeral?.bind(port);
    if (!send) return;
    sender.current ??= newKrunkLiveSender(randomEpoch(), Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const now = Date.now();
      const plan = planKrunkLiveSend(sender.current!, draft, now);
      if (plan.kind === 'idle') return;
      if (plan.kind === 'wait') {
        timer = setTimeout(tick, plan.ms);
        return;
      }
      if (!send(encodeKrunkLiveFrame(plan.frame))) {
        timer = setTimeout(tick, RETRY_INTERVAL_MS);
        return;
      }
      sender.current = recordKrunkLiveSend(sender.current!, plan.frame, now);
      tick();
    };
    tick();
    return () => clearTimeout(timer);
    // `key` identifies `draft`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [port, key]);

  return theirs;
}
