import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Program } from 'clvm-lib';
import {
  KrunkHandler,
  canDraftKrunkGuess,
  canQueueKrunkGuess,
  krunkBoardNotice,
  krunkGuessesWithQueued,
  krunkGuessSubmissionMode,
  krunkOpponentWordCommitted,
  krunkTerminalStatus,
  krunkWinMessage,
  useKrunkHand,
  type KrunkGameState,
  type KrunkGuess,
} from './useKrunkHand';
import { isValidKrunkStake } from './handProposal';
import {
  formatKrunkHandLog,
  krunkGameSlots,
  krunkLetterStatuses,
  krunkTurn,
  newlyResolvedKrunkIndex,
  type KrunkProps,
} from './Krunk';
import Krunk from './Krunk';
import {
  INITIAL_KRUNK_LIVE_RECEIVER,
  KRUNK_LIVE_EXPIRY_MS,
  KRUNK_LIVE_REPEAT_MS,
  KRUNK_LIVE_SEND_BURST,
  KRUNK_LIVE_SEND_PER_SECOND,
  MAX_KRUNK_LIVE_GAPS,
  newKrunkLiveSender,
  planKrunkLiveSend,
  recordKrunkLiveSend,
  shownKrunkLiveDraft,
  decodeKrunkLiveFrame,
  encodeKrunkLiveFrame,
  isKrunkLiveStep,
  krunkLiveTyping,
  nextKrunkLiveSeq,
  receiveKrunkLiveBody,
  krunkLiveDraftToShare,
  type KrunkLiveDraft,
} from './liveDraft';
import {
  initialKrunkGameState,
  restoreKrunkHand,
  type KrunkHand,
  type KrunkHandState,
} from './serialize';
import type { GameMountView, LiveGamePort } from '../../host';
import { testStateCodec } from '../../testStateCodec';

const krunkStateCodec = testStateCodec<KrunkHandState>('krunk');

function testHand(persisted: ReturnType<typeof krunkStateCodec.encode>): KrunkHand {
  return restoreKrunkHand(krunkStateCodec.decode(persisted)!);
}

function liveView(
  persisted: ReturnType<typeof krunkStateCodec.encode>,
  port: LiveGamePort,
): GameMountView<KrunkHand> {
  return {
    frozen: false,
    hand: testHand(persisted),
    port,
    appendGameLog: jest.fn(),
  };
}

function frozenView(
  persisted: ReturnType<typeof krunkStateCodec.encode>,
): GameMountView<KrunkHand> {
  return { frozen: true, hand: testHand(persisted) };
}

describe('krunkTurn', () => {
  const picked = {
    ...initialKrunkGameState('alice'),
    handler: KrunkHandler.AliceWaiting,
    secretWord: 'CRANE',
  };
  const bob = initialKrunkGameState('bob');
  const guess = {
    word: 'SLATE',
    clue: [0n, 0n, 2n, 0n, 2n] as KrunkGameState['guesses'][number]['clue'],
  };

  it.each([
    ['picking a word', initialKrunkGameState('alice'), bob, 'yours', 'Your go: pick a secret word'],
    [
      'guessing',
      picked,
      { ...bob, handler: KrunkHandler.BobGuess, guesses: [guess] },
      'yours',
      'Your go: guess 2 of 5',
    ],
    ['the opponent picking', picked, bob, 'waiting', 'Waiting for Peer to pick a word…'],
    [
      'the opponent scoring',
      picked,
      { ...bob, guesses: [guess] },
      'waiting',
      'Waiting for Peer to score your guess…',
    ],
    [
      'queued guesses',
      picked,
      { ...bob, queuedGuesses: ['CRANE', 'SLATE'] },
      'waiting',
      '2 guesses queued, waiting for Peer…',
    ],
    [
      'a queued guess about to send itself',
      picked,
      { ...bob, handler: KrunkHandler.BobGuess, queuedGuesses: ['CRANE'] },
      'waiting',
      '1 guess queued, waiting for Peer…',
    ],
    [
      'the opponent still guessing',
      picked,
      { ...bob, handler: KrunkHandler.Terminal },
      'waiting',
      'Waiting for Peer to guess…',
    ],
    [
      'my guesses when my word is already solved',
      { ...picked, handler: KrunkHandler.Terminal },
      { ...bob, handler: KrunkHandler.BobGuess },
      'yours',
      'Your go: guess 1 of 5',
    ],
    [
      'a locked board after timing out before picking a word',
      { ...initialKrunkGameState('alice'), handler: KrunkHandler.Terminal },
      { ...bob, handler: KrunkHandler.BobGuess },
      'waiting',
      'Waiting for the hand to end…',
    ],
    [
      'a finished hand',
      { ...picked, handler: KrunkHandler.Terminal },
      { ...bob, handler: KrunkHandler.Terminal },
      null,
      '',
    ],
  ])('describes %s', (_label, alice, bobState, kind, text) => {
    expect(krunkTurn(alice, bobState, 'Peer')).toEqual({ kind, text });
  });
});

