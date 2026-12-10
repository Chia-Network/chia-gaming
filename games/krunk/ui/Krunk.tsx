import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Button } from 'chia-gaming-ui/components/button';
import {
  useKrunkHand,
  canDraftKrunkGuess,
  canQueueKrunkGuess,
  krunkOpponentWordCommitted,
  krunkBoardNotice,
  krunkGuessesWithQueued,
  KrunkHandler,
  KrunkGameState,
  KrunkGuess,
  KrunkRole,
} from './useKrunkHand';
import type { GameMountView } from '../../host';
import { KrunkRules } from './KrunkRules';
import { formatKrunkAmount } from './formatting';
import { krunkLiveRows, useKrunkLiveDraft } from './liveDraft';
import type { KrunkHand, KrunkHandState } from './serialize';

export interface KrunkProps {
  view: GameMountView<KrunkHand>;
  onGameLog?: (lines: string[]) => void;
  myName?: string;
  opponentName?: string;
}

const CLUE_TILE = ['⬛', '🟧', '🟩'] as const;

/** Session-history lines for one finished Krunk half (picker or guesser). */
export function formatKrunkHandLog(
  role: KrunkRole,
  betSize: bigint,
  guesses: KrunkGuess[],
  revealedWord: string | null,
  formatAmount: (mojos: bigint) => string = formatKrunkAmount,
): string[] {
  const roleLabel = role === 'alice' ? 'picking' : 'guessing';
  const lines = [`Krunk (${roleLabel}) ${formatAmount(betSize)}`];
  for (const g of guesses) {
    lines.push(g.clue.map((v) => CLUE_TILE[Number(v)]).join('') + g.word);
  }
  const solved = guesses.some((g) => g.clue.every((v) => v === 2n));
  if (!solved && revealedWord) {
    lines.push('⬛⬛⬛⬛⬛' + revealedWord);
  }
  return lines;
}

export function krunkGameSlots(handState: KrunkHandState): {
  aliceMemberIndex: number;
  bobMemberIndex: number;
  aliceActive: boolean;
  bobActive: boolean;
} {
  const aliceMemberIndex = handState.members.findIndex((member) => member.role === 'alice');
  const bobMemberIndex = handState.members.findIndex((member) => member.role === 'bob');
  if (aliceMemberIndex < 0 || bobMemberIndex < 0 || aliceMemberIndex === bobMemberIndex) {
    throw new Error('Krunk persisted roles must contain one alice and one bob');
  }
  return {
    aliceMemberIndex,
    bobMemberIndex,
    aliceActive: handState.members[aliceMemberIndex].handler !== KrunkHandler.Terminal,
    bobActive: handState.members[bobMemberIndex].handler !== KrunkHandler.Terminal,
  };
}

export function newlyResolvedKrunkIndex(
  resolvedCount: number,
  previousResolvedCount: number,
): number | undefined {
  return resolvedCount > previousResolvedCount ? resolvedCount - 1 : undefined;
}

export interface KrunkTurn {
  /** Null once both boards are finished. */
  kind: 'yours' | 'waiting' | null;
  text: string;
}

/**
 * What the player should do next. Clues are scored automatically and a queued
 * guess sends itself, so only picking a word and guessing are the player's go.
 */