describe('Krunk live drafts', () => {
  const draft = (row: number, typing: string): KrunkLiveDraft => ({ row, typing });
  const body = (epoch: number, seq: number, d: KrunkLiveDraft) =>
    encodeKrunkLiveFrame({ epoch, seq, draft: d });
  const feed = (bodies: Uint8Array[]) =>
    bodies.reduce(
      (state, b) => receiveKrunkLiveBody(state, b, 0, true),
      INITIAL_KRUNK_LIVE_RECEIVER,
    );
  const PENDING: KrunkGuess['clue'] = [-1n, -1n, -1n, -1n, -1n];
  const MISS: KrunkGuess['clue'] = [0n, 0n, 0n, 0n, 0n];
  /** A guessing half, from the guesser's side. */
  const guessing = (
    handler: KrunkHandler,
    played: number,
    queuedGuesses: string[] = [],
  ): Pick<KrunkGameState, 'handler' | 'guesses' | 'queuedGuesses'> => ({
    handler,
    guesses: Array.from({ length: played }, () => ({ word: 'CRANE', clue: MISS })),
    queuedGuesses,
  });

  it('round-trips a frame and rejects malformed peer bytes', () => {
    const frame = { epoch: 0xfedcba98, seq: 7, draft: draft(1, 'MO') };
    const valid = encodeKrunkLiveFrame(frame);
    expect(valid.byteLength).toBe(13);
    expect(decodeKrunkLiveFrame(valid)).toEqual({ kind: 'frame', frame });
    const empty = { epoch: 1, seq: 2, draft: draft(3, '') };
    expect(decodeKrunkLiveFrame(encodeKrunkLiveFrame(empty))).toEqual({
      kind: 'frame',
      frame: empty,
    });
    const edit = (index: number, value: number) => {
      const copy = valid.slice();
      copy[index] = value;
      return copy;
    };
    const sixLetters = new Uint8Array(17);
    sixLetters.set(valid.slice(0, 10));
    sixLetters[10] = 6;
    sixLetters.set(
      [...'CRANES'].map((letter) => letter.charCodeAt(0)),
      11,
    );
    for (const bad of [
      new Uint8Array(0),
      valid.slice(0, 10), // a short header
      valid.slice(0, -1),
      Uint8Array.from([...valid, 65]),
      edit(9, 6), // row past the last guess
      edit(10, 1), // letter count that does not match the body
      sixLetters,
      edit(valid.length - 1, 97), // lower case
      edit(valid.length - 1, 0x31), // not a letter
    ]) {
      expect(decodeKrunkLiveFrame(bad).kind).toBe('invalid');
    }
    // Typing with no guess left to type into.
    expect(decodeKrunkLiveFrame(body(1, 1, draft(5, 'S'))).kind).toBe('invalid');
    expect(decodeKrunkLiveFrame(body(1, 1, draft(5, ''))).kind).toBe('frame');
    // A newer format is skipped, not held against the sender.
    expect(decodeKrunkLiveFrame(edit(0, 2)).kind).toBe('unknown');
  });

  it.each([
    ['types a letter', draft(0, 'CR'), draft(0, 'CRA')],
    ['deletes the last letter', draft(0, 'CRA'), draft(0, 'CR')],
    ['clears the typing', draft(0, 'CRA'), draft(0, '')],
    ['clears on the next row when the guess is played', draft(1, 'CRANE'), draft(2, '')],
    ['starts a turn with letters typed while waiting', draft(2, ''), draft(2, 'CRA')],
    ['starts typing on a later row', draft(1, 'CRANE'), draft(2, 'SL')],
  ])('accepts a single step that %s', (_label, prev, next) => {
    expect(isKrunkLiveStep(prev, next)).toBe(true);
  });

  it.each([
    ['deletes from the start', draft(0, 'CRA'), draft(0, 'RA')],
    ['changes an earlier letter', draft(0, 'CRA'), draft(0, 'CXA')],
    ['types two letters at once', draft(0, 'C'), draft(0, 'CRA')],
    ['retypes the guess', draft(0, 'CRANE'), draft(0, 'SLATE')],
    ['goes back a row', draft(2, 'C'), draft(1, 'C')],
    ['clears to an earlier row', draft(2, 'C'), draft(1, '')],
  ])('rejects a step that %s', (_label, prev, next) => {
    expect(isKrunkLiveStep(prev, next)).toBe(false);
  });

  it('follows honest steps and ignores old and repeated frames', () => {
    const state = feed([
      body(9, 1, draft(0, 'C')),
      body(9, 2, draft(0, 'CR')),
      body(9, 2, draft(0, 'CR')), // repeat
      body(9, 1, draft(0, 'C')), // old
      body(9, 3, draft(0, 'CRA')),
    ]);
    expect(state).toEqual({
      last: { epoch: 9, seq: 3 },
      draft: draft(0, 'CRA'),
      heardAt: 0,
      gaps: 1,
      ignored: null,
    });
  });

  it.each([
    ['an impossible edit', [body(9, 1, draft(0, 'CRA')), body(9, 2, draft(0, 'RA'))]],
    [
      'a changed draft under the same number',
      [body(9, 1, draft(0, 'CRA')), body(9, 1, draft(0, 'CRO'))],
    ],
    ['a malformed body', [body(9, 1, draft(0, 'CRA')), Uint8Array.of(1, 2, 3)]],
  ])('stops showing the opponent after %s', (_label, bodies) => {
    const state = feed(bodies);
    expect(state.draft).toBeNull();
    expect(state.ignored).not.toBeNull();
    // Nothing afterwards is shown, however honest it looks.
    const after = receiveKrunkLiveBody(state, body(10, 1, draft(0, 'S')), 0, true);
    expect(after).toBe(state);
  });

  it('checks skipped frames on their own, up to a limit', () => {
    // A gap allows any valid draft, such as several letters at once.
    let state = feed([body(9, 1, draft(0, 'C')), body(9, 5, draft(0, 'CRANE'))]);
    expect(state.draft).toEqual(draft(0, 'CRANE'));
    expect(state.gaps).toBe(2);
    // A restarted sender is a gap too.
    state = receiveKrunkLiveBody(state, body(10, 1, draft(0, 'S')), 0, true);
    expect(state.draft).toEqual(draft(0, 'S'));
    while (state.gaps < MAX_KRUNK_LIVE_GAPS) {
      state = receiveKrunkLiveBody(
        state,
        body(state.last!.epoch, state.last!.seq + 2, draft(0, 'S')),
        0,
        true,
      );
    }
    expect(state.ignored).toBeNull();
    state = receiveKrunkLiveBody(
      state,
      body(state.last!.epoch, state.last!.seq + 2, draft(0, 'S')),
      0,
      true,
    );
    expect(state.ignored).toBe('too many skipped drafts');
  });

  it('shares typing only on our turn to guess with nothing queued', () => {
    // The opponent has not committed their word yet.
    expect(krunkLiveDraftToShare(guessing(KrunkHandler.BobWaiting, 0), 'CR')).toEqual(draft(0, ''));
    // A guess is waiting for its clue.
    expect(krunkLiveDraftToShare(guessing(KrunkHandler.BobWaiting, 1), 'CR')).toEqual(draft(1, ''));
    // Guesses are queued, so the typing is not the next guess.
    expect(krunkLiveDraftToShare(guessing(KrunkHandler.BobWaiting, 1, ['SLATE']), 'CR')).toEqual(
      draft(1, ''),
    );
    expect(krunkLiveDraftToShare(guessing(KrunkHandler.BobGuess, 1, ['SLATE']), 'CR')).toEqual(
      draft(1, ''),
    );
    // Our turn: the typing is the next guess.
    expect(krunkLiveDraftToShare(guessing(KrunkHandler.BobGuess, 1), 'CR')).toEqual(draft(1, 'CR'));
    expect(krunkLiveDraftToShare(guessing(KrunkHandler.BobGuess, 0), 'cr4nes')).toEqual(
      draft(0, 'CRNES'),
    );
    expect(krunkLiveDraftToShare(guessing(KrunkHandler.Terminal, 2), 'CR')).toEqual(draft(2, ''));
  });

  it('never flags an honest player, whatever is coalesced or lost', () => {
    // A small deterministic generator, so a failure always reproduces.
    let seed = 12345;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const letter = () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[random(26)];
    let shared = 0;
    for (let game = 0; game < 200; game++) {
      // The guesser's half and keyboard, played the way Krunk.tsx plays them.
      let bob = guessing(KrunkHandler.BobWaiting, 0);
      let typing = '';
      let sent: KrunkLiveDraft | null = null;
      let seq = 0;
      let receiver = INITIAL_KRUNK_LIVE_RECEIVER;
      const epoch = random(2 ** 31);
      const play = (word: string) => [...bob.guesses, { word, clue: PENDING }];
      for (let action = 0; action < 80 && bob.handler !== KrunkHandler.Terminal; action++) {
        const filled = bob.guesses.length + bob.queuedGuesses.length;
        const choice = random(10);
        if (choice < 4 && typing.length < 5 && filled < 5) {
          typing += letter();
        } else if (choice < 5 && typing.length > 0) {
          typing = typing.slice(0, -1);
        } else if (choice < 7 && typing.length === 5) {
          bob =
            bob.handler === KrunkHandler.BobGuess && bob.queuedGuesses.length === 0
              ? { ...bob, guesses: play(typing), handler: KrunkHandler.BobWaiting }
              : { ...bob, queuedGuesses: [...bob.queuedGuesses, typing] };
          typing = '';
        } else if (bob.handler === KrunkHandler.BobWaiting) {
          // The opponent's commit or a clue arrives; a queued guess plays at once.
          if (bob.guesses.length === 5) {
            bob = { ...bob, handler: KrunkHandler.Terminal };
          } else if (bob.queuedGuesses.length > 0) {
            const [word, ...queuedGuesses] = bob.queuedGuesses;
            bob = { ...bob, guesses: play(word), queuedGuesses };
          } else {
            bob = { ...bob, handler: KrunkHandler.BobGuess };
          }
        }
        const local = krunkLiveDraftToShare(bob, typing);
        if (local.typing !== '') shared++;
        // The send interval coalesces some states; the hub loses some frames.
        if (random(3) === 0) continue;
        seq = nextKrunkLiveSeq(sent, seq, local);
        sent = local;
        if (random(10) === 0) continue;
        receiver = receiveKrunkLiveBody(receiver, body(epoch, seq, local), 0, true);
        expect(receiver.ignored).toBeNull();
        expect(receiver.draft).toEqual(local);
      }
    }
    expect(shared).toBeGreaterThan(1000);
  });

  /**
   * A sender and receiver joined by a link that can lose frames, driven the
   * way `useKrunkLiveDraft` drives them: the sender is asked again when its
   * plan says to, and whenever the local draft changes.
   */
  function liveLink(
    epoch: number,
    {
      start = 0,
      receiver = INITIAL_KRUNK_LIVE_RECEIVER,
      lossy = false,
      ownWordCommitted = true,
    } = {},
  ) {
    let now = start;
    let sender = newKrunkLiveSender(epoch, now);
    let local = draft(0, '');
    let wakeAt: number | null = null;
    const link = {
      receiver,
      lossy,
      /** Whether the receiving player's own secret word is committed. */
      ownWordCommitted,
      frames: [] as KrunkLiveDraft[],
      sentAt: [] as number[],
      get now() {
        return now;
      },
      get sender() {
        return sender;
      },
      shown: () => shownKrunkLiveDraft(link.receiver, now),
      pump() {
        wakeAt = null;
        for (;;) {
          const plan = planKrunkLiveSend(sender, local, now);
          if (plan.kind === 'idle') return;
          if (plan.kind === 'wait') {
            wakeAt = now + plan.ms;
            return;
          }
          sender = recordKrunkLiveSend(sender, plan.frame, now);
          link.frames.push(plan.frame.draft);
          link.sentAt.push(now);
          if (!link.lossy) {
            link.receiver = receiveKrunkLiveBody(
              link.receiver,
              encodeKrunkLiveFrame(plan.frame),
              now,
              link.ownWordCommitted,
            );
          }
        }
      },
      edit(next: KrunkLiveDraft) {
        local = next;
        link.pump();
      },
      advance(ms: number) {
        const until = now + ms;
        while (wakeAt !== null && wakeAt <= until) {
          now = wakeAt;
          link.pump();
        }
        now = until;
      },
    };
    link.pump();
    return link;
  }

  it('sends every keystroke of fast typing as its own step', () => {
    const link = liveLink(7);
    // Type and delete through a whole hand at 15 keys a second, with no lost frames.
    let typing = '';
    for (let row = 0; row < 5; row++) {
      for (const key of 'CRAXX\b\bNE') {
        typing = key === '\b' ? typing.slice(0, -1) : typing + key;
        link.edit(draft(row, typing));
        link.advance(1000 / 15);
      }
      typing = '';
      link.edit(draft(row + 1, ''));
      link.advance(1000 / 15);
    }
    expect(link.receiver.ignored).toBeNull();
    // Only the sender's start counts as a gap.
    expect(link.receiver.gaps).toBe(1);

    // A burst of a word at once goes out step by step too.
    const burst = liveLink(8);
    for (const typed of ['C', 'CR', 'CRA', 'CRAN', 'CRANE']) burst.edit(draft(0, typed));
    expect(burst.frames).toEqual([
      draft(0, ''),
      ...['C', 'CR', 'CRA', 'CRAN', 'CRANE'].map((typed) => draft(0, typed)),
    ]);
    expect(burst.receiver.gaps).toBe(1);
  });

  it('stays inside the receiving host limit, coalescing only a sustained flood', () => {
    const link = liveLink(7);
    for (let key = 0; key < 400; key++) {
      link.edit(draft(0, key % 2 === 0 ? 'C' : ''));
      link.advance(5);
    }
    link.advance(10_000);
    // Two seconds at 200 keys a second never overflow the receiving host's
    // bucket (see PeerSession: burst 40, refilled at 25 a second).
    let tokens = 40;
    let at = 0;
    for (const sentAt of link.sentAt) {
      tokens = Math.min(40, tokens + ((sentAt - at) * 25) / 1000) - 1;
      at = sentAt;
      expect(tokens).toBeGreaterThanOrEqual(0);
    }
    expect(link.frames.length).toBeLessThanOrEqual(
      1 + KRUNK_LIVE_SEND_BURST + 2 * KRUNK_LIVE_SEND_PER_SECOND + 3,
    );
    expect(link.receiver.ignored).toBeNull();
    expect(link.shown()).toBeNull();
  });

  it('repeats a showing draft as a heartbeat and expires one that stops', () => {
    const link = liveLink(7);
    link.edit(draft(1, 'SL'));
    // The heartbeat keeps it showing, even with a few lost in a row.
    link.advance(60_000);
    expect(link.shown()).toEqual(draft(1, 'SL'));
    link.lossy = true;
    link.advance(KRUNK_LIVE_EXPIRY_MS - 1);
    expect(link.shown()).toEqual(draft(1, 'SL'));
    link.advance(1);
    expect(link.shown()).toBeNull();
    // The draft is kept for checking the next step once the link recovers.
    link.lossy = false;
    link.edit(draft(1, 'SLA'));
    expect(link.shown()).toEqual(draft(1, 'SLA'));
    expect(link.receiver.ignored).toBeNull();
  });

  it('clears the opponent board when every clear frame is lost', () => {
    const link = liveLink(7);
    link.edit(draft(0, 'SLAT'));
    expect(link.shown()).toEqual(draft(0, 'SLAT'));
    link.lossy = true;
    link.edit(draft(0, ''));
    link.advance(60_000);
    expect(link.frames.slice(-3)).toEqual([draft(0, ''), draft(0, ''), draft(0, '')]);
    expect(link.receiver.draft).toEqual(draft(0, 'SLAT'));
    expect(link.shown()).toBeNull();
  });

  it('stops repeating a clear that moves to the next row', () => {
    // A queued guess plays while nothing is shared, so the empty draft's row
    // advances long after its clears stopped.
    const link = liveLink(7);
    link.advance(60_000);
    expect(link.frames).toEqual([draft(0, ''), draft(0, ''), draft(0, '')]);
    link.edit(draft(1, ''));
    link.advance(60_000);
    expect(link.frames.slice(3)).toEqual([draft(1, ''), draft(1, ''), draft(1, '')]);
    // The same while the earlier clear is still repeating.
    link.edit(draft(2, ''));
    link.edit(draft(3, ''));
    link.advance(60_000);
    expect(link.frames.slice(6)).toEqual([draft(2, ''), draft(3, ''), draft(3, ''), draft(3, '')]);
    expect(planKrunkLiveSend(link.sender, draft(3, ''), link.now)).toEqual({ kind: 'idle' });
    expect(link.receiver.ignored).toBeNull();
  });

  it('clears the opponent board when the sender restarts with an empty draft', () => {
    const before = liveLink(7);
    before.edit(draft(1, 'SL'));
    // The sender reloads with nothing drafted.
    const after = liveLink(8, { start: before.now + 500, receiver: before.receiver });
    expect(after.frames).toEqual([draft(0, '')]);
    expect(after.shown()).toBeNull();
    expect(after.receiver.ignored).toBeNull();
    // Even if the restart's clears are lost too, the old draft expires.
    const lost = liveLink(9, { start: before.now + 500, receiver: before.receiver, lossy: true });
    expect(lost.shown()).toEqual(draft(1, 'SL'));
    lost.advance(KRUNK_LIVE_EXPIRY_MS);
    expect(lost.shown()).toBeNull();
  });

  it('knows the opponent word is committed once the guessing half leaves its first wait', () => {
    expect(krunkOpponentWordCommitted(guessing(KrunkHandler.BobWaiting, 0))).toBe(false);
    expect(krunkOpponentWordCommitted(guessing(KrunkHandler.BobGuess, 0))).toBe(true);
    // Waiting on a clue comes after a guess, so the word is committed.
    expect(krunkOpponentWordCommitted(guessing(KrunkHandler.BobWaiting, 1))).toBe(true);
    expect(krunkOpponentWordCommitted(guessing(KrunkHandler.Terminal, 1))).toBe(true);
    // A half that ended before any guess may have timed out before the commit.
    expect(krunkOpponentWordCommitted(guessing(KrunkHandler.Terminal, 0))).toBe(false);
  });

  it('shares nothing before the opponent commits, then the typing on our turn', () => {
    // The opponent committed their word; ours is not picked yet.
    const link = liveLink(7, { ownWordCommitted: false });
    let bob = guessing(KrunkHandler.BobWaiting, 0, ['SLATE']);
    link.edit(krunkLiveDraftToShare(bob, 'CR'));
    link.advance(30_000);
    expect(link.frames.every((frame) => frame.typing === '')).toBe(true);
    expect(link.receiver.ignored).toBeNull();

    // Our commit reaches the opponent and their queued guess plays at once.
    link.ownWordCommitted = true;
    bob = { ...guessing(KrunkHandler.BobWaiting, 1), guesses: [{ word: 'SLATE', clue: PENDING }] };
    link.edit(krunkLiveDraftToShare(bob, 'CR'));
    link.advance(30_000);
    expect(link.frames.every((frame) => frame.typing === '')).toBe(true);
    expect(link.shown()).toBeNull();

    // The clue arrives: it is their turn, and their typing shows.
    link.edit(krunkLiveDraftToShare(guessing(KrunkHandler.BobGuess, 1), 'CR'));
    expect(link.receiver.ignored).toBeNull();
    expect(link.shown()).toEqual(draft(1, 'CR'));
    expect(krunkLiveTyping(link.shown(), 1)).toBe('CR');
  });

  it('ignores an opponent that shares a guess before our word is committed', () => {
    const link = liveLink(7, { ownWordCommitted: false });
    expect(link.receiver.ignored).toBeNull(); // its starting clear is fine
    link.edit(draft(0, 'S'));
    expect(link.receiver.ignored).toBe('guess shared before our word was committed');
    expect(link.shown()).toBeNull();
    // It stays ignored for the rest of the hand, after our word is committed too.
    link.ownWordCommitted = true;
    link.edit(draft(0, 'SL'));
    link.advance(KRUNK_LIVE_REPEAT_MS);
    expect(link.shown()).toBeNull();
  });

  it('shows only typing for the next board row when drafts and moves race', () => {
    expect(krunkLiveTyping(null, 0)).toBeNull();
    expect(krunkLiveTyping(draft(1, ''), 1)).toBeNull();
    expect(krunkLiveTyping(draft(1, 'SL'), 1)).toBe('SL');
    // The move landed before the draft's clear: the draft is stale.
    expect(krunkLiveTyping(draft(1, 'CRANE'), 2)).toBeNull();
    // The draft is ahead of its move: it waits, then shows once the move lands.
    const link = liveLink(7);
    link.edit(draft(2, 'SL'));
    expect(link.receiver.ignored).toBeNull();
    expect(krunkLiveTyping(link.shown(), 1)).toBeNull();
    expect(krunkLiveTyping(link.shown(), 2)).toBe('SL');
    // A stale draft is never held against an honest sender.
    link.edit(draft(3, ''));
    link.edit(draft(3, 'M'));
    expect(link.receiver.ignored).toBeNull();
    expect(krunkLiveTyping(link.shown(), 4)).toBeNull();
  });

  it('shares guesses but never the secret word, and shows what the opponent types', () => {
    jest.useFakeTimers();
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { addEventListener: jest.fn(), removeEventListener: jest.fn() },
    });
    const sent: string[] = [];
    const attempts: string[] = [];
    const seqs: number[] = [];
    let online = true;
    let receive!: (body: Uint8Array) => void;
    // The opponent's word is committed, so it is our turn to guess.
    const opponentCommitted = { handler: KrunkHandler.BobGuess, myTurn: true };
    const mount = (secretWord: string | null) =>
      create(
        React.createElement(Krunk, {
          view: liveView(
            krunkStateCodec.encode({
              perPlayerStake: 100n,
              members: [
                {
                  ...initialKrunkGameState('alice'),
                  ...(secretWord
                    ? { secretWord, handler: KrunkHandler.AliceWaiting, myTurn: false }
                    : {}),
                },
                { ...initialKrunkGameState('bob'), ...opponentCommitted },
              ],
            }),
            {
              isChannelReady: () => true,
              dispatch: jest.fn(),
              sendEphemeral: (body) => {
                const decoded = decodeKrunkLiveFrame(body);
                if (decoded.kind !== 'frame') throw new Error('sent an invalid frame');
                const { draft: d, seq } = decoded.frame;
                seqs.push(seq);
                attempts.push(`${d.row}:${d.typing}`);
                if (online) sent.push(attempts.at(-1)!);
                return online;
              },
              onEphemeral: (listener) => {
                receive = listener;
                return () => {};
              },
            },
          ),
          onGameLog: () => {},
        }),
      );
    const type = (renderer: ReactTestRenderer, word: string) => {
      for (const letter of word) {
        const key = renderer.root
          .findAllByType('button')
          .find((button) => button.props.children === letter);
        act(() => key!.props.onClick());
      }
      act(() => jest.advanceTimersByTime(1000));
    };
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = mount(null);
    });
    type(renderer, 'CRANE');
    // Only the clear a starting sender sends, never the secret word.
    expect(attempts).toEqual(['0:']);
    act(() => renderer.unmount());

    const typed = sent.length;
    act(() => {
      renderer = mount('CRANE');
    });
    type(renderer, 'SLAT');
    // Each keystroke goes out as its own frame, after the starting clear.
    expect(sent.slice(typed)).toEqual(['0:', '0:S', '0:SL', '0:SLA', '0:SLAT']);
    expect(seqs.slice(-4)).toEqual([1, 2, 3, 4].map((step) => seqs.at(-5)! + step));

    // Unsent letters go out once the peer is reachable, and repeat after that.
    online = false;
    type(renderer, 'E');
    expect(sent.at(-1)).toBe('0:SLAT');
    online = true;
    act(() => jest.advanceTimersByTime(1000));
    expect(sent.at(-1)).toBe('0:SLATE');
    const before = sent.length;
    act(() => jest.advanceTimersByTime(KRUNK_LIVE_REPEAT_MS));
    expect(sent.slice(before)).toEqual(['0:SLATE']);
    // Sequence numbers never go backwards; a repeat keeps its number.
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(seqs.at(-1)).toBe(seqs.at(-2));

    // Deleting everything sends a clear, repeated twice in case one is lost, then stops.
    for (let i = 0; i < 5; i++) type(renderer, '⌫');
    const cleared = sent.length;
    act(() => jest.advanceTimersByTime(30_000));
    expect(sent.slice(cleared - 1)).toEqual(['0:', '0:', '0:']);

    const opponentLetters = () =>
      renderer.root
        .findAll((node) => typeof node.type === 'string' && typeof node.props.children === 'string')
        .filter((node) => String(node.props.className).includes('border-dashed'))
        .map((node) => node.props.children)
        .filter((letter) => letter === 'Q' || letter === 'Z');
    const qz = encodeKrunkLiveFrame({ epoch: 1, seq: 1, draft: draft(0, 'QZ') });
    act(() => receive(qz));
    expect(opponentLetters()).toEqual(['Q', 'Z']);
    // A repeat refreshes the draft; with no more frames it expires.
    act(() => jest.advanceTimersByTime(KRUNK_LIVE_REPEAT_MS));
    act(() => receive(qz));
    act(() => jest.advanceTimersByTime(KRUNK_LIVE_EXPIRY_MS - 1));
    expect(opponentLetters()).toEqual(['Q', 'Z']);
    act(() => jest.advanceTimersByTime(1));
    expect(opponentLetters()).toEqual([]);
    act(() => renderer.unmount());
    jest.useRealTimers();
    if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
    else delete (globalThis as { window?: unknown }).window;
  });

  it('shares typing only on our turn, never queued guesses, after a reload too', () => {
    jest.useFakeTimers();
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { addEventListener: jest.fn(), removeEventListener: jest.fn() },
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const sent: string[] = [];
    let receive!: (body: Uint8Array) => void;
    const port: LiveGamePort = {
      isChannelReady: () => true,
      dispatch: jest.fn(),
      sendEphemeral: (body) => {
        const decoded = decodeKrunkLiveFrame(body);
        if (decoded.kind !== 'frame') throw new Error('sent an invalid frame');
        const { row, typing } = decoded.frame.draft;
        sent.push(`${row}:${typing}`);
        return true;
      },
      onEphemeral: (listener) => {
        receive = listener;
        return () => {};
      },
    };
    const restore = (alice: Partial<KrunkGameState>, bob: Partial<KrunkGameState>) =>
      liveView(
        krunkStateCodec.encode({
          perPlayerStake: 100n,
          members: [
            { ...initialKrunkGameState('alice'), ...alice },
            { ...initialKrunkGameState('bob'), ...bob },
          ],
        }),
        port,
      );
    const element = (view: GameMountView<KrunkHand>) =>
      React.createElement(Krunk, { view, onGameLog: () => {} });
    const type = (renderer: ReactTestRenderer, word: string) => {
      for (const letter of word) {
        const key = renderer.root
          .findAllByType('button')
          .find((button) => button.props.children === letter);
        act(() => key!.props.onClick());
      }
      act(() => jest.advanceTimersByTime(1000));
    };
    const sentSince = (from: number) => new Set(sent.slice(from));

    // Reloaded after committing our word and queueing guesses, while the
    // opponent is still picking theirs.
    const view = restore(
      { secretWord: 'CRANE', handler: KrunkHandler.AliceWaiting, myTurn: false },
      { queuedGuesses: ['SLATE', 'TRAIN'] },
    );
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(element(view));
    });
    type(renderer, 'MO');
    act(() => jest.advanceTimersByTime(30_000));
    expect(sent.length).toBeGreaterThan(0);
    expect(sentSince(0)).toEqual(new Set(['0:']));

    // The opponent's commit, then each clue, makes it our turn; a queued guess
    // plays at once and we wait for its clue.
    const respond = () => {
      act(() =>
        view.hand.updateGame(1, (bob) => ({
          ...bob,
          guesses: bob.guesses.map((guess) => ({ ...guess, clue: MISS })),
          handler: KrunkHandler.BobGuess,
          myTurn: true,
        })),
      );
      act(() => renderer.update(element(view)));
      act(() => renderer.update(element(view)));
      act(() => jest.advanceTimersByTime(30_000));
    };
    let from = sent.length;
    respond();
    expect(view.hand.getState().members[1].guesses.map((guess) => guess.word)).toEqual(['SLATE']);
    // The clear for the new row is repeated twice, then stops.
    expect(sent.slice(from)).toEqual(['1:', '1:', '1:']);
    from = sent.length;
    respond();
    expect(view.hand.getState().members[1].queuedGuesses).toEqual([]);
    expect(view.hand.getState().members[1].handler).toBe(KrunkHandler.BobWaiting);
    expect(sent.slice(from)).toEqual(['2:', '2:', '2:']);

    // The queue is empty when the last clue arrives, so the typing is shared.
    respond();
    expect(sent).toContain('2:MO');
    type(renderer, 'NEY');
    expect(sent.at(-1)).toBe('2:MONEY');

    // Playing it shares nothing until its clue arrives.
    const guessButton = renderer.root
      .findAllByType('button')
      .find((button) => button.props.children === 'Guess');
    act(() => guessButton!.props.onClick());
    act(() => renderer.update(element(view)));
    from = sent.length;
    type(renderer, 'PI');
    act(() => jest.advanceTimersByTime(30_000));
    expect(sent.slice(from - 1)).toEqual(['3:', '3:', '3:']);
    respond();
    expect(sent.at(-1)).toBe('3:PI');
    act(() => renderer.unmount());

    // Still picking our own word, an opponent's early guess is not shown.
    const opponentLetters = () =>
      renderer.root
        .findAll((node) => typeof node.type === 'string' && typeof node.props.children === 'string')
        .filter((node) => String(node.props.className).includes('border-dashed'))
        .map((node) => node.props.children)
        .filter((letter) => letter === 'Q' || letter === 'Z');
    act(() => {
      renderer = create(element(restore({}, { handler: KrunkHandler.BobGuess, myTurn: true })));
    });
    act(() => receive(encodeKrunkLiveFrame({ epoch: 1, seq: 1, draft: draft(0, 'QZ') })));
    expect(opponentLetters()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "[krunk] ignoring the opponent's live guesses: guess shared before our word was committed",
    );
    act(() => renderer.unmount());

    warn.mockRestore();
    jest.useRealTimers();
    if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
    else delete (globalThis as { window?: unknown }).window;
  });

  it('stops live drafts and clears the opponent draft once the game goes on chain', () => {
    jest.useFakeTimers();
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { addEventListener: jest.fn(), removeEventListener: jest.fn() },
    });
    const sent: string[] = [];
    const listeners = new Set<(body: Uint8Array) => void>();
    const play = { isChannelReady: () => true, dispatch: jest.fn() };
    const offChain = liveView(
      krunkStateCodec.encode({
        perPlayerStake: 100n,
        members: [
          {
            ...initialKrunkGameState('alice'),
            secretWord: 'CRANE',
            handler: KrunkHandler.AliceWaiting,
            myTurn: false,
          },
          { ...initialKrunkGameState('bob'), handler: KrunkHandler.BobGuess, myTurn: true },
        ],
      }),
      {
        ...play,
        sendEphemeral: (body) => {
          const decoded = decodeKrunkLiveFrame(body);
          if (decoded.kind !== 'frame') throw new Error('sent an invalid frame');
          sent.push(`${decoded.frame.draft.row}:${decoded.frame.draft.typing}`);
          return true;
        },
        onEphemeral: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    );
    const element = (view: GameMountView<KrunkHand>) =>
      React.createElement(Krunk, { view, onGameLog: () => {} });
    const type = (renderer: ReactTestRenderer, word: string) => {
      for (const letter of word) {
        const key = renderer.root
          .findAllByType('button')
          .find((button) => button.props.children === letter);
        act(() => key!.props.onClick());
      }
      act(() => jest.advanceTimersByTime(1000));
    };
    const deliver = (d: KrunkLiveDraft, seq: number) =>
      act(() => {
        for (const listener of listeners) listener(body(1, seq, d));
      });
    let renderer!: ReactTestRenderer;
    const opponentLetters = () =>
      renderer.root
        .findAll((node) => typeof node.type === 'string' && typeof node.props.children === 'string')
        .filter((node) => String(node.props.className).includes('border-dashed'))
        .map((node) => node.props.children)
        .filter((letter) => letter === 'Q' || letter === 'Z');

    act(() => {
      renderer = create(element(offChain));
    });
    type(renderer, 'SL');
    deliver(draft(0, 'QZ'), 1);
    expect(sent.at(-1)).toBe('0:SL');
    expect(opponentLetters()).toEqual(['Q', 'Z']);

    // The host mounts the same hand with a port that has no ephemeral frames.
    const onChain: GameMountView<KrunkHand> = { ...offChain, port: play };
    act(() => renderer.update(element(onChain)));
    expect(opponentLetters()).toEqual([]);
    expect(listeners.size).toBe(0);
    const before = sent.length;
    type(renderer, 'A');
    act(() => jest.advanceTimersByTime(60_000));
    expect(sent.length).toBe(before);
    deliver(draft(0, 'QZQ'), 2);
    expect(opponentLetters()).toEqual([]);
    act(() => renderer.unmount());

    jest.useRealTimers();
    if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
    else delete (globalThis as { window?: unknown }).window;
  });
});

describe('Krunk clue reveal', () => {
  it("flips a scored guess in on the picker's board as it does on the guesser's", () => {
    jest.useFakeTimers();
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { addEventListener: jest.fn(), removeEventListener: jest.fn() },
    });
    const scored = { word: 'SLATE', clue: [0n, 0n, 2n, 0n, 2n] as KrunkGuess['clue'] };
    const view = liveView(
      krunkStateCodec.encode({
        perPlayerStake: 100n,
        members: [
          {
            ...initialKrunkGameState('alice'),
            secretWord: 'CRANE',
            handler: KrunkHandler.AliceWaiting,
            myTurn: false,
          },
          { ...initialKrunkGameState('bob'), handler: KrunkHandler.BobWaiting, myTurn: false },
        ],
      }),
      // The picker's clue is scored automatically; leave it to the test.
      { isChannelReady: () => false, dispatch: jest.fn() },
    );
    const element = React.createElement(Krunk, { view, onGameLog: () => {} });
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(element);
    });
    // Tiles of a scored row, in board order: the guesser's board, then the picker's.
    const revealed = () =>
      renderer.root
        .findAll(
          (node) =>
            typeof node.type === 'string' &&
            node.props.children === 'S' &&
            node.props.style?.transform !== undefined,
        )
        .map((node) => node.props.style.backgroundColor ?? 'unflipped');
    act(() => {
      view.hand.updateGame(0, (game) => ({
        ...game,
        handler: KrunkHandler.AliceClue,
        guesses: [scored],
      }));
      view.hand.updateGame(1, (game) => ({ ...game, guesses: [scored] }));
      renderer.update(React.createElement(Krunk, { view, onGameLog: () => {} }));
    });
    // Both boards mount the scored row face down and flip it in.
    expect(revealed()).toEqual(['unflipped', 'unflipped']);
    for (let step = 0; step < 5; step++) act(() => jest.advanceTimersByTime(1000));
    expect(revealed()).toEqual(['#787c7e', '#787c7e']);
    act(() => renderer.unmount());
    jest.useRealTimers();
    if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
    else delete (globalThis as { window?: unknown }).window;
  });
});