export function krunkTurn(
  alice: Pick<KrunkGameState, 'handler' | 'secretWord'>,
  bob: Pick<KrunkGameState, 'handler' | 'guesses' | 'queuedGuesses'>,
  opponentLabel: string,
): KrunkTurn {
  const aliceDone = alice.handler === KrunkHandler.Terminal;
  const bobDone = bob.handler === KrunkHandler.Terminal;
  if (aliceDone && bobDone) return { kind: null, text: '' };
  if (!aliceDone && alice.secretWord === null) {
    return { kind: 'yours', text: 'Your go: pick a secret word' };
  }
  // The word half can time out before a word is picked. Guessing stays locked then.
  if (alice.secretWord === null) return { kind: 'waiting', text: 'Waiting for the hand to end…' };
  const queued = bob.queuedGuesses.length;
  if (bob.handler === KrunkHandler.BobGuess && queued === 0) {
    return {
      kind: 'yours',
      text: `Your go: guess ${bob.guesses.length + 1} of ${MAX_GUESSES}`,
    };
  }
  if (!bobDone && queued > 0) {
    return {
      kind: 'waiting',
      text: `${queued} ${queued === 1 ? 'guess' : 'guesses'} queued, waiting for ${opponentLabel}…`,
    };
  }
  if (alice.handler === KrunkHandler.AliceClue) return { kind: 'waiting', text: 'Scoring…' };
  if (bobDone) return { kind: 'waiting', text: `Waiting for ${opponentLabel} to guess…` };
  return {
    kind: 'waiting',
    text: krunkOpponentWordCommitted(bob)
      ? `Waiting for ${opponentLabel} to score your guess…`
      : `Waiting for ${opponentLabel} to pick a word…`,
  };
}

const MAX_GUESSES = 5;
const WORD_LEN = 5;
const TILE = 'w-12 h-12 text-xl';
const FLIP_HALF_MS = 400;
const FLIP_STAGGER_MS = 200;
/** Time for one staggered guess row to finish flipping (last letter done). */
const GUESS_ROW_FLIP_MS = (WORD_LEN - 1) * FLIP_STAGGER_MS + 2 * FLIP_HALF_MS;

const CLUE_COLORS: Record<number, { bg: string; border: string }> = {
  2: { bg: '#00875f', border: '#00875f' },
  1: { bg: '#e89f00', border: '#e89f00' },
  0: { bg: '#787c7e', border: '#787c7e' },
};

/** Aggregate keyboard status for one letter across resolved guesses. */
export type KrunkLetterStatus = 'unused' | 'absent' | 'present' | 'correct';

/**
 * Build per-letter keyboard statuses from scored guesses.
 * NYT priority: green > amber > gray. Any green wins; no split key.
 */
export function krunkLetterStatuses(guesses: KrunkGuess[]): Record<string, KrunkLetterStatus> {
  const rank: Record<KrunkLetterStatus, number> = {
    unused: 0,
    absent: 1,
    present: 2,
    correct: 3,
  };
  const out: Record<string, KrunkLetterStatus> = {};
  for (const g of guesses) {
    if (g.clue.every((v) => v === -1n)) continue;
    for (let i = 0; i < 5; i++) {
      const letter = g.word.charAt(i);
      if (!letter) continue;
      const next: KrunkLetterStatus =
        g.clue[i] === 2n
          ? 'correct'
          : g.clue[i] === 1n
            ? 'present'
            : g.clue[i] === 0n
              ? 'absent'
              : 'unused';
      const prev = out[letter] ?? 'unused';
      if (rank[next] > rank[prev]) out[letter] = next;
    }
  }
  return out;
}