describe('Krunk hand restoration', () => {
  const savedState = {
    perPlayerStake: 100n,
    members: [initialKrunkGameState('alice'), initialKrunkGameState('bob')],
  } as const;

  it('restores a valid saved state', () => {
    expect(restoreKrunkHand(savedState).getState()).toBe(savedState);
  });

  it('restores durable queued guesses', () => {
    const queued = {
      ...savedState,
      members: [
        savedState.members[0],
        { ...savedState.members[1], queuedGuesses: ['CRANE', 'SLATE'] },
      ] as const,
    };
    expect(restoreKrunkHand(queued).getState()).toEqual(queued);
  });

  it('rejects malformed saved state before constructing a hand', () => {
    expect(() =>
      restoreKrunkHand({ ...savedState, members: savedState.members.slice(0, 1) }),
    ).toThrow('Cannot restore Krunk hand: saved state is invalid');
  });
});

describe('Krunk terms', () => {
  it('requires positive 100-mojo stake increments', () => {
    expect(isValidKrunkStake(0n)).toBe(false);
    expect(isValidKrunkStake(99n)).toBe(false);
    expect(isValidKrunkStake(100n)).toBe(true);
    expect(isValidKrunkStake(200n)).toBe(true);
    expect(isValidKrunkStake(201n)).toBe(false);
  });
});

describe('Krunk automatic moves', () => {
  let renderer: ReactTestRenderer | null = null;

  afterEach(() => {
    if (renderer) act(() => renderer?.unmount());
    renderer = null;
  });

  it('fires an automatic clue from restored semantic state', () => {
    const dispatch = jest.fn();
    const persisted = krunkStateCodec.encode({
      perPlayerStake: 100n,
      members: [
        {
          ...initialKrunkGameState('alice'),
          handler: KrunkHandler.AliceClue,
          myTurn: true,
        },
        initialKrunkGameState('bob'),
      ],
    });

    function Harness() {
      useKrunkHand(liveView(persisted, { isChannelReady: () => true, dispatch }), 0);
      return null;
    }

    act(() => {
      renderer = create(React.createElement(Harness));
    });

    expect(dispatch.mock.calls.map(([intent]) => intent.type)).toEqual([
      'make-move',
      'state-changed',
    ]);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'make-move',
        memberIndex: 0,
        readable: null,
      }),
    );
  });

  it('submits the next guess while preserving accepted queued guesses', () => {
    const persisted = krunkStateCodec.encode({
      perPlayerStake: 100n,
      members: [
        initialKrunkGameState('alice'),
        {
          ...initialKrunkGameState('bob'),
          handler: KrunkHandler.BobGuess,
          myTurn: true,
          queuedGuesses: ['CRANE', 'SLATE'],
        },
      ],
    });
    const snapshots: KrunkHandState[] = [];
    const hand = testHand(persisted);
    const dispatch = jest.fn((_intent: { type: string }) => {
      snapshots.push(structuredClone(hand.getState()));
      return undefined;
    });
    const view: GameMountView<KrunkHand> = {
      frozen: false,
      hand,
      port: { isChannelReady: () => true, dispatch },
    };
    let hook: ReturnType<typeof useKrunkHand> | null = null;

    function Harness() {
      hook = useKrunkHand(view, 1);
      return null;
    }

    act(() => {
      renderer = create(React.createElement(Harness));
    });
    act(() => hook!.submitNextQueuedGuess());

    expect(dispatch.mock.calls.map(([intent]) => intent.type)).toEqual([
      'make-move',
      'state-changed',
    ]);
    expect(snapshots[0].members[1]).toMatchObject({
      handler: KrunkHandler.BobGuess,
      myTurn: true,
      guesses: [],
      queuedGuesses: ['CRANE', 'SLATE'],
    });
    expect(snapshots[1].members[1]).toEqual(
      expect.objectContaining({
        handler: KrunkHandler.BobWaiting,
        myTurn: false,
        guesses: [{ word: 'CRANE', clue: [-1n, -1n, -1n, -1n, -1n] }],
        queuedGuesses: ['SLATE'],
      }),
    );
  });

  it('reports a dictionary rejection and clears queued guesses without advancing the hand', () => {
    const persisted = krunkStateCodec.encode({
      perPlayerStake: 100n,
      members: [
        initialKrunkGameState('alice'),
        {
          ...initialKrunkGameState('bob'),
          handler: KrunkHandler.BobGuess,
          myTurn: true,
          queuedGuesses: ['XXXXX', 'CRANE', 'SLATE'],
        },
      ],
    });
    const hand = testHand(persisted);
    const snapshots: KrunkHandState[] = [];
    const dispatch = jest.fn((intent: { type: string }) => {
      snapshots.push(structuredClone(hand.getState()));
      return intent.type === 'make-move'
        ? { tag: 'not_in_dictionary', message: 'XXXXX' }
        : undefined;
    });
    const view: GameMountView<KrunkHand> = {
      frozen: false,
      hand,
      port: { isChannelReady: () => true, dispatch },
    };
    let hook: ReturnType<typeof useKrunkHand> | null = null;

    function Harness() {
      hook = useKrunkHand(view, 1);
      return null;
    }

    act(() => {
      renderer = create(React.createElement(Harness));
    });
    act(() => hook!.submitNextQueuedGuess());

    expect(dispatch.mock.calls.map(([intent]) => intent.type)).toEqual([
      'make-move',
      'state-changed',
    ]);
    expect(snapshots[0].members[1]).toEqual(
      expect.objectContaining({
        handler: KrunkHandler.BobGuess,
        myTurn: true,
        guesses: [],
        queuedGuesses: ['XXXXX', 'CRANE', 'SLATE'],
      }),
    );
    expect(hook!.rejection).toBe('XXXXX is not in the dictionary.');
    expect(hand.getState().members[0]).toEqual(snapshots[0].members[0]);
    expect(hand.getState().members[1]).toEqual({ ...snapshots[0].members[1], queuedGuesses: [] });
    expect(snapshots[1]).toEqual(hand.getState());
  });

  it('retains an invalid secret for correction without changing the hand', () => {
    const hand = restoreKrunkHand({
      perPlayerStake: 100n,
      members: [initialKrunkGameState('alice'), initialKrunkGameState('bob')],
    });
    const before = hand.getState();
    const port: LiveGamePort = {
      isChannelReady: () => true,
      dispatch: () => ({ tag: 'not_in_dictionary', message: 'XXXXX' }),
    };
    let hook: ReturnType<typeof useKrunkHand>;
    function Harness() {
      hook = useKrunkHand({ frozen: false, hand, port, appendGameLog: () => {} }, 0);
      return null;
    }
    act(() => {
      renderer = create(React.createElement(Harness));
    });
    act(() => {
      expect(hook!.setSecretWord('XXXXX')).toBe(false);
    });
    expect(hand.getState()).toBe(before);
    expect(hook!.rejection).toBe('XXXXX is not in the dictionary.');
  });

  it('shows the error and clears an early guess when activation-time submission is rejected', () => {
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      },
    });
    const hand = testHand(
      krunkStateCodec.encode({
        perPlayerStake: 100n,
        members: [
          {
            ...initialKrunkGameState('alice'),
            handler: KrunkHandler.AliceWaiting,
            myTurn: false,
            secretWord: 'CRANE',
          },
          initialKrunkGameState('bob'),
        ],
      }),
    );
    const dispatch = jest.fn((intent: { type: string }) => {
      if (intent.type === 'make-move') {
        return { tag: 'not_in_dictionary', message: 'XXXXX' };
      }
    });
    const view: GameMountView<KrunkHand> = {
      frozen: false,
      hand,
      port: { isChannelReady: () => true, dispatch },
    };

    act(() => {
      renderer = create(React.createElement(Krunk, { view }));
    });
    for (const letter of ['S', 'L', 'A', 'T', 'E']) {
      const key = renderer!.root
        .findAllByType('button')
        .find((button) => button.props.children === letter);
      act(() => key!.props.onClick());
    }
    const guess = renderer!.root
      .findAllByType('button')
      .find((button) => button.props.children === 'Guess');
    act(() => guess!.props.onClick());
    expect(hand.getState().members[1].queuedGuesses).toEqual(['SLATE']);

    hand.receive({
      type: 'move-readable',
      memberIndex: 1,
      readable: Program.fromBytes(new Uint8Array()),
      moverShare: 100n,
    });
    act(() => {
      renderer!.update(React.createElement(Krunk, { view }));
    });

    expect(dispatch.mock.calls.map(([intent]) => intent.type)).toEqual([
      'state-changed',
      'make-move',
      'state-changed',
    ]);
    expect(hand.getState().members[1]).toMatchObject({
      handler: KrunkHandler.BobGuess,
      queuedGuesses: [],
      guesses: [],
    });
    expect(JSON.stringify(renderer!.toJSON())).toContain('XXXXX is not in the dictionary.');
    act(() => renderer!.unmount());
    renderer = null;
    if (windowDescriptor) {
      Object.defineProperty(globalThis, 'window', windowDescriptor);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  });
});