const KEYBOARD_ROWS = [
  ['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P'],
  ['A', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L'],
  ['Z', 'X', 'C', 'V', 'B', 'N', 'M', '⌫'],
] as const;

function LetterCell({
  letter,
  clueValue,
  flipDelay,
}: {
  letter: string;
  clueValue: bigint;
  flipDelay?: number;
}) {
  // 3 phases: 'idle' (neutral), 'half' (edge-on, swap color), 'done' (revealed)
  const animationDelay = useRef(flipDelay).current;
  const [phase, setPhase] = useState<'idle' | 'half' | 'done'>(
    animationDelay == null ? 'done' : 'idle',
  );

  useEffect(() => {
    if (animationDelay == null) return;
    setPhase('idle');
    const start = setTimeout(() => setPhase('half'), animationDelay);
    return () => clearTimeout(start);
  }, [animationDelay]);

  useEffect(() => {
    if (phase !== 'half') return;
    const fallback = setTimeout(
      () => setPhase((current) => (current === 'half' ? 'done' : current)),
      FLIP_HALF_MS + 100,
    );
    return () => clearTimeout(fallback);
  }, [phase]);

  const showColor = phase === 'done';
  const color = CLUE_COLORS[Number(clueValue)];
  const style: CSSProperties = {
    transition: `transform ${FLIP_HALF_MS}ms ease-in-out`,
    transform: phase === 'half' ? 'rotateX(90deg)' : 'rotateX(0deg)',
    perspective: '600px',
    ...(showColor && color
      ? { backgroundColor: color.bg, borderColor: color.border, color: 'white' }
      : {}),
  };

  return (
    <div
      className={`inline-flex items-center justify-center rounded border border-canvas-line bg-canvas-bg font-bold uppercase tabular-nums select-none text-canvas-text-contrast ${TILE}`}
      style={style}
      onTransitionEnd={(event) => {
        if (event.propertyName === 'transform' && phase === 'half') {
          setPhase('done');
        }
      }}
    >
      {letter}
    </div>
  );
}

function EmptyCell({ letter }: { letter?: string }) {
  return (
    <div
      className={`inline-flex items-center justify-center rounded border border-dashed border-canvas-line bg-canvas-bg font-bold uppercase text-canvas-text-contrast ${TILE}`}
    >
      {letter ?? ''}
    </div>
  );
}

function TargetCell({ letter, flipDelay }: { letter: string; flipDelay?: number }) {
  // Same flip phases as LetterCell. While animating, hide the letter until
  // the card lands — this row reveals the answer, not a typed guess.
  const animationDelay = useRef(flipDelay).current;
  const [phase, setPhase] = useState<'idle' | 'half' | 'done'>(
    animationDelay == null ? 'done' : 'idle',
  );

  useEffect(() => {
    if (animationDelay == null) return;
    setPhase('idle');
    const start = setTimeout(() => setPhase('half'), animationDelay);
    return () => clearTimeout(start);
  }, [animationDelay]);

  useEffect(() => {
    if (phase !== 'half') return;
    const fallback = setTimeout(
      () => setPhase((current) => (current === 'half' ? 'done' : current)),
      FLIP_HALF_MS + 100,
    );
    return () => clearTimeout(fallback);
  }, [phase]);

  const revealed = phase === 'done';
  const style: CSSProperties = {
    transition: `transform ${FLIP_HALF_MS}ms ease-in-out`,
    transform: phase === 'half' ? 'rotateX(90deg)' : 'rotateX(0deg)',
    perspective: '600px',
    ...(revealed ? { backgroundColor: '#e0e0e0', borderColor: '#999', color: 'black' } : {}),
  };

  return (
    <div
      className={`inline-flex items-center justify-center rounded border border-canvas-line bg-canvas-bg font-bold uppercase tabular-nums select-none text-canvas-text-contrast ${TILE}`}
      style={style}
      onTransitionEnd={(event) => {
        if (event.propertyName === 'transform' && phase === 'half') {
          setPhase('done');
        }
      }}
    >
      {revealed ? letter : ''}
    </div>
  );
}

function PendingGuessRow({ word }: { word: string }) {
  return (
    <div className="flex gap-1">
      {[0, 1, 2, 3, 4].map((i) => (
        <EmptyCell key={i} letter={word.charAt(i)} />
      ))}
    </div>
  );
}

function GuessRow({ guess, animate }: { guess: KrunkGuess; animate?: boolean }) {
  const pending = guess.clue.every((v) => v === -1n);
  if (pending) return <PendingGuessRow word={guess.word} />;
  return (
    <div className="flex gap-1">
      {[0, 1, 2, 3, 4].map((i) => (
        <LetterCell
          key={i}
          letter={guess.word.charAt(i)}
          clueValue={guess.clue[i]}
          flipDelay={animate ? i * FLIP_STAGGER_MS : undefined}
        />
      ))}
    </div>
  );
}

function Grid({
  guesses,
  draft,
  showDraftRow,
  latestAnimateIndex,
}: {
  guesses: KrunkGuess[];
  draft?: string;
  showDraftRow?: boolean;
  latestAnimateIndex?: number;
}) {
  const draftLetters = (draft ?? '').split('').slice(0, 5);
  const rows = [];
  for (let i = 0; i < MAX_GUESSES; i++) {
    if (i < guesses.length) {
      rows.push(<GuessRow key={i} guess={guesses[i]} animate={latestAnimateIndex === i} />);
    } else if (showDraftRow && i === guesses.length) {
      rows.push(
        <div key={i} className="flex gap-1">
          {[0, 1, 2, 3, 4].map((j) => (
            <EmptyCell key={j} letter={draftLetters[j]} />
          ))}
        </div>,
      );
    } else {
      rows.push(
        <div key={i} className="flex gap-1">
          {[0, 1, 2, 3, 4].map((j) => (
            <EmptyCell key={j} />
          ))}
        </div>,
      );
    }
  }
  return <div className="flex flex-col gap-1 items-center">{rows}</div>;
}

function TargetRow({ word, animate }: { word: string; animate?: boolean }) {
  return (
    <div className="flex gap-1 mt-2">
      {[0, 1, 2, 3, 4].map((i) => (
        <TargetCell
          key={i}
          letter={word.charAt(i)}
          flipDelay={animate ? i * FLIP_STAGGER_MS : undefined}
        />
      ))}
    </div>
  );
}

function keyBackground(status: KrunkLetterStatus | undefined): CSSProperties {
  if (status === 'correct') {
    return {
      backgroundColor: CLUE_COLORS[2].bg,
      borderColor: CLUE_COLORS[2].border,
      color: 'white',
    };
  }
  if (status === 'present') {
    return {
      backgroundColor: CLUE_COLORS[1].bg,
      borderColor: CLUE_COLORS[1].border,
      color: 'white',
    };
  }
  if (status === 'absent') {
    return {
      backgroundColor: CLUE_COLORS[0].bg,
      borderColor: CLUE_COLORS[0].border,
      color: 'white',
    };
  }
  return {};
}

function KeyboardKey({
  label,
  status,
  wide,
  disabled,
  onPress,
}: {
  label: string;
  status?: KrunkLetterStatus;
  wide?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      variant="outline"
      disabled={disabled}
      onClick={onPress}
      className={`rounded border-canvas-line font-bold uppercase select-none text-canvas-text-contrast disabled:opacity-40 ${
        wide ? 'h-12 min-w-[3rem] px-2 text-xs' : 'h-12 w-9 px-0 text-sm'
      }`}
      style={keyBackground(status)}
    >
      {label}
    </Button>
  );
}

function OnScreenKeyboard({
  statuses,
  disabled,
  onLetter,
  onBackspace,
}: {
  statuses: Record<string, KrunkLetterStatus>;
  disabled?: boolean;
  onLetter: (letter: string) => void;
  onBackspace: () => void;
}) {
  return (
    <div className="flex flex-col gap-1.5 items-center">
      {KEYBOARD_ROWS.map((row, ri) => (
        <div key={ri} className="flex gap-1.5 justify-center">
          {row.map((key) => {
            if (key === '⌫') {
              return (
                <KeyboardKey key={key} label="⌫" wide disabled={disabled} onPress={onBackspace} />
              );
            }
            return (
              <KeyboardKey
                key={key}
                label={key}
                status={statuses[key]}
                disabled={disabled}
                onPress={() => onLetter(key)}
              />
            );
          })}
        </div>
      ))}
    </div>
  );
}

/**
 * The guess row whose clue should flip in, staggered by letter: the latest
 * clue to resolve. Resolved cells must receive their delay in the render where
 * they mount, since LetterCell latches that initial delay, so the new index is
 * returned during that render.
 */
function useRevealAnimationIndex(guesses: KrunkGuess[]): number | undefined {
  const prevResolvedCountRef = useRef(0);
  const resolvedCount = guesses.filter((g) => !g.clue.every((v) => v === -1n)).length;
  const newlyResolvedIndex = newlyResolvedKrunkIndex(resolvedCount, prevResolvedCountRef.current);
  const [animateIndex, setAnimateIndex] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (newlyResolvedIndex === undefined) return;
    prevResolvedCountRef.current = resolvedCount;
    setAnimateIndex(newlyResolvedIndex);
  }, [newlyResolvedIndex, resolvedCount]);
  return newlyResolvedIndex ?? animateIndex;
}