describe('Krunk draft continuity', () => {
  it('preserves the picker entry area across both timeouts and terminal presentation', () => {
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      },
    });
    const persisted = krunkStateCodec.encode({
      perPlayerStake: 100n,
      members: [
        {
          ...initialKrunkGameState('alice'),
          handler: KrunkHandler.WaitingCommit,
          secretWord: null,
        },
        {
          ...initialKrunkGameState('bob'),
          handler: KrunkHandler.BobWaiting,
        },
      ],
    });
    const renderPhases: string[] = [];
    const controller = { dispatch: jest.fn() } as LiveGamePort;
    const baseProps = {
      view: liveView(persisted, controller),
      onGameLog: () => {},
    };
    baseProps.view.opponentName = 'Peer';
    const renderKrunk = (props: KrunkProps) =>
      React.createElement(
        React.Profiler,
        {
          id: 'krunk-hand',
          onRender: (_id, phase) => renderPhases.push(phase),
        },
        React.createElement(Krunk, props),
      );
    let renderer: ReactTestRenderer;

    act(() => {
      renderer = create(renderKrunk(baseProps));
    });
    for (const letter of ['C', 'R', 'A']) {
      const key = renderer!.root
        .findAllByType('button')
        .find((button) => button.props.children === letter);
      act(() => key!.props.onClick());
    }
    const draftLetters = () =>
      renderer!.root
        .findAll(
          (node) =>
            typeof node.props.className === 'string' &&
            node.props.className.includes('border-dashed') &&
            typeof node.props.children === 'string' &&
            node.props.children !== '',
        )
        .map((node) => node.props.children);
    expect(draftLetters()).toEqual(['C', 'R', 'A']);

    const initial = krunkStateCodec.decode(persisted) as KrunkHandState;
    const pickerSettled = krunkStateCodec.encode({
      ...initial,
      members: [
        {
          ...initial.members[0],
          handler: KrunkHandler.Terminal,
          myTurn: false,
          outcome: 'win',
          settlementOutcome: 'opponent_timed_out',
        },
        initial.members[1],
      ],
    });
    act(() => {
      renderer!.update(
        renderKrunk({
          ...baseProps,
          view: { ...liveView(pickerSettled, controller), opponentName: 'Peer' },
        }),
      );
    });
    expect(
      renderer!.root.findAll((node) => node.props.children === 'Peer got nothing due to timeout.'),
    ).toHaveLength(1);

    const pickerState = krunkStateCodec.decode(pickerSettled) as KrunkHandState;
    const bothSettled = krunkStateCodec.encode({
      ...krunkStateCodec.decode(pickerSettled)!,
      members: [
        pickerState.members[0],
        {
          ...pickerState.members[1],
          handler: KrunkHandler.Terminal,
          myTurn: false,
          outcome: 'lose',
          settlementOutcome: 'timed_out_waiting_for_our_move',
        },
      ],
    });
    act(() => {
      renderer!.update(
        renderKrunk({
          ...baseProps,
          view: { ...liveView(bothSettled, controller), opponentName: 'Peer' },
        }),
      );
    });
    expect(
      renderer!.root.findAll((node) => node.props.children === 'You got nothing due to timeout.'),
    ).toHaveLength(1);

    act(() => {
      renderer!.update(
        renderKrunk({
          ...baseProps,
          view: { ...frozenView(bothSettled), opponentName: 'Peer' },
        }),
      );
    });
    expect(
      renderer!.root.findAll((node) => node.props['data-testid'] === 'finished-session-game-view'),
    ).toHaveLength(0);
    expect(renderPhases.filter((phase) => phase === 'mount')).toHaveLength(1);
    expect(draftLetters()).toEqual([]);

    act(() => renderer!.unmount());
    if (windowDescriptor) {
      Object.defineProperty(globalThis, 'window', windowDescriptor);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  it.each(['exception', 'rejection'])('preserves the word draft on %s', (failure) => {
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      },
    });
    const dispatch = jest.fn(() => {
      if (failure === 'exception') throw new Error('word rejected');
      return { tag: 'not_in_dictionary', message: 'CRANE' };
    });
    const persisted = krunkStateCodec.encode({
      perPlayerStake: 100n,
      members: [initialKrunkGameState('alice'), initialKrunkGameState('bob')],
    });
    let renderer: ReactTestRenderer;

    act(() => {
      renderer = create(
        React.createElement(Krunk, {
          view: liveView(persisted, { isChannelReady: () => true, dispatch }),
          onGameLog: () => {},
        }),
      );
    });

    const root = renderer!.root;
    for (const letter of ['C', 'R', 'A', 'N', 'E']) {
      const key = root.findAllByType('button').find((button) => button.props.children === letter);
      act(() => key!.props.onClick());
    }
    const pick = root.findAllByType('button').find((button) => button.props.children === 'Pick');
    if (failure === 'exception') {
      expect(() => act(() => pick!.props.onClick())).toThrow('word rejected');
    } else {
      act(() => pick!.props.onClick());
      expect(JSON.stringify(renderer!.toJSON())).toContain('CRANE is not in the dictionary.');
    }
    expect(
      root
        .findAll(
          (node) =>
            typeof node.props.className === 'string' &&
            node.props.className.includes('border-dashed') &&
            typeof node.props.children === 'string' &&
            node.props.children !== '',
        )
        .map((node) => node.props.children),
    ).toEqual(['C', 'R', 'A', 'N', 'E']);

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'make-move',
        memberIndex: 0,
      }),
    );
    act(() => renderer!.unmount());
    if (windowDescriptor) {
      Object.defineProperty(globalThis, 'window', windowDescriptor);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  it('keeps picker input available from game-owned member state', () => {
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      },
    });
    const dispatch = jest.fn();
    const persisted = krunkStateCodec.encode({
      perPlayerStake: 100n,
      members: [initialKrunkGameState('alice'), initialKrunkGameState('bob')],
    });
    let renderer: ReactTestRenderer;

    act(() => {
      renderer = create(
        React.createElement(Krunk, {
          view: liveView(persisted, { isChannelReady: () => true, dispatch }),
          onGameLog: () => {},
        }),
      );
    });

    const root = renderer!.root;
    for (const letter of ['C', 'R', 'A', 'N', 'E']) {
      const key = root.findAllByType('button').find((button) => button.props.children === letter);
      expect(key).toBeDefined();
      act(() => key!.props.onClick());
    }
    const pick = root.findAllByType('button').find((button) => button.props.children === 'Pick');
    expect(pick).toBeDefined();
    expect(pick!.props.disabled).toBe(false);
    act(() => pick!.props.onClick());

    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'make-move',
        memberIndex: 0,
      }),
    );
    act(() => renderer!.unmount());
    if (windowDescriptor) {
      Object.defineProperty(globalThis, 'window', windowDescriptor);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  it('supplies the new clue index during the render that resolves it', () => {
    expect(newlyResolvedKrunkIndex(1, 0)).toBe(0);
    expect(newlyResolvedKrunkIndex(3, 2)).toBe(2);
    expect(newlyResolvedKrunkIndex(2, 2)).toBeUndefined();
  });

  it('keeps durable role slots stable after one sibling ends', () => {
    const aliceFirst = krunkStateCodec.encode({
      perPlayerStake: 100n,
      members: [
        {
          ...initialKrunkGameState('alice'),
          handler: KrunkHandler.Terminal,
          myTurn: false,
        },
        initialKrunkGameState('bob'),
      ],
    });

    expect(krunkGameSlots(krunkStateCodec.decode(aliceFirst)!)).toEqual({
      aliceMemberIndex: 0,
      bobMemberIndex: 1,
      aliceActive: false,
      bobActive: true,
    });
    const bobFirst = krunkStateCodec.encode({
      perPlayerStake: 100n,
      members: [
        {
          ...initialKrunkGameState('bob'),
          handler: KrunkHandler.Terminal,
          myTurn: false,
        },
        initialKrunkGameState('alice'),
      ],
    });
    expect(krunkGameSlots(krunkStateCodec.decode(bobFirst)!)).toEqual({
      aliceMemberIndex: 1,
      bobMemberIndex: 0,
      aliceActive: true,
      bobActive: false,
    });
  });

  it('uses persisted roles on finished restore', () => {
    const alice = {
      ...initialKrunkGameState('alice'),
      handler: KrunkHandler.Terminal,
      myTurn: false,
      secretWord: 'CRANE',
      outcome: 'win' as const,
    };
    const bob = {
      ...initialKrunkGameState('bob'),
      handler: KrunkHandler.Terminal,
      myTurn: false,
      outcome: 'lose' as const,
    };
    const persisted = krunkStateCodec.encode({
      perPlayerStake: 100n,
      members: [alice, bob],
    });

    expect(krunkGameSlots(krunkStateCodec.decode(persisted)!)).toEqual({
      aliceMemberIndex: 0,
      bobMemberIndex: 1,
      aliceActive: false,
      bobActive: false,
    });
  });

  it('allows drafting after our word commit while their commit is pending', () => {
    expect(canDraftKrunkGuess(true, KrunkHandler.BobWaiting, 0)).toBe(true);
    expect(canQueueKrunkGuess(true, KrunkHandler.BobWaiting, 0)).toBe(true);
    expect(canDraftKrunkGuess(false, KrunkHandler.BobWaiting, 0)).toBe(false);
    expect(canQueueKrunkGuess(false, KrunkHandler.BobWaiting, 0)).toBe(false);
  });

  it('allows drafting and queuing more guesses while waiting on a clue', () => {
    expect(canDraftKrunkGuess(true, KrunkHandler.BobWaiting, 1)).toBe(true);
    expect(canQueueKrunkGuess(true, KrunkHandler.BobWaiting, 1)).toBe(true);
    expect(canDraftKrunkGuess(true, KrunkHandler.BobGuess, 1)).toBe(true);
    expect(canQueueKrunkGuess(true, KrunkHandler.BobGuess, 1)).toBe(false);
    expect(canDraftKrunkGuess(true, KrunkHandler.BobWaiting, 5)).toBe(false);
    expect(canQueueKrunkGuess(true, KrunkHandler.BobWaiting, 5)).toBe(false);
  });

  it('queues early guesses and sends once the guess phase starts', () => {
    expect(krunkGuessSubmissionMode(false, true)).toBe('queue');
    expect(krunkGuessSubmissionMode(true, false)).toBe('send');
    expect(krunkGuessSubmissionMode(false, false)).toBeNull();
  });

  it('appends queued guesses as pending rows after committed guesses', () => {
    expect(krunkGuessesWithQueued([], ['CRANE'])).toEqual([
      { word: 'CRANE', clue: [-1n, -1n, -1n, -1n, -1n] },
    ]);
    expect(
      krunkGuessesWithQueued([{ word: 'CRANE', clue: [0n, 0n, 0n, 0n, 1n] }], ['SLATE', 'AUDIO']),
    ).toEqual([
      { word: 'CRANE', clue: [0n, 0n, 0n, 0n, 1n] },
      { word: 'SLATE', clue: [-1n, -1n, -1n, -1n, -1n] },
      { word: 'AUDIO', clue: [-1n, -1n, -1n, -1n, -1n] },
    ]);
    expect(krunkGuessesWithQueued([], [])).toEqual([]);
  });

  it('maps settlement outcomes to terminal status copy', () => {
    const timedOut: KrunkGameState = {
      handler: KrunkHandler.Terminal,
      myTurn: false,
      role: 'bob',
      guesses: [],
      queuedGuesses: [],
      secretWord: null,
      revealedWord: null,
      outcome: 'lose',
      settlementOutcome: 'timed_out_waiting_for_our_move',
      moverShare: null,
      error: null,
    };

    expect(krunkTerminalStatus(timedOut, 'Peer', 100n)).toBe('You got nothing due to timeout.');
    expect(
      krunkTerminalStatus(
        {
          ...timedOut,
          role: 'alice',
          settlementOutcome: 'opponent_timed_out',
        },
        'Peer',
        100n,
      ),
    ).toBe('Peer got nothing due to timeout.');
    expect(
      krunkTerminalStatus(
        {
          ...timedOut,
          settlementOutcome: 'forfeited_skipped_reveal',
        },
        'Peer',
        100n,
      ),
    ).toBe('Peer won 0.0000000001 XCH!');
    expect(
      krunkTerminalStatus(
        {
          ...timedOut,
          settlementOutcome: 'settled_cleanly',
        },
        'Peer',
        100n,
      ),
    ).toBe("You didn't win anything.");
  });

  it('leaves bob correct-guess copy to the win-amount UI', () => {
    const bobWin: KrunkGameState = {
      handler: KrunkHandler.Terminal,
      myTurn: false,
      role: 'bob',
      guesses: [{ word: 'CRANE', clue: [2n, 2n, 2n, 2n, 2n] }],
      queuedGuesses: [],
      secretWord: null,
      revealedWord: 'CRANE',
      outcome: 'win',
      settlementOutcome: null,
      moverShare: 100n,
      error: null,
    };
    expect(krunkTerminalStatus(bobWin, 'Peer', 100n)).toBe('You won 0.0000000001 XCH!');
    expect(
      krunkTerminalStatus(
        {
          ...bobWin,
          outcome: 'lose',
          moverShare: null,
          revealedWord: 'CRANE',
        },
        'Peer',
        100n,
      ),
    ).toBe('Out of guesses.');
  });

  it.each(
    (['accept_settlement', 'we_accepted', 'settled_cleanly'] as const).flatMap((settlement) =>
      (['alice', 'bob'] as const).flatMap((role) =>
        (['win', 'lose'] as const).map((outcome) => ({ settlement, role, outcome })),
      ),
    ),
  )(
    'shows the per-game winner for $settlement / $role / $outcome',
    ({ settlement, role, outcome }) => {
      const state: KrunkGameState = {
        handler: KrunkHandler.Terminal,
        myTurn: false,
        role,
        guesses: role === 'bob' ? [{ word: 'CRANE', clue: [2n, 2n, 2n, 2n, 2n] }] : [],
        queuedGuesses: [],
        secretWord: role === 'alice' ? 'CRANE' : null,
        revealedWord: 'CRANE',
        outcome,
        settlementOutcome: settlement,
        moverShare: null,
        error: null,
      };

      const expected =
        role === 'alice'
          ? outcome === 'win'
            ? "Peer didn't win anything."
            : 'Peer won 0.0000000001 XCH!'
          : outcome === 'win'
            ? 'You won 0.0000000001 XCH!'
            : "You didn't win anything.";
      expect(krunkBoardNotice(state, 'Peer', 100n)).toEqual({
        text: expected,
        kind: role === 'bob' && outcome === 'win' ? 'win' : 'info',
      });
    },
  );

  it.each([
    ['opponent_timed_out', 'Peer got nothing due to timeout.'],
    ['timed_out_waiting_for_our_move', 'Peer got 0.0000000001 XCH due to timeout.'],
    ['lost', 'We lost.'],
  ] as const)('keeps %s copy ahead of reward display', (outcome, text) => {
    const won: KrunkGameState = {
      handler: KrunkHandler.Terminal,
      myTurn: false,
      role: 'alice',
      guesses: [],
      queuedGuesses: [],
      secretWord: 'CRANE',
      revealedWord: 'CRANE',
      outcome: 'win',
      settlementOutcome: outcome,
      moverShare: 100n,
      error: null,
    };

    expect(krunkBoardNotice(won, 'Peer', 100n)).toEqual({
      text,
      kind: 'info',
    });
  });

  it('shows the local guesser receiving the full amount when the picker times out', () => {
    const bob: KrunkGameState = {
      handler: KrunkHandler.Terminal,
      myTurn: false,
      role: 'bob',
      guesses: [],
      queuedGuesses: [],
      secretWord: null,
      revealedWord: null,
      outcome: 'win',
      settlementOutcome: 'opponent_timed_out',
      moverShare: null,
      error: null,
    };

    expect(krunkBoardNotice(bob, 'Peer', 100n)).toEqual({
      text: 'You got 0.0000000001 XCH due to timeout.',
      kind: 'info',
    });
  });

  it('formats bob win amounts as exact XCH', () => {
    expect(krunkWinMessage(100n)).toBe('You won 0.0000000001 XCH!');
    expect(krunkWinMessage(999999n)).toBe('You won 0.000000999999 XCH!');
    expect(krunkWinMessage(1000000n)).toBe('You won 0.000001 XCH!');
    expect(krunkWinMessage(1000000000000n)).toBe('You won 1 XCH!');
  });

  it.each(
    (['accept_settlement', 'we_accepted', 'settled_cleanly'] as const).flatMap((settlement) =>
      [100n, 100n, 20n, 5n, 1n].map((amount, index) => ({
        settlement,
        guessCount: index + 1,
        amount,
      })),
    ),
  )(
    'shows matching payouts on both boards for guess $guessCount / $settlement',
    ({ settlement, guessCount, amount }) => {
      const guesses: KrunkGameState['guesses'] = Array.from({ length: guessCount }, (_, index) => ({
        word: index === guessCount - 1 ? 'NANNY' : 'CRANE',
        clue: index === guessCount - 1 ? [2n, 2n, 2n, 2n, 2n] : [0n, 1n, 0n, 2n, 0n],
      }));
      for (const stake of [500n, 1_000_000_000_000n]) {
        const payout = (stake / 100n) * amount;
        const picker: KrunkGameState = {
          ...initialKrunkGameState('alice'),
          handler: KrunkHandler.Terminal,
          myTurn: false,
          guesses,
          outcome: 'lose',
          settlementOutcome: settlement,
          moverShare: null,
        };
        const guesser: KrunkGameState = {
          ...picker,
          role: 'bob',
          outcome: 'win',
          moverShare: payout,
        };
        expect(krunkBoardNotice(picker, 'You', stake)?.text).toBe(krunkWinMessage(payout));
        expect(krunkBoardNotice(guesser, 'Peer', stake)?.text).toBe(krunkWinMessage(payout));
      }
    },
  );

  it('formats an opponent clean win in chia from game amount minus our share', () => {
    const lost: KrunkGameState = {
      handler: KrunkHandler.Terminal,
      myTurn: false,
      role: 'alice',
      guesses: [{ word: 'CRANE', clue: [2n, 2n, 2n, 2n, 2n] }],
      queuedGuesses: [],
      secretWord: 'CRANE',
      revealedWord: 'CRANE',
      outcome: 'lose',
      settlementOutcome: 'accept_settlement',
      moverShare: null,
      error: null,
    };
    expect(krunkBoardNotice(lost, 'Bob', 1_000_000_000_000n)).toEqual({
      text: 'Bob won 1 XCH!',
      kind: 'info',
    });
  });

  it('derives the clean winner from completed play when outcome projection is late', () => {
    const late: KrunkGameState = {
      handler: KrunkHandler.Terminal,
      myTurn: false,
      role: 'alice',
      guesses: [{ word: 'CRANE', clue: [2n, 2n, 2n, 2n, 2n] }],
      queuedGuesses: [],
      secretWord: 'CRANE',
      revealedWord: null,
      outcome: null,
      settlementOutcome: 'settled_cleanly',
      moverShare: null,
      error: null,
    };
    expect(krunkBoardNotice(late, 'Bob', 100n)).toEqual({
      text: 'Bob won 0.0000000001 XCH!',
      kind: 'info',
    });
  });

  it('derives the scheduled guesser payout for a 3-guess clean solve', () => {
    const lost: KrunkGameState = {
      handler: KrunkHandler.Terminal,
      myTurn: false,
      role: 'alice',
      guesses: [
        { word: 'SLATE', clue: [0n, 0n, 1n, 0n, 0n] },
        { word: 'POACH', clue: [1n, 2n, 2n, 2n, 2n] },
        { word: 'ROACH', clue: [2n, 2n, 2n, 2n, 2n] },
      ],
      queuedGuesses: [],
      secretWord: 'ROACH',
      revealedWord: 'ROACH',
      outcome: 'lose',
      settlementOutcome: 'settled_cleanly',
      moverShare: null,
      error: null,
    };
    expect(krunkBoardNotice(lost, 'Peer', 100n)).toEqual({
      text: 'Peer won 0.00000000002 XCH!',
      kind: 'info',
    });
  });

  it('derives the scheduled guesser payout for a 4-guess clean solve', () => {
    const lost: KrunkGameState = {
      handler: KrunkHandler.Terminal,
      myTurn: false,
      role: 'alice',
      guesses: [
        { word: 'SUITE', clue: [0n, 0n, 1n, 0n, 0n] },
        { word: 'POACH', clue: [1n, 2n, 2n, 2n, 2n] },
        { word: 'COACH', clue: [1n, 2n, 2n, 2n, 2n] },
        { word: 'ROACH', clue: [2n, 2n, 2n, 2n, 2n] },
      ],
      queuedGuesses: [],
      secretWord: 'ROACH',
      revealedWord: 'ROACH',
      outcome: 'lose',
      settlementOutcome: 'settled_cleanly',
      moverShare: null,
      error: null,
    };
    expect(krunkBoardNotice(lost, 'Peer', 100n)).toEqual({
      text: 'Peer won 0.000000000005 XCH!',
      kind: 'info',
    });
  });

  it('aggregates keyboard letter statuses with NYT green-over-amber priority', () => {
    expect(
      krunkLetterStatuses([
        { word: 'CRANE', clue: [0n, 0n, 0n, 0n, 1n] }, // E present
        { word: 'EAGER', clue: [2n, 0n, 0n, 0n, 0n] }, // E correct
      ]),
    ).toEqual({
      C: 'absent',
      R: 'absent',
      A: 'absent',
      N: 'absent',
      E: 'correct',
      G: 'absent',
    });
  });

  it('formats a solved guessing hand for session history', () => {
    expect(
      formatKrunkHandLog(
        'bob',
        10_000_000_000n, // 0.01 XCH
        [
          { word: 'RATES', clue: [0n, 0n, 0n, 0n, 1n] },
          { word: 'SPOIL', clue: [1n, 0n, 1n, 0n, 0n] },
          { word: 'MOUSY', clue: [0n, 2n, 0n, 2n, 2n] },
          { word: 'BOSSY', clue: [2n, 2n, 2n, 2n, 2n] },
        ],
        'BOSSY',
      ),
    ).toEqual([
      'Krunk (guessing) 0.01 XCH',
      '⬛⬛⬛⬛🟧RATES',
      '🟧⬛🟧⬛⬛SPOIL',
      '⬛🟩⬛🟩🟩MOUSY',
      '🟩🟩🟩🟩🟩BOSSY',
    ]);
  });

  it('formats a missed picking hand with a gray reveal line', () => {
    expect(
      formatKrunkHandLog(
        'alice',
        10_000_000_000n,
        [
          { word: 'RATES', clue: [1n, 0n, 0n, 0n, 0n] },
          { word: 'GROIN', clue: [0n, 2n, 2n, 0n, 2n] },
          { word: 'BROWN', clue: [0n, 2n, 2n, 2n, 2n] },
          { word: 'DROWN', clue: [0n, 2n, 2n, 2n, 2n] },
          { word: 'CROWN', clue: [0n, 2n, 2n, 2n, 2n] },
        ],
        'FROWN',
      ),
    ).toEqual([
      'Krunk (picking) 0.01 XCH',
      '🟧⬛⬛⬛⬛RATES',
      '⬛🟩🟩⬛🟩GROIN',
      '⬛🟩🟩🟩🟩BROWN',
      '⬛🟩🟩🟩🟩DROWN',
      '⬛🟩🟩🟩🟩CROWN',
      '⬛⬛⬛⬛⬛FROWN',
    ]);
  });

  it('omits the reveal line when a guess is all green', () => {
    expect(
      formatKrunkHandLog(
        'bob',
        10_000_000_000n,
        [
          { word: 'RATES', clue: [1n, 0n, 0n, 0n, 0n] },
          { word: 'GROIN', clue: [0n, 2n, 2n, 0n, 2n] },
          { word: 'BROWN', clue: [0n, 2n, 2n, 2n, 2n] },
          { word: 'DROWN', clue: [0n, 2n, 2n, 2n, 2n] },
          { word: 'FROWN', clue: [2n, 2n, 2n, 2n, 2n] },
        ],
        'FROWN',
      ),
    ).toEqual([
      'Krunk (guessing) 0.01 XCH',
      '🟧⬛⬛⬛⬛RATES',
      '⬛🟩🟩⬛🟩GROIN',
      '⬛🟩🟩🟩🟩BROWN',
      '⬛🟩🟩🟩🟩DROWN',
      '🟩🟩🟩🟩🟩FROWN',
    ]);
  });
});