/** The ring marks the board the player should act on. */
function boardClass(active: boolean): string {
  return `flex flex-col items-center gap-2 rounded-lg p-2 ring-2 ${
    active ? 'ring-primary-solid' : 'ring-transparent'
  }`;
}

const Krunk: React.FC<KrunkProps> = ({ view, onGameLog }) => {
  const interactive = !view.frozen;
  const handState = view.hand.getState();
  const { aliceMemberIndex, bobMemberIndex } = krunkGameSlots(handState);
  const betSize = handState.perPlayerStake * 2n;
  const aliceInHand = handState.members[aliceMemberIndex].handler !== KrunkHandler.Terminal;
  const bobInHand = handState.members[bobMemberIndex].handler !== KrunkHandler.Terminal;
  const aliceInteractive = interactive && aliceInHand;

  const aliceHand = useKrunkHand(view, aliceMemberIndex);

  const bobHand = useKrunkHand(view, bobMemberIndex);
  const setAliceSecretWord = aliceHand.setSecretWord;
  const submitBobGuessMove = bobHand.submitGuess;
  const queueBobGuess = bobHand.queueGuess;
  const submitNextQueuedBobGuess = bobHand.submitNextQueuedGuess;

  // Write each half to the session history panel when it finishes.
  // The two games can complete at different times; log them separately.
  const aliceLogFiredRef = useRef(false);
  const bobLogFiredRef = useRef(false);
  useEffect(() => {
    if (aliceHand.gameState.handler !== KrunkHandler.Terminal || aliceLogFiredRef.current) {
      return;
    }
    aliceLogFiredRef.current = true;
    onGameLog?.(
      formatKrunkHandLog(
        'alice',
        betSize,
        aliceHand.gameState.guesses,
        aliceHand.gameState.revealedWord ?? aliceHand.gameState.secretWord,
        formatKrunkAmount,
      ),
    );
  }, [
    aliceHand.gameState.handler,
    aliceHand.gameState.guesses,
    aliceHand.gameState.revealedWord,
    aliceHand.gameState.secretWord,
    betSize,
    onGameLog,
  ]);
  useEffect(() => {
    if (bobHand.gameState.handler !== KrunkHandler.Terminal || bobLogFiredRef.current) {
      return;
    }
    bobLogFiredRef.current = true;
    onGameLog?.(
      formatKrunkHandLog(
        'bob',
        betSize,
        bobHand.gameState.guesses,
        bobHand.gameState.revealedWord,
        formatKrunkAmount,
      ),
    );
  }, [
    bobHand.gameState.handler,
    bobHand.gameState.guesses,
    bobHand.gameState.revealedWord,
    betSize,
    onGameLog,
  ]);

  // Word picker gate: must commit secret word (alice side) before Bob input.
  const wordCommitted = aliceHand.gameState.secretWord !== null;
  const [wordDraft, setWordDraft] = useState('');
  const [guessDraft, setGuessDraft] = useState('');
  const guessQueue = bobHand.gameState.queuedGuesses;

  const displayQueue = guessQueue;
  const displayedBobGuesses = krunkGuessesWithQueued(bobHand.gameState.guesses, displayQueue);
  const latestAnimateIndex = useRevealAnimationIndex(bobHand.gameState.guesses);
  // The picker's board flips each clue the same way the guesser's does.
  const aliceAnimateIndex = useRevealAnimationIndex(aliceHand.gameState.guesses);

  const bobRevealedWord = bobHand.gameState.revealedWord;
  const bobSolved = bobHand.gameState.guesses.some((g) => g.clue.every((v) => v === 2n));
  const bobMissed = bobRevealedWord != null && !bobSolved;
  const animateBobReveal = bobMissed && latestAnimateIndex === bobHand.gameState.guesses.length - 1;
  // Wait for the final guess row to finish flipping before mounting the
  // answer row, so its flip starts only after that animation ends.
  const [bobRevealReady, setBobRevealReady] = useState(false);
  useEffect(() => {
    if (!bobMissed) {
      setBobRevealReady(false);
      return;
    }
    if (!animateBobReveal) {
      setBobRevealReady(true);
      return;
    }
    setBobRevealReady(false);
    const t = setTimeout(() => setBobRevealReady(true), GUESS_ROW_FLIP_MS);
    return () => clearTimeout(t);
  }, [bobMissed, animateBobReveal]);

  const filledGuessCount = bobHand.gameState.guesses.length + displayQueue.length;
  const isBobGuessPhase =
    interactive &&
    bobInHand &&
    wordCommitted &&
    bobHand.gameState.role === 'bob' &&
    bobHand.gameState.handler === KrunkHandler.BobGuess;
  const canDraftGuess =
    interactive &&
    bobInHand &&
    canDraftKrunkGuess(wordCommitted, bobHand.gameState.handler, filledGuessCount);
  const canQueueGuess =
    interactive &&
    bobInHand &&
    canQueueKrunkGuess(wordCommitted, bobHand.gameState.handler, filledGuessCount);

  // Submit queued input when protocol authority advances to Bob's guess turn.
  // Rust confirms the move before the hand removes its queued draft.
  useEffect(() => {
    if (!interactive) return;
    if (!isBobGuessPhase || guessQueue.length === 0) return;
    if (bobHand.gameState.handler !== KrunkHandler.BobGuess) return;
    submitNextQueuedBobGuess();
  }, [
    isBobGuessPhase,
    interactive,
    guessQueue.length,
    bobHand.gameState.handler,
    submitNextQueuedBobGuess,
  ]);

  // Queued guesses and typing are separate, so the opponent can check that
  // queueing a guess replaces the typing.
  const opponentDraft = useKrunkLiveDraft(
    view,
    {
      row: bobHand.gameState.guesses.length,
      queued: bobInHand ? displayQueue : [],
      typing: bobInHand ? guessDraft : '',
    },
    { own: wordCommitted, opponent: krunkOpponentWordCommitted(bobHand.gameState) },
  );
  const opponentRows = aliceInHand
    ? krunkLiveRows(opponentDraft, aliceHand.gameState.guesses.length)
    : [];

  const pickingWord = aliceInteractive && !wordCommitted;
  const showWordDraft = aliceInHand && !wordCommitted;
  // Prefer pick while the secret word is still needed; otherwise guess
  // whenever there is room to type/queue — including while BobWaiting on a clue.
  const keyboardMode: 'pick' | 'guess' | null = pickingWord
    ? 'pick'
    : canDraftGuess
      ? 'guess'
      : null;
  const activeDraft = keyboardMode === 'pick' ? wordDraft : guessDraft;
  const showGuessDraft = canDraftGuess || guessDraft.length > 0;
  const keyboardFocusRef = useRef<HTMLDivElement>(null);

  const commitWord = useCallback(() => {
    if (wordDraft.length !== 5) return false;
    if (!setAliceSecretWord(wordDraft)) return false;
    setWordDraft('');
    return true;
  }, [wordDraft, setAliceSecretWord]);

  const submitGuess = useCallback(() => {
    if (guessDraft.length !== 5) return false;
    // Always allow queueing when not in a live send phase (waiting on
    // commit or clue). Send immediately only when it is our guess turn
    // and the queue is empty.
    if (isBobGuessPhase && guessQueue.length === 0) {
      if (!submitBobGuessMove(guessDraft)) return false;
    } else if (canQueueGuess || (isBobGuessPhase && guessQueue.length > 0)) {
      if (filledGuessCount >= MAX_GUESSES) return false;
      queueBobGuess(guessDraft);
    } else {
      return false;
    }
    setGuessDraft('');
    return true;
  }, [
    guessDraft,
    isBobGuessPhase,
    canQueueGuess,
    guessQueue.length,
    filledGuessCount,
    submitBobGuessMove,
    queueBobGuess,
  ]);

  const submitActive = useCallback(() => {
    const submitted =
      keyboardMode === 'pick' ? commitWord() : keyboardMode === 'guess' ? submitGuess() : false;
    if (submitted) keyboardFocusRef.current?.focus();
  }, [keyboardMode, commitWord, submitGuess]);

  const themLabel = view.opponentName ?? 'Opponent';

  const handComplete =
    bobHand.gameState.handler === KrunkHandler.Terminal &&
    aliceHand.gameState.handler === KrunkHandler.Terminal;

  const bobBoardNotice = useMemo(
    () =>
      bobHand.rejection
        ? { text: bobHand.rejection, kind: 'error' as const }
        : krunkBoardNotice(bobHand.gameState, themLabel, handState.perPlayerStake),
    [bobHand.gameState, bobHand.rejection, themLabel, handState.perPlayerStake],
  );

  const aliceBoardNotice = useMemo(
    () =>
      aliceHand.rejection
        ? { text: aliceHand.rejection, kind: 'error' as const }
        : krunkBoardNotice(aliceHand.gameState, themLabel, handState.perPlayerStake),
    [aliceHand.gameState, aliceHand.rejection, themLabel, handState.perPlayerStake],
  );

  const turn = interactive
    ? krunkTurn(aliceHand.gameState, bobHand.gameState, themLabel)
    : { kind: null, text: '' };
  const guessBoardActive = turn.kind === 'yours' && wordCommitted;
  const wordBoardActive = turn.kind === 'yours' && !wordCommitted;

  const letterStatuses = useMemo(
    () => krunkLetterStatuses(bobHand.gameState.guesses),
    [bobHand.gameState.guesses],
  );

  const typeLetter = useCallback(
    (letter: string) => {
      if (keyboardMode === null) return;
      const setter = keyboardMode === 'pick' ? setWordDraft : setGuessDraft;
      setter((prev) => {
        if (prev.length >= 5) return prev;
        return (prev + letter.toUpperCase()).replace(/[^A-Z]/g, '').slice(0, 5);
      });
    },
    [keyboardMode],
  );

  const backspace = useCallback(() => {
    if (keyboardMode === null) return;
    const setter = keyboardMode === 'pick' ? setWordDraft : setGuessDraft;
    setter((prev) => prev.slice(0, -1));
  }, [keyboardMode]);

  // Physical keyboard for pick/guess drafting.
  useEffect(() => {
    if (!interactive) return;
    if (keyboardMode === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (activeDraft.length === 5) submitActive();
        return;
      }
      if (e.key === 'Backspace') {
        e.preventDefault();
        backspace();
        return;
      }
      if (/^[a-zA-Z]$/.test(e.key)) {
        e.preventDefault();
        typeLetter(e.key);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [interactive, keyboardMode, activeDraft, submitActive, backspace, typeLetter]);

  // Label tracks the next action the player needs, even while waiting.
  const actionLabel = !wordCommitted ? 'Pick' : 'Guess';
  const actionEnabled =
    keyboardMode === 'pick'
      ? wordDraft.length === 5
      : keyboardMode === 'guess' && guessDraft.length === 5 && (isBobGuessPhase || canQueueGuess);
  return (
    <div className="relative flex flex-col gap-4 items-center py-4">
      <div className="absolute right-0 top-4 z-10">
        <KrunkRules />
      </div>
      <p
        role="status"
        data-turn={turn.kind ?? undefined}
        className={`min-h-9 rounded-full px-4 py-1.5 text-center text-sm font-semibold ${
          turn.kind === 'yours'
            ? 'bg-primary-solid text-primary-on-primary'
            : turn.kind === 'waiting'
              ? 'bg-canvas-bg text-canvas-text'
              : ''
        }`}
      >
        {turn.text}
      </p>
      <div className="flex gap-6 items-start justify-center">
        {/* Left: Bob's guessing board (my guesses) */}
        <div className={boardClass(guessBoardActive)}>
          <p className="text-center text-sm font-semibold text-canvas-text-contrast">
            Hand {bobMemberIndex + 1} · Your guesses
          </p>
          <Grid
            guesses={displayedBobGuesses}
            draft={guessDraft}
            showDraftRow={showGuessDraft}
            latestAnimateIndex={latestAnimateIndex}
          />
          {bobMissed && bobRevealReady && bobRevealedWord ? (
            <TargetRow word={bobRevealedWord} animate={animateBobReveal} />
          ) : (
            <div className="flex gap-1 mt-2">
              {[0, 1, 2, 3, 4].map((i) => (
                <EmptyCell key={i} />
              ))}
            </div>
          )}
          <p
            className={`min-h-5 max-w-60 text-center text-xs ${
              bobBoardNotice?.kind === 'error'
                ? 'text-red-600'
                : bobBoardNotice?.kind === 'win'
                  ? 'font-semibold text-canvas-text-contrast'
                  : 'text-canvas-text-contrast'
            }`}
          >
            {bobBoardNotice?.text ?? ''}
          </p>
        </div>

        {/* Right: Alice's board (opponent guessing my word) */}
        <div className={boardClass(wordBoardActive)}>
          <p className="text-center text-sm font-semibold text-canvas-text-contrast">
            Hand {aliceMemberIndex + 1} · {themLabel}&apos;s guesses
          </p>
          <Grid
            guesses={krunkGuessesWithQueued(aliceHand.gameState.guesses, opponentRows.slice(0, -1))}
            draft={opponentRows.at(-1)}
            showDraftRow={opponentRows.length > 0}
            latestAnimateIndex={aliceAnimateIndex}
          />

          {showWordDraft ? (
            <div className="flex gap-1 mt-2">
              {[0, 1, 2, 3, 4].map((i) => (
                <EmptyCell key={i} letter={wordDraft.charAt(i)} />
              ))}
            </div>
          ) : aliceHand.gameState.secretWord ? (
            <TargetRow word={aliceHand.gameState.secretWord} />
          ) : null}
          <p
            className={`min-h-5 max-w-60 text-center text-xs ${
              aliceBoardNotice?.kind === 'error' ? 'text-red-600' : 'text-canvas-text-contrast'
            }`}
          >
            {aliceBoardNotice?.text ?? ''}
          </p>
        </div>
      </div>

      <div
        ref={keyboardFocusRef}
        tabIndex={-1}
        className="flex flex-col items-center gap-2 focus:outline-none"
      >
        <OnScreenKeyboard
          statuses={letterStatuses}
          disabled={!interactive || keyboardMode === null || handComplete}
          onLetter={typeLetter}
          onBackspace={backspace}
        />
        <Button
          size="sm"
          disabled={!interactive || !actionEnabled || handComplete}
          onClick={submitActive}
        >
          {actionLabel}
        </Button>
      </div>
    </div>
  );
};

export default Krunk;
