# Overview: Chia Gaming State Channels

The puzzles are written in Rue, whose docs are at
<https://github.com/xch-dev/rue-docs>. See [Puzzles](#puzzles) for where they
live, and `puzzles/games/types.rue` for the types that game factories and
handlers share.

This document provides the conceptual foundation for the `chia_gaming`
codebase — a system for playing two-player games over Chia state channels.
For detailed coverage of specific areas, see [Further Reading](#further-reading)
at the end of this document.

**Early beta status:** The project works, but bugs are still likely. Its
unreleased-format policy is stated in
[Unreleased app-owned formats](#unreleased-app-owned-formats).

## Table of Contents

- [Overview](#overview)
- [Design Philosophy: Fail Fast](#design-philosophy-fail-fast)
- [Unreleased app-owned formats](#unreleased-app-owned-formats)
- [Persistence transactionality](#persistence-transactionality)
- [State Channels: The Core Idea](#state-channels-the-core-idea)
- [Coin Hierarchy](#coin-hierarchy)
- [The Potato Protocol](#the-potato-protocol)
- [Reference Games](#reference-games)
- [Handler Architecture](#handler-architecture)
- [Code Organization](#code-organization)
- [Key Types](#key-types)
- [Further Reading](#further-reading)

---

## Overview

Two players fund a **state channel** on the Chia blockchain. Once the channel is
open, they play games entirely off-chain, exchanging signed messages. The
blockchain is only needed in two cases:

1. **Clean shutdown** — both players agree the channel is done, and they split
   the funds.
2. **Dispute** — one player misbehaves (sends an invalid move, goes offline,
   etc.), and the other player forces the game state on-chain for the blockchain
   to resolve.

This design means most games never touch the blockchain at all. The on-chain
path exists purely as a **threat** that keeps both players honest: if you cheat,
your opponent can prove it on-chain and take your money.

---

## Design Philosophy: Fail Fast

This codebase **fails fast**: when something is wrong, it surfaces the error at
the point of detection rather than papering over it. The goal is that bugs get
diagnosed and fixed at their source, not masked by defensive code that lets a
corrupted state limp along and produce a confusing failure somewhere else later.

Concretely, this means **no belt-and-suspenders backstops** — no silently
swallowing an unexpected event, no "just in case" idempotency guard around a
call that should only happen once, no defaulting a value that should never be
absent. Such backstops trade a loud, locatable failure for a quiet, mislocated
one; they hide the very bug that needs fixing and tend to accumulate into a
system nobody fully understands. When you are tempted to add a guard, first ask
whether the condition it guards against can actually occur in correct operation.
If it cannot, assert instead — don't tolerate it.

The one essential distinction is the **trust boundary**:

- **Untrusted input** — data from a peer or the blockchain — is validated and
  rejected gracefully. A peer sending a bad batch is a protocol violation we
  expect and handle (reject the batch, go on-chain); it is not a bug in our
  code, so it must never crash us.
- **Internal invariants** — conditions that can only be false if _our own_ code
  is wrong — fail loudly. These use `game_assert!` / `game_assert_eq!`, which
  panic in debug/test builds (so the bug is impossible to miss) and return an
  `Err` in release builds (so a deployed process degrades into an error
  notification rather than corrupting state). The simulator applies the same
  principle on the chain side via strict mode. See
  [Invariant Assertions](INTERNALS.md#invariant-assertions-game_assert--game_assert_eq)
  and [Simulator Strictness](INTERNALS.md#simulator-strictness).

For example, an attempt to make a game move after a terminal move (one whose
validation program is nil) can only happen if a caller is buggy — so the move
handler asserts rather than silently discarding the move. Discarding it would
hide the bug and leave the broken caller in place to cause subtler problems
later.

---

## Unreleased app-owned formats

Before the initial beta, no player-app or hub persistence format is a released
compatibility contract. App-owned browser envelopes, IndexedDB layouts, WASM
cradles, and game-owned saved state therefore decode only their current format:
incompatible changes advance the relevant version, with no migration,
predecessor fallback, alias, or dual read for formats that never shipped.
Explicit versions remain in place as centralized migration hooks for the first
released predecessor.

This policy does not relax deployed external compatibility. Wallet and Cloud
RPCs, Chia offer compression and bech32 handling, Coinset JSON, peer and
on-chain protocols, and historical signed-unroll recognition remain
compatibility-sensitive contracts.

---

## Persistence transactionality

Local acceptance starts the Rust peer session. Its setup state constructs the
outgoing proposal and requests the wallet reward address through the host;
the returned address lets Rust create the channel engine in the same session.
Rust also owns reliable peer numbering, acknowledgements, ordering, and replay,
including consent/rejection delivery policy, terminal-message tracking, queue
draining and send attempts (`src/peer_session.rs` and `src/peer_session/session.rs`). The accepted
Rust session directly contains the reliability state and channel; native calls
and results connect them without internal JavaScript conversions or callbacks.
Delivery operations are methods on that owning session, with the host passed per
call. State and channel borrows end before any host callback.
TypeScript invokes gameplay, chain observations and serialization as methods
on that same exported object, with no numeric channel lookup or forwarding wrapper.
Retirement releases the channel; a carrier replacement preserves the same Rust
owner, TypeScript host adapter, consumer callbacks, and checkpoint coordinator.
The constructor receives fresh seed material directly. The channel owns its RNG;
seed and RNG are excluded from persistence. Wallet bundles and fee-source results
cross as structured values with exact `BigInt` amounts.
TypeScript owns the connections, provides the socket-send callback and wallet
requests, and performs the aggregate checkpoint. It reports connection events
and checkpoint outcomes without inspecting or manipulating protocol queues. Pending proposal and
retained rejection records are distinct from the accepted session lifetime.

Persistence is crash transactionality over the residue of a completed drain,
not continuous autosave and not a substitute for in-process rollback. A drain
owner consumes one stimulus and all consequences to a fixed point, then captures
the minimal state that remains authoritative or unresolved. If the process is
lost, rehydrating the last successful boundary supplies the rollback
implicitly. Explicit clone/restore is reserved for a narrow operation that can
fail while the process continues—such as untrusted peer validation, a chain
observation, or synchronous game-hand mutation—and its temporary working copy
must disappear before capture.

Application owns the TypeScript session instance and its startup/retirement;
wallet connection attempts do not own or clear that session. WASM initialization
uses a shared loader, and restore invokes the existing Rust session directly.
The live `SessionController` is the only dirty/coalescing scheduler. It owns
protocol/controller/UI/transport drains and folds preference, history, funding,
fee, and rejection mutations into the same quiescent snapshot. Channel-funding
and fee-attachment owners still checkpoint a reservation before mutating the
provider. Before session execution has serializable WASM fields and becomes
the persistence owner, reliable negotiation, rejection, and other explicit
product boundaries build and write a whole-root snapshot immediately.
`StorageRepository` owns the in-memory aggregate, storage authority, and exact
serialized whole-root writes; it does not schedule, debounce, or capture state.

An ordinary checkpoint failure does not stop play: project and release the
captured boundary once, keep the latest in-memory root dirty, warn once per
degradation episode, and retry on later activity without replaying released
effects. Authority loss instead fences the obsolete owner. External work that
is still unresolved at the fixed point remains durable until an explicit
completion, acknowledgement, cancellation, replacement, or terminal event
retires it.

Durable inventory, grouped by restore consumer:

- **Boot and UI:** identity, preferences, bounded history/logs, user-authored
  compose values, actionable proposal/retry and clean-shutdown intent, policy
  timer timestamps, last displayed hand, and frozen terminal presentation.
- **Live session and peer transport:** the opaque Rust cradle, pairing facts,
  unacknowledged reliable frames, terminal handoff, and bounded rejection
  records; the receive reorder buffer is reconstructed by replay.
- **Wallet and submission recovery:** provider scope, unresolved wallet
  obligations, retained transaction/submission and replay intent, retired IDs,
  and pending puzzle/solution requests. Wallet result bytes are deliberately
  not durable; reservation identity is sufficient for cancel-and-reoffer
  recovery. In Rust, the replay epoch, `pending_coin_solution_requests`, and
  `retired_submission_ids` are durable deduplication or unresolved-work markers.
- **Chain reconciliation:** the previous snapshot height and present/vanished
  coin baselines, channel-status deduplication, and timeout-submission markers.
  The corresponding `last_channel_status` and `timeout_finish_submitted` fields
  are retained protocol residue needed to detect downtime reorgs and avoid
  duplicate work, not disposable caches.
- **Deliberately transient:** peer-message, chain-observation, local-hand, and
  batch-plan rollback copies, adapter flights, promises, generated effects,
  projection-only warnings, and other consumed or reconstructible work.

Before admitting a field to a current persistence schema, name all four:
**drain owner**, **restore consumer**, **why reconstruction is impossible or
unsafe**, and **retirement event**. Importance alone is not a durability
argument; a field without all four stays transient.

---

## State Channels: The Core Idea

The channel coin must be spent by **mutual agreement** of both parties — they
always sign it getting spent to an **unroll coin**.

An unroll coin has a **sequence number** and knowledge of what it will be spent
to if it manages to unroll to its state (i.e., if nobody challenges it before
the timeout).

Sequence numbers enable **preemption**: the opposing player can challenge an
unroll attempt by presenting a **later sequence number**, which immediately
causes a spend to a more up-to-date state. This prevents a player from trying
to unroll to a stale (advantageous-to-them) state.

The key insight: every off-chain move produces a new mutually-signed unroll
commitment with an incremented sequence number. Each player holds the latest
state received from the opponent, while the sender retains the preceding
fully-signed state until the next pass. If either player publishes an old state,
the other can preempt with the newer opposite-parity state they received.

---

## Coin Hierarchy

```
Funding coins (one per player)
    │
    ├── Receiver offer → Settlement → one-time Pre-launcher
    │                                      │
    │                                      ▼
    │                           zero-value Singleton Launcher
    ├── Initiator offer → Settlement → quoted Contribution Coin
    │                                      │
    │                                      └── asserts launcher announcement
    │
    └──────────────────────────────▶ Channel Coin ── 2-of-2 multisig
             │
             ▼  (spend to unroll)
         Unroll Coin ── puzzles/unroll.rue (sequence number, default conditions)
             │
             ▼  (timeout / preemption)
         ┌───┴───────────────────────┐
         │                           │
         ▼                           ▼
         Reward Coins (balances)     Game Coins ── referee puzzle (curried with RefereePuzzleArgs)
                                         │
                                         ▼  (move / timeout / slash)
                                     New Game Coin or Payout Coins
```

### Channel Coin

- Created as a child of a **zero-value standard singleton launcher**. The
  receiver's persisted funding offer fixes its ancestry through a signed one-time
  pre-launcher; the initiator's quoted contribution coin asserts the launcher's
  announcement. CHIP-25 messages bind both wallet spends without host-selected
  coin IDs.
- Controlled by a **2-of-2 aggregate signature** — neither player can spend it
  alone.
- Every off-chain state update produces a new signed commitment for how this
  coin would be spent (to the unroll coin). The actual coin on-chain doesn't
  move until someone initiates a dispute or shutdown.
- On clean shutdown, both players agree to spend the channel coin directly to
  payout coins (no unroll needed).

**Key code:** `src/channel_state/types/channel_coin.rs`,
`ChannelState` in `src/channel_state/mod.rs`

### Unroll Coin

The unroll coin implements the **optimistic rollback** mechanism:

- **Curried parameters:** `SHARED_PUBKEY` (aggregate 2-of-2 unroll public
  key), `OLD_SEQUENCE_NUMBER`, `DEFAULT_CONDITIONS_HASH`
- **Solution:** The conditions list, passed as the dotted-pair cdr of the
  puzzle args. Dispatch is via `shatree(conditions) == DEFAULT_CONDITIONS_HASH`.
- **Timeout path** (hash matches): The conditions are returned as-is. They
  include `ASSERT_HEIGHT_RELATIVE` so the spend can only land after the
  timeout elapses. These conditions create the game coins and reward coins
  reflecting the last agreed state.
- **Preemption path** (hash does not match): The puzzle checks that the
  conditions contain a **higher sequence number** with the correct parity,
  then prepends `AGG_SIG_UNSAFE SHARED_PUBKEY (shatree conditions)` and
  returns. The aggregate signature from both unroll keys ensures the
  conditions were co-signed.

**Parity rule.** Each player only ever sends half-signed states of one parity
to the opponent (based on `started_with_potato`), so each player can only
fully sign states of the parity they _receive_. The unroll puzzle requires
that a preempting state has the opposite parity from the published unroll.
This prevents a rollback attack: without the rule, a malicious player could
publish a very old unroll and immediately preempt it with a less-old-but-still-
stale state of the same parity — one they can fully sign — effectively rolling
back to a favorable earlier state. The parity constraint means you cannot both
publish and preempt; only your opponent can preempt your unroll.

The handshake establishes this invariant immediately. The receiver's D message
gives the initiator the fully signed even state 0. The initiator's E message
gives the receiver the fully signed odd state 1 with the same opening payout.
The receiver then starts off-chain play with the potato and sends even state 2
in the first ordinary Batch.

**Unroll state tracking.** The code tracks `latest_sent_unroll` (the most
recent unroll we sent the opponent) and `latest_received_unroll` (the most
recent unroll received from them). For preemption, only the latest state
is needed — it has the highest sequence number and the correct parity.
However, the opponent can broadcast _any_ unroll we ever sent them (all
carry valid aggregate signatures from the time they were created). To
identify these on-chain, the `ChannelState` maintains an
`unroll_puzzle_hash_map` that maps each unroll puzzle hash to a compact
historical record: state number, committed conditions hash, and timeout
conditions. The map deliberately does not retain historical signatures or
preemption conditions; preemption always uses a latest full record. When a
channel coin spend is detected, the `CREATE_COIN` puzzle hashes in the
on-chain conditions are matched against this map to identify which unroll
landed. Classification happens then, in `channel_coin_spent`: an old
opposite-parity state is preempted, an old same-parity state we signed is
resolved with its stored timeout conditions, and a spend we never signed
(unknown puzzle hash) or whose conditions do not match the signed record is
an error. A state we have not reached cannot be in the map, so it fails the
same never-signed check. Those old puzzle hashes cannot be
discarded: the opponent may publish any previously signed unroll, so
recognizing every historical hash is how we tell a signed timeout record
from a spend we never signed.

Browser session persistence stores the serialized game session as raw binary in
IndexedDB. Compact historical unroll records are therefore part of the durable
minimum even though obsolete full signatures and preemption conditions are not.

**Key code:** `src/channel_state/types/unroll_coin.rs`,
`puzzles/unroll.rue`

### Game Coin (Referee)

Each active game in the channel becomes a separate **game coin** when forced
on-chain. The game coin's puzzle is the **referee puzzle** curried with the
current game state (`RefereePuzzleArgs`).

The referee enforces game rules on-chain:

- **Move:** Advance the game state (creates a new game coin with updated args)
- **Timeout:** If the current mover doesn't act within `game_timeout` blocks,
  the pot is split according to `mover_share` (see
  [Referee Puzzle Args](ON_CHAIN.md#referee-puzzle-args) for semantics)
- **Slash:** If a previous move was provably invalid, the opponent can slash and
  take the funds

**Key code:** `src/referee/mod.rs`, `src/referee/types.rs`,
`puzzles/referee/referee.rue`

---

## The Potato Protocol

Off-chain communication uses a **"potato"** — a turn-taking token that grants
the holder permission to update state. Only the player holding the potato can:

- Propose a new game
- Accept or cancel a game proposal
- Make a move
- Accept a game result (accept_settlement)
- Initiate clean shutdown

When a player wants to act but doesn't have the potato, they **request** it.
The other player passes it (along with any pending state updates) in their next
message.

Each potato pass includes a re-signed unroll commitment, ensuring both players
always have the latest co-signed state.

The potato prevents race conditions: since only one player can update state at a
time, there's no ambiguity about move ordering.

### Batch Protocol

Every ordinary potato pass is a single `PeerMessage::Batch` containing:

1. `**actions: Vec<BatchAction>`\*\* — zero or more game operations to apply
   sequentially:

- `Propose` — propose one factory-derived request
- `AcceptProposal` — accept one pending proposal
- `CancelProposal` — cancel one pending proposal
- `Move` — make a game move
- `AcceptSettlement` — accept a game result (end game)

2. `**signatures: StateUpdateSignatures`\*\* — two half-signatures covering the final
   channel state after all actions in the batch have been applied:

- A half-signature of the **channel coin** spend committing to the new unroll
  coin (so both players can unroll to the latest agreed state).
- A half-signature for **preempting the unroll coin** to this state (so the
  recipient can prove they have a more recent state if the opponent publishes
  a stale unroll).
  Both are half-signatures because the channel coin and unroll coin are 2-of-2
  constructions — each potato pass carries the sender's half, and the receiver
  combines it with their own to form the full aggregate signature.
  The signatures are always verified. Clean shutdown is not a Batch field: the
  potato holder sends `PeerMessage::CleanShutdown { channel_half_sig }`. Both
  peers derive the same canonically ordered direct payouts from the agreed
  balances and handshake reward puzzle hashes. The responder returns only its
  half in `PeerMessage::CleanShutdownComplete { channel_half_sig }`; each peer
  locally combines and consensus-validates the finished spend before submission.
  If actions are queued before shutdown, they are first flushed in an ordinary
  Batch and the sender requests the potato back.

The receiver processes actions sequentially and rejects the entire batch if any
action fails validation. Untrusted `PeerMessage::Batch` processing runs against
an explicit cloneable rollback snapshot containing channel state, local actions,
incoming messages, potato ownership, peer-potato intent, clean-shutdown
correlation, last spend commitment, and height. If any action or signature
verification fails, the complete working state is restored and no effects or
replacement phase are published. A separate narrow snapshot protects received
`CleanShutdown`, which cancels proposals before its peer signature is
validated. Other trusted local mutations fail loudly instead of paying for a
broad transactional wrapper. Invalid peer data triggers go-on-chain only after
rollback.

After a valid received batch commits, queued local game actions are reconciled
once against the new peer state. Known stale moves, settlements, and cheats are
removed with `ActionFailed`; the remaining queue is drained once. An unexpected
local drain failure is an internal error, not a retryable peer-batch condition.
That drain builds a narrow local `BatchPlan` over a cloned channel, queue
disposition, and staged effects. It commits only after cached-unroll
finalization succeeds. A trusted action error removes and attributes only the
failing action while preserving every other queued action in order; a
finalization error preserves the full queue. This packaging boundary is not a
general rollback or retry mechanism. `OffChainPhase` exclusively owns planning
and commit: planning mutates only the `BatchPlan`; commit replaces the live
channel and queue and publishes effects together. `BatchPlan` owns and mutates
only durable protocol and queue working state. Transient, nonserialized caches
remain outside the plan and are not transactionally cloned. Tests reach this
behavior through the concrete test-only `OffChainPhase` seam on `GameSession`,
not test operations implemented by every lifecycle phase.

This rollback scope is an architectural invariant. Core atomicity exists to
isolate mutations made while validating untrusted peer input; it is not a
general transaction abstraction for trusted local UI calls, height updates,
coin observations, ordinary queue drains, or `go_on_chain`. Do not widen the
snapshot boundary to those paths. A valid peer batch must commit before stale
local intents are reconciled.

Because the batch comes with the potato, the sender constructed it while holding
the definitive state. Every action in the batch should be valid against that
state — any failure is a protocol violation by the peer, not a benign race.

The sender is responsible for ordering actions correctly. Proposal acceptances
run in batch order against the balances left by earlier actions.

Only one move per game is allowed per batch, enforced by the existing turn-taking
rules (you can't move on your opponent's turn).

The `current_state_number` increments once per batch, not per action.

### Message-Level Validation

Before batch processing begins, two checks protect the receiver:

- **Local receive policy:** The browser defaults reject message bodies larger
  than 10 MiB and bound future-number distance, queued message count, and queued
  bytes. These configurable denial-of-service limits are local policy, not
  negotiated protocol constants.
- **Double-potato detection:** If a `Batch` arrives while we already hold the
  potato (`PotatoState::Present`), it is rejected as a protocol violation.
  Only one player can hold the potato at a time; receiving a second batch
  means the peer is misbehaving.

### Local Action Queueing

When a local action is requested (move, proposal, accept, etc.), it follows a
unified pattern:

1. The action is placed on an internal queue.
2. The session requests or uses the potato:

- If we hold the potato: drain all queued actions into a single batch and send
- If we don't hold the potato: send a `RequestPotato` message

This ensures that multiple user actions between potato receives are
automatically batched together.

Moves have a stricter preparation boundary than the other queue entries. The
local move directive first validates that this game currently grants us the
turn and has no queued or pending move, then immediately runs the my-turn
handler. A tagged two-value rejection is returned synchronously as
`MoveRejected`; the invalid readable is never queued. Success queues only the
durable, uncurried `PreparedMove` handler outputs: move bytes, mover share,
waiting handler, and optional message parser. It retains no validator programs
or maximum move size. The readable UI input and entropy are not retained, nor
are later-derived transaction data, a curried referee, or a referee puzzle hash.

When the potato is available—or when an already prepared move is actuated
on-chain—the engine runs the current validator from the factory registry with
the move and nil evidence, resolves a returned non-nil next validator hash in
that registry, and consumes the `PreparedMove` to apply the referee transition,
curry and hash the resulting puzzle, sign as required, and send the batch or
spend. The registry is a proper nonempty list in factory field 9: its first
entry is initially current and later order is irrelevant because lookup is by
tree hash. A nil next validator hash is terminal and must agree with a nil next
handler. Mover share remains handler-owned. The engine does not run the my-turn
handler again. Only after application
does the separate `cached_redo_actions` state record the post-application facts
needed to replay a move after an unroll; the prepared queue is not the redo
cache.

On receipt, validator execution has three distinct jobs and is deliberately not
collapsed into one cached probe. Rust first runs the current local
factory-registry program with the bounded move and nil evidence to discover the
candidate next hash, state, and size limit. It then commits those values into a
real referee and slash-invokes nil evidence. A surviving move is evaluated with
the committed arguments to supply state to the their-turn handler, after which
every handler evidence candidate is tried in order through another slash
invocation. The peer never supplies executable programs, and handlers never
return validator programs; non-nil next hashes are resolved in the local
registry.

The `game_action_queue` is populated only by local API calls (user/UI actions),
never directly by received peer messages. A valid received batch commits its
peer-authored state first. Rust then reconciles queued local intents against
that committed state; stale intents produce `ActionFailed` without rejecting or
rolling back the valid peer batch. Separately, `drain_queue_into_batch`
processes the local queue when we hold the potato; errors during local draining
reflect bugs or stale local intents, not a peer-data recovery path.

### Non-Potato Messages

`PeerMessage::Message` (for advisory game messages) remains a separate type
that does not carry the potato and can be sent at any time.

**Key code:** `src/session_phases/mod.rs` (`OffChainPhase`, `PotatoState`)

### Handshake (4-Message Protocol)

Before play begins, the two players execute a multi-step handshake
(steps A through D) to exchange public keys, agree on channel parameters,
co-sign the initial channel coin, and transition to `OffChainPhase`.

The receiver obtains its funding offer first. Its OFFER_MOD settlement output
creates a one-time standard-puzzle pre-launcher, which creates and concurrently
spends a zero-value singleton launcher. This fixes the channel ancestry before
either party signs an unroll state without requiring the host to select or
name a wallet coin.

Each side runs its own handler: `HandshakeInitiatorPhase` (the player who
starts the channel) and `HandshakeReceiverPhase`. The A-D labels are the
wire/message protocol labels. A and B include a text-to-`u32` capabilities map;
`peer_protocol = 4` is required and unknown capability keys are ignored.
Handshake messages are not sent via `Batch`:

| Step | Sender    | Message      | Payload type                                               |
| ---- | --------- | ------------ | ---------------------------------------------------------- |
| A    | Initiator | `HandshakeA` | keys, reward ph, PoPs, and contributions                   |
| B    | Receiver  | `HandshakeB` | receiver identity, pre-launcher ID, and state-0 signatures |
| C    | Initiator | `HandshakeC` | initiator funding bundle and state-1 signatures            |
| D    | Receiver  | `HandshakeD` | receiver funding/acceptance bundle                         |

#### Between-message wallet interactions

After A, the receiver requests a persisted funding offer for
`contribution + opening_fee`. The wallet spend carries a mode-16
`RECEIVE_MESSAGE` from the pre-launcher's puzzle hash. The library completes
the settlement output into that pre-launcher, signs it with a dedicated
one-time private key persisted in the handshake state, and sends B only after
the ancestry and state-0 signatures are known.

After B, the initiator requests its own persisted funding offer for
`contribution + opening_fee`. Its wallet spend receives a mode-24 nil message
from a quoted contribution coin identified by puzzle hash and amount. That
coin reserves the opening fee and asserts the singleton launcher's
announcement. The initiator sends the completed half and state-1 signatures
in C.

In both roles Rust emits the canonical funding request, the external wallet
constructs an offer from that request, and Rust validates the returned offer
before the handshake can advance. Rejection ends that handshake attempt; it
does not cause the controller to invent successor or predecessor requests.

Once each role knows the predicted channel coin, Rust registers it directly.
The channel coin's later creation completes activation; the local wallet
funding input is validated as part of the assembled transaction but is not an
intermediate protocol watch.

On C, the receiver first validates the complete assembled funding transaction
and verifies state 1 against a staged channel-state clone. Only after every
check succeeds does it commit genesis state, send its acceptance half in D, and
submit the locally assembled transaction. A rejected C leaves the receiver
byte-for-byte unchanged and may be followed by a valid retry. The initiator
independently combines and validates C and D before submission. Neither endpoint
accepts an untrusted aggregate bundle supplied by its peer.

#### State machine

Initiator (`have_potato = false` after C):

```
WaitingForStart → SentA → WaitingForOffer → Finished
   (send A)       (recv B, initialize state 1, request wallet offer, send C)
```

Receiver (`have_potato = true` after receiving state 1 in C):

```
WaitingForA → WaitingForOffer → SentB → Finished
 (recv A, request wallet offer, derive ancestry/send B, recv C/send D)
```

Handshake-specific wallet callback plumbing now lives in the split handshake
handlers, not in `OffChainPhase` monolithic handshake state.

The transition to `OffChainPhase` requires completed role-specific handshake
work and `coin_created` — the channel coin appearing on-chain. D and the local
coin observation may arrive in either order. Once a side has finished its
role-specific handshake work, non-handshake activation-lag messages are
retained and transferred FIFO into the off-chain phase. A late D is ignored
after the initiator has already transitioned. Internally, the
split handshake handlers move from `Finished` to `Done` during this handoff:
`Finished` means the handshake's own protocol work is complete, while `Done`
means the replacement `OffChainPhase` has been created and the old handshake
handler no longer reports channel status.

#### Security properties

1. **No unroll signatures before coin ID is known:** B commits the pre-launcher
   ID and therefore the zero-value singleton launcher and channel coin before
   the initiator accepts state 0 or signs state 1.
2. **One-time ancestry key:** The receiver's pre-launcher uses a separately
   generated private key, persisted only as handshake/session key material and
   never reused as a channel, unroll, or referee key.
3. **Signature ordering:** B carries state-0 signatures; C verifies them,
   advances the initiator to state 1, and returns state-1 signatures. The
   receiver verifies those signatures before D and starts off-chain as the
   initial potato holder, ready to send state 2.
4. **Proof-of-possession (PoP) for aggregate keys:** The channel and unroll
   coins use simple BLS key aggregation (pk_a + pk_b). Without proof that
   each party controls the private key behind their public key, a rogue key
   attack is possible: the responder (who sees the initiator's key first)
   could craft pk_rogue = G\*sk_attacker − pk_honest, making the aggregate
   entirely controlled by the attacker. To prevent this, each `HandshakeA`/`B`
   message includes a PoP for both the channel key and the unroll key:
   `Sign(sk, pk.bytes())`. The receiver verifies these before proceeding.
   (The referee key already has an implicit PoP via `reward_payout_signature`.)
   When an aggregate key controls a Chia standard puzzle, derive the synthetic
   key from the completed aggregate, not from either share. The channel uses
   Chia's default hidden puzzle hash for this step. Its hidden puzzle `(=)`
   always fails, while hashing the completed aggregate prevents a peer who
   chooses its share second from making the raw sum a spendable hidden opening.
5. **Locally assembled funding transaction:** Handshake D is the receiver's
   acceptance only. Both endpoints combine their exact C and D halves and run
   Chia consensus validation over the result. Duplicate spends, signatures,
   messages, and launcher-announcement dependencies are checked as one
   transaction.
   Neither endpoint submits an untrusted combined bundle from the peer.

#### Wallet API interaction

The handshake requires one offer from each wallet:

| Call                                          | When                | Purpose                                                 |
| --------------------------------------------- | ------------------- | ------------------------------------------------------- |
| `createOfferForIds(amount + fee, conditions)` | After A (receiver)  | Fix the pre-launcher ancestry and receiver funding half |
| `createOfferForIds(amount + fee, conditions)` | After B (initiator) | Build the quoted contribution funding half              |

Both calls let the wallet select and reserve their inputs. Persisting the
offers prevents two concurrent sessions—or both peers using the same
wallet—from selecting the same unspent coin. The extra conditions bind those
inputs to protocol-owned children using CHIP-25 messages; no host coin-ID
selection callback is required.

In the **simulator** these are implemented by `Simulator::select_coins` and
the `create_offer_for_ids` HTTP endpoint (which calls
`standard_solution_partial` to produce a signed spend). In the **real wallet**
they map to WalletConnect RPCs:

- `chia_createOfferForIds` — create a signed `SpendBundle` with the specified
  conditions and amount. The `extraConditions` parameter carries the
  channel-specific message receive and height conditions.
- `chia_pushTransactions` — broadcast the assembled funding `SpendBundle` to the
  network, wrapped in a `TransactionRecord` (both players submit the transaction
  they assembled locally).

#### Channel coin funding

The channel coin is created via a **standard singleton launcher**. For
offer-based wallets, the funding transaction contains seven logical spends:

1. **Receiver wallet coin** — creates an OFFER_MOD settlement output and
   receives the pre-launcher's mode-16 message.
2. **Receiver settlement coin** — creates a `contribution + fee` pre-launcher.
3. **Pre-launcher** — a one-time standard puzzle that sends the wallet message,
   reserves the fee, creates the zero-value launcher, and requires it be spent.
4. **Initiator wallet coin** — creates its OFFER_MOD settlement output and
   receives a mode-24 message from the contribution coin's puzzle hash and amount.
5. **Initiator settlement coin** — creates the quoted contribution coin.
6. **Contribution coin** — sends the wallet message, reserves the fee, and
   asserts the launcher announcement.
7. **Launcher coin** — the standard zero-value launcher puzzle, whose solution is
   `(channel_puzzle_hash, total_amount, ())`.

The two wallet inputs provide both contributions plus both opening fees; the
launcher creates a channel worth the contributions, leaving exactly the two
declared fees. Opening bundles are marked so submission does not attach a
second fee. Cloud Wallet uses the same persisted-offer settlement shape as
WalletConnect, including the protocol-provided CLVM conditions. Its wallet and
offer operations use the Cloud Wallet GraphQL API, while peak, coin, puzzle,
and transaction-submission traffic is relayed unchanged through that API's
Coinset proxy. Sage cannot attach protocol conditions to offers, so Rust
builds the same funding shape as standard-puzzle spends of Sage's coins, Sage
signs and broadcasts them over WalletConnect CHIP-0002, and chain reads go
directly to coinset.org.

**Key code:** `src/session_phases/handshake_initiator.rs`,
`src/session_phases/handshake_receiver.rs`,
`src/session_phases/handshake.rs` (shared types),
`src/channel_state/mod.rs` (`get_initial_signatures`,
`verify_and_store_initial_peer_signatures`)

---

## Reference Games

The repository includes three production reference games:

- **Calpoker** — simplest: a commit-reveal poker variant.
- **Space Poker** — Texas Hold'em-style with messages and a terminal.
- **Krunk** — Wordle-style atomic pair; illegal input surfaces as `MoveRejected`.

Reference games share protocol/package contracts and the `chia-gaming-ui`
component package (shadcn/ui plus shared blocks such as `AmountInput`), not
player-app code. Each owns its mojo formatting, settlement copy, and keyboard
behavior. Space Poker is the only reference game that currently
exposes the diagnostic cheat action.

Each game lives in one top-level package under `games/<key>/`, registered only
in [`games/registry.json`](games/registry.json) (`production` vs `test`). Package
keys are build/bootstrap identifiers. The protocol identity is the first
generated member's first validation-program hash
(`initial_validation_program_hash`) — never the factory's hash or the
human-readable key. Registration discovers it by running the factory with
representative valid parameters. Adding a game means creating that conventional
package and appending the key to the registry; puzzle compile, Rust/WASM
registration, frontend imports, and factory presets are generated from that
file. Rust package modules and full-suite test aggregation are generated only
when their optional Rust source files exist. See
[`GAME_WRITING_GUIDE.md`](GAME_WRITING_GUIDE.md). Handler and validator
walkthroughs for the reference games are in
[`HANDLER_GUIDE.md`](HANDLER_GUIDE.md#worked-examples-reference-games).

The Rust game collection also registers `debug` (test list) for simulator tests
only. It is not a user-facing reference game.

---

## Handler Architecture

The system uses a **lifecycle phase** pattern to manage the channel session.
All phases implement the `PeerLifecyclePhase` trait (defined in `src/game_session.rs`),
which provides a uniform interface for receiving messages, responding to
coin-watching events, and performing game actions. The `GameSession`
holds a single `Box<dyn PeerLifecyclePhase>` and routes all events through it.
The trait has no behavioral defaults: every concrete phase explicitly defines
every operation as valid behavior, an intentional no-op, or a phase-specific
error. This keeps `GameSession` phase-agnostic and makes additions to the
operation surface a compile-time checklist for every phase. Phase-specific
operations such as handshake start and timeout status updates also use this
interface rather than runtime type downcasts.

When a phase is complete, it produces the next phase via
`take_next_phase()`. The session detects this in `detect_phase_transition`
and swaps in the new phase. Each concrete phase constructs its own successor
because it owns the state-transfer knowledge; the successors deliberately have
different constructor shapes. This creates a linear progression through the
channel lifecycle:

```
HandshakeInitiator ─┐
                     ├─→ OffChainPhase ─→ SpendChannelCoinPhase ─→ OnChainPhase
HandshakeReceiver  ─┘
```

### Peer Handlers vs States

Two related but distinct concepts appear throughout the docs:

- **Peer handlers** are concrete Rust types implementing `PeerLifecyclePhase` (for
  example `OffChainPhase`, `SpendChannelCoinPhase`). They model
  which component currently owns protocol logic.
- **States** are notification-level enums exposed to the UI and tests:
  `ChannelStatus` and `GameStatusKind` (inside `GameNotification::GameStatus`).
  They model what phase/outcome the user should see.
- **On-chain lifecycle states** are a protocol lens over coin progression.
  For channels, this is commonly reasoned about as
  `channel coin created -> unrolling -> unrolled/resolved`.
  For individual games, this is commonly reasoned about as
  `off-chain live game -> on-chain my/their move loop -> terminal resolution`
  (most commonly timeout, but slash/error terminals also exist).

These are not the same thing. A handler transition often emits a state change,
but there is no one-to-one mapping between handler types and state values.
All three lenses are monotonic in lifecycle direction (forward progression,
with same-level repeats for updates), even though they use different names.

### Runtime Ownership: Rust Engine vs JavaScript Host

Rust is the sole authority for protocol facts and business lifecycle: channel
and game validation, potato ownership, proposal legality, settlement, on-chain
transitions, watch registration and ordering, and spend intent. `GameSession`
and its phases emit protocol intents and interpret ordered observations;
`TransactionManager` durably owns watch lifecycle and raw-chain reconciliation.
Neither the browser nor a wallet adapter may infer or override a protocol
outcome.

This is a security-sensitive application that constructs transactions
controlling real value. Rust is therefore also the mandatory home for logic
equivalent to backend business logic: authorization, transaction construction
and validation, fee policy and attachment, and durable submission/retry state.
JavaScript's dynamic browser and provider surface is useful for integration but
is not a suitable source of truth for those rules. Moving such logic into the
host requires an explicit architectural justification, not mere implementation
convenience.

JavaScript is the browser host. It transports opaque peer bytes, persists and
replays transport state, adapts wallet and chain APIs, forwards raw chain
observations, and projects Rust facts into UI. It enforces an intentional
one-uncancelled-proposal admission policy across local and peer proposals.
Rust's protocol model still supports multiple pending proposals, and a
successful acceptance may create multiple games: Krunk's paired games still
progress and settle independently.
It does not maintain a game-move replay journal. Post-unroll redo is
reconstructed from Rust-owned channel and on-chain state; after browser restore,
a game's normal state-driven effect may resubmit an automatic action only when
the restored canonical state still precedes that action.

Outbound transactions carry a Rust-owned stable identifier, expiry, and
captured fee intent. Exact canonical content is used only for idempotent
deduplication: different transactions that spend the same inputs receive
different IDs, and rejection retires only the named intent. Wallet delivery
acknowledgement and chain finality are separate. Ordinary reconnect replay is
limited to unacknowledged submissions. A lower tip replays still-active
retained submissions once for that rollback epoch. A known-spent input keeps
its submission stopped until coin records show all external inputs live again,
regardless of whether the peak height increased or decreased. For a submission
already observed landed, a watched output must also be explicitly absent.
Coins created and consumed inside the bundle are recreated by replay and need
not already exist in the replacement chain.
All replay paths reuse the current exact Rust-owned broadcast variant.
This is **transaction rebroadcast**: resubmission of exact chain bytes.
WalletConnect `pushTransactions` is intrinsically idempotent for those exact
bytes and never creates orphan-risk reservation state.
**Reliable peer-frame replay** is separate transport behavior that resends
unacknowledged numbered peer frames after reconnect or peer availability.

`TransactionManager` is the durable retained owner of transaction submission
intent. `SubmissionPump` owns one browser map and one ordered promise tail for
persistence-gated launch, one-shot wallet delivery, and
relinquishment. It is not a second durable retry journal.

Rust captures the configured fee amount, target, and explicit
`SubmitWithoutFee` attachment-failure policy when an intent is emitted.
Wallet adapters perform one attempt and return only a typed
acknowledged/unavailable/rejected outcome. Structured success or a response
identifying the exact same transaction as already included is idempotent
success. Failure to complete communication with the wallet is unavailable; an
error returned by the wallet is rejected. Adapters preserve that provenance
instead of deriving retry policy from consensus, mempool, or coin-status text.
Sage is the one adapter that sends exact bytes twice, and only when its own
answer is not provenance: Sage records a transaction after its peers accept it,
so a thrown error can follow a successful broadcast, and a failure without an
error means no peer answered. Only then does the adapter resubmit the identical
bundle through Coinset `push_tx`, whose answer (including "already included")
is the outcome. A mempool status Sage's peers reported is final.
Fee-bearing wallet outputs from either WalletConnect or Cloud Wallet are
validated and aggregated by one Rust boundary, including complete aggregate
signature verification for `AGG_SIG_UNSAFE`. JavaScript does not inspect
protocol bundle names, puzzles, inputs, or ordering, choose fee fallback, or
own durable retry state.

Blockchain observations have an explicit transaction boundary inside
`TransactionManager`. Each observation pays an intentional Bencodex
serialize/deserialize cost to create a deep working copy of the full durable
manager and nested `GameSession`; effects-only rollback cannot cover the
protocol mutations made by callbacks. Pending events, watch/unwatch deltas,
cradle output, and other skipped observation bookkeeping live in a separate
transient journal that is restored unchanged on failure or prepended to new
output on commit. Test-only stale-unroll snapshots instead belong to the
simulator harness and are passed explicitly; they are not journaled production
session state. Observation callbacks use a fresh scratch allocator, and all
surviving CLVM values own serialized `Program` bytes rather than allocator-local
`NodePtr`s.

Shared frontend state owns only lifecycle facts: membership and protocol IDs,
origins, keyed presentation, active-game type, and terminal facts. Each game
package alone owns its concrete mutable hand and opaque saved state. Fresh hands
come from accepted initialization terms; restored hands come directly from that
package's current saved state. `SessionController.activeHand` is only a
cache rebuilt from and snapshotted back into canonical `handState`, never a
second authority. For a protocol action the package calls Rust first. Rejection
returns to the calling game UI for feedback and local draft cleanup; acceptance lets the
package apply its local update and report `state-changed` in the same synchronous
turn. The browser batches the hand and Rust's prepared-action queue into one
checkpoint and UI publication. Rust's `LocalActionApplied` event independently
advances the general turn/banner state. There is no optimistic hand rollback,
durable candidate layer, or shared inspection of package fields.

Proposal persistence stores the exact opaque Bencodex parameter value together
with the generic player-A/player-B terms and sender orientation. Each package
decodes that value only for its own form, display, and hand initialization;
there are no game-specific proposal save keys. The host tracks each pending
proposal as one scalar endpoint-local record. Rust runs the factory at
acceptance and reports the complete ordered generated-game list; each package
asserts that accepted topology when creating a fresh hand.

The current browser admits exactly one uncancelled proposal across both origins.
A second incoming proposal is definitively cancelled without being admitted to
the frontend model; a cancellation-queued proposal no longer occupies the
slot. This is a temporary UI capability while the product presents one hand at
a time, not a protocol restriction. Rust deliberately retains multi-proposal
support so future multi-hand UX can lift the admission policy without changing
the wire or core ledger.

| Concern                                                                                                                           | Owner           |
| --------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| Protocol phases, game/channel facts, validation, lifecycle, spends; fee and submission intent; watch/retry lifecycle and ordering | Rust            |
| Raw peer bytes, peer ACK durability, one-shot wallet RPC, chain polling                                                           | JavaScript host |
| UI projection, notification presentation, client capability constraints                                                           | JavaScript UI   |

`StorageRepository` atomically claims authority and reads one strict
`DurableApplicationState` v5, then owns the in-memory root, mutation ordering,
reset epochs, and serialized exact writes. It has no persistence scheduler.
IndexedDB v5 has exactly two stores:
coordination metadata and `application-state/current`. Coordination is separate
because it fences writes; it is not application state. Any incompatible or
malformed aggregate field rejects the whole root and shows the hard-reset
recovery path. There is no partial session, wallet, or rejection salvage.
`ChannelFundingRuntime` transiently orchestrates only channel-funding
operations; it has no independent record, codec version, hydration gate, dirty
flag, revision, or writer. `SubmissionPump` owns persistence-gated launch,
one-shot execution of Rust-issued opaque attempts, and its fee-specific
`FeeAttachmentRuntime` and reducer. These are the two explicit reservation
owners. They share provider adapters and readiness epochs, but there is no
generic wallet-operation, settlement, or session cancellation owner.

The TypeScript backend lives in `lib/application`, `lib/wallet`, and
`lib/session`; React presentation lives in components and hooks. Application
composes wallet, hub, recovery and Rust session execution and publishes ordered
view batches. Its GUI surface is snapshot/subscription/typed intent dispatch;
views receive no provider, controller, transport or persistence bootstrap.
`HubConnection` emits tagged events; peer reliability receives only the carrier's
send capability. WalletConnect normalization remains in the wallet adapter.
Application selects the wallet through `SessionController.setWallet`; the session
owns the binding and readiness subscription across transient reconnects.

`SessionController` owns both session execution and checkpoint ordering. Backend
session setup activates this single owner; it does not install a second runtime
or command interpreter. Persistence and reliable-commit ownership attach when
serializable WASM fields exist. View unsubscribe/remount only changes presentation
subscriptions. Checkpoint assembly is pure, while session and terminal completion
install the captured root before writing, retaining existing notification and
failure ordering.

Once activated, `SessionController` is the sole active browser commit
coordinator. It drains every consequence of a stimulus to a fixed point:
reducer work, commands, controller/WASM results, generated events, UX-model
updates, and reliable transport changes. It then synchronously captures one
complete aggregate boundary and attempts one atomic write before
projecting React state and releasing sends/ACKs. This same rule applies while
completing work after rehydration. React projection is not part of the drain;
holding it until the persistence attempt finishes prevents transient UX states
and flicker. The runtime directly provides the peer
`ReliableCommitCoordinator` facet and its authoritative model snapshot.
`enqueueResult<T>` places result-bearing controller work on this same
serialized boundary and returns a typed promise that resolves or rejects when
that work executes, including work queued behind an in-progress commit.

The session owns its execution authority for its entire lifetime. Takeover,
reload, terminal sealing, and cleanup retire that authority; there is no
replaceable runtime slot. Retirement discards queued work and rejects pending
promises and not-yet-launched effects, so an obsolete owner cannot publish,
persist, release, or transfer work into a later authority generation. A known reservation returned late may be cancelled
best-effort through its original provider, but the new owner resumes only
obligations present in its claimed durable snapshot.

Restore separates local presentation from external recovery. One strict decode
rehydrates the aggregate into presentation, split owner-specific reservation slices, rejection
descriptors, and session bootstrap data. Once the aggregate and opaque WASM
cradle have hydrated, the saved shell, game, and dashboard are visible even
when the hub, wallet, or blockchain is still unavailable. Actions requiring
those services remain gated until their independent reconciliation succeeds.

Hub connectivity is completely independent of wallet connectivity. Wallet
connect, disconnect, switch, and failure events must leave the hub connection
and reconnect lifecycle intact; hub changes must likewise leave the wallet
connection intact. The app can use the hub lobby and relay without a wallet.
Wallet readiness gates wallet-dependent actions and matchmaking availability,
while hub connectivity remains unchanged.

Session lifetime is independent of wallet connectivity. Disconnecting a wallet
pauses wallet-dependent work without abandoning the handshake or live session.
Attaching a wallet on the same blockchain resumes monitoring of the session's
coins and pending chain work; new wallet operations use that provider, while
existing reservations retain their original wallet ownership. Changing networks
cannot preserve the channel and is locked during an unfinished session. See
[Session lifetime and wallet connectivity](FRONTEND_ARCHITECTURE.md#session-lifetime-and-wallet-connectivity).

Funding requests use one explicit canonical model: `amount`, `fee`, and
optional `max_height` are canonical decimal `u64` strings; condition opcodes are
bounded `bigint` `u32` values; absent `coin_id` and `max_height` options are
omitted rather than stored as null. The aggregate stores one canonical
wallet-provider scope for the current session with strict, purpose-specific
`channelFundingOperations` and `feeAttachments` slices. Unresolved operations
retain their original owner scopes across wallet changes, including within an
ongoing session.
`ChannelFundingRuntime` attaches one stable funding inbox to that session while
Rust and the aggregate own durable protocol and recovery state.
After restore, the same operation cannot launch another wallet offer until its
orphaned reservation has settled; there is no successor/predecessor funding
protocol. Rust owns transaction submission intent and the frontend submission
queue owns only ordered one-shot wallet delivery.

The browser aggregate is strict `DurableApplicationState` v5, its opaque
Rust/WASM cradle is schema 24, and the app IndexedDB is schema 5. Under the
[unreleased-format policy](#unreleased-app-owned-formats), any incompatible or
malformed field rejects the whole root. The unchanged evidence remains
available for diagnosis until explicit hard reset.
Rust snapshots convert checked `usize` state numbers to `u64`; the WASM
boundary exposes every present channel state-number field as JavaScript
`bigint`. Internal host and persisted forms stay `bigint`, with `number`
conversion allowed only at external APIs that explicitly require it.

Persisted funding offers enter `channelFundingOperations` and are orchestrated
by `ChannelFundingRuntime`; fee reservations enter the fee-specific
`feeAttachments` ledger owned by `SubmissionPump` and `FeeAttachmentRuntime`.
Each reserved trade carries its mandatory internal `providerReservationId`, exact owner
(`installationPlayerId`, peer session, and strict provider/account scope),
stable purpose/operation identity, stage, and bounded reason. A `creating`
entry embeds the canonical create request and exact recovery ID; a
`cancelling` entry records the exact trade and cancellation recovery ID.
The wallet provider owns external offer lifecycle; the controller and Rust own
protocol intent. Multiple trades for one operation remain distinct. The
aggregate is installed before wallet mutation can begin. Whole-root
malformation is shown at Resume / Start Over, and a connected wallet with a
different scope exposes a visible mismatch. Funding unavailability remains
pending rather than becoming a rejection. Controller retirement promotes only
`reserved` entries to
cancellation; `retained-for-replay` remains owned by Rust replay.
Channel funding survives material delivery in `awaiting-channel` until typed
Rust `ChannelCoinConfirmed` forgets it or `ChannelCreationTimedOut` requests
cancellation of that exact `providerReservationId`. An attached fee offer
survives wallet acknowledgement for exact transaction replay until Rust
submission retirement requests cancellation of that exact
`providerReservationId`. Cloud's off-chain cancel returns
`signatureRequest: null` on success with no signature request: the wallet
releases the reservation at once and broadcasts nothing, so a holder of the
offer string can still take it. A signature request the wallet does return stays
tracked to a terminal state. A taken, expired, untracked, or unknown offer is
already terminal. Only a malformed success response or a definitively failed
signature request deletes the entry as `rejected`; every other failure keeps it
for a later retry, and only a wallet refusal raises a dismissible Cloud notice
with the wallet's reason. Once a fee offer is identified and its consumer is
dead, its durable entry becomes `cancel-required`, and only a completed
cancellation removes it. Cloud is recoverable after begin: before a begin response
supplies a `signatureRequest` ID, response loss is persisted uncertainty; once
the ID is known, `creating`/`cancelling` persist it for exact paired
reconciliation. The aggregate carries the typed provenance
`orphanRisk: 'pre-id-response-lost'` from that uncertain pre-ID attempt through
a later identified recovery or created trade, so successful replacement does
not erase the external-orphan warning. Popup source/origin/request correlation
and cleanup remain adapter responsibilities. Deployed WalletConnect lacks
end-to-end idempotency and response-loss reconciliation, so it is best-effort
throughout and uses the same provenance when its response is lost. Persisted
pre-ID Cloud or WalletConnect uncertainty launches exactly one automatic new
attempt on each later provider-readiness epoch, including after reload, with no
timer or immediate loop.

`Recovery` (`lib/application/Recovery.ts`) owns pending wipe, read-only preclaim inspection,
atomic claim-and-read, one strict rehydrate, takeover, reset retry, and
authority loss. Takeover is the old owner's death, not a handoff. The winning
claim returns the exact durable aggregate read in the claim transaction; only
that snapshot is rehydrated, with no in-flight callback or transient obligation
imported from the previous owner. Pending pre-claim identity, history, and
preference edits are then folded into that root. Every session, terminal,
clear, rejection, and wallet mutation requires claimed authority and writes one
whole aggregate through the active runtime or an immediate pre-runtime boundary.
Strict validation rejects unknown or missing fields, duplicate obligations,
invalid discriminants, and non-current versions. IndexedDB v5 coordination
stores durable owner, write, and reset epochs; each aggregate mutation checks
that authority atomically with its write. `localStorage` ownership and resume
markers are UX hints only. Hard reset advances the durable reset epoch before
deletion when authority has already been claimed; the pre-claim boot dialog
skips that unnecessary coordination. Both paths clear all `localStorage`, all
`sessionStorage`, and every IndexedDB database visible to the origin, intentionally
erasing every obligation and any unknown stale local state. Blocked or failed
deletion remains on recovery UI with Retry.

Ordinary IndexedDB I/O failure never gates use, transaction release, or
cancellation; the in-memory aggregate remains pending for a later checkpoint.
`StorageAuthorityLostError` and `StorageAuthorityRequiredError` instead mean
the old owner is dead: Application destroys its controller and suppresses its pending
writes/effects. A new claimant independently rehydrates the latest flushed
durable whole root; no controller snapshot or transient work crosses the
authority generation. Failed cancellation may leave an optional retry hint while the session remains
active. Matching restore or wallet reconnect/readiness can retry it, without a
timer, a reconnect requirement, or a persistent recovery banner; a Cloud refusal
shows only a dismissible notice. Cleanup is
nonblocking and cancellation success is never required to switch wallets. Terminal finalization is blocked
while reservation creation or identification is unresolved, or while funding
material is still owed to Rust. Terminal completion and explicit abandonment discard session-owned reservation
residue. Original-provider cancellation is best effort and never gates that
retirement; cold terminal or empty-session restore also forgets leftover cleanup.
Going offline detaches the provider RPC without
discarding cleanup; retirement records the required transitions, and matching
restore/reconnect attachment drains them.

Diagnostic history is bounded by 256 KiB of total UTF-8 text, retaining the
newest complete entries and dropping an individually oversized entry; the
2,000-entry limit remains a secondary defense. Existing per-field Rust and
JavaScript incident bounds still apply.

Persistence is checkpointing, not permission to continue a game for money. If
the browser write fails, the runtime reports one transient, dismissible
durability warning for that degradation episode but still projects and releases
that captured boundary exactly once, including
wallet cleanup, transaction submission, and peer frame/ACK work. The in-memory
state remains dirty and a later activity retries a full checkpoint containing
all still-unresolved durable intent without resending already released effects;
success clears any still-visible warning and re-arms reporting for a later
episode. The warning is projection-only and is never serialized. There is no immediate retry spin or
durability-required effect gate. This deliberately accepts a degraded crash
window: if the page dies before a later write succeeds, the peer or chain may
have advanced beyond the last local checkpoint.

A released effect is deduplicated by key only while pending. Duplicate callers
receive the same promise, which settles with the launched external work. The
persistence attempt gates launching that work but does not await its completion;
the key is removed before launch so reentrant work may schedule the same key for
a later boundary.

Rust emits an immediate no-fee base variant when fee acquisition is unavailable
or rejected, while retaining the stable ID and fee intent until chain
terminality. Wallet readiness or an explicit fresh-chain rebroadcast epoch may
later upgrade that ID to a fee-bearing variant; base acknowledgement does not
end fee seeking. Each retained intent owns one active attempt and Rust validates
its intent and variant fingerprints internally.
The host reports coherent chain readiness only through `chain_snapshot_ready`.
An unavailable exact-variant successor waits for that snapshot; a genuinely
newer fee-bearing successor may launch immediately, and unrelated IDs remain
independent. Each drained attempt carries its immutable Rust-issued predecessor
token and typed relationship; JavaScript returns only opaque attempt tokens and
does not infer lineage from echoed goals or fingerprints.

Rust submission draining uses a serialized transactional working copy through
JavaScript conversion, committing only after conversion succeeds, plus an
isolated working copy per candidate. For an
`A/B/C` queue with an invalid `B`, `A` and `C` commit, `B` is consumed and
reported once, and later drains do not rediscover it. Abandonment emits the
retained submission's retirement ID before removing it so provider reservation
cleanup cannot be lost. A failure is availability-preserving only when that
per-item boundary proves the remaining manager/session state intact: the host
persists one bounded incident containing JavaScript stack and Rust context,
shows one dismissible nonfatal modal, and keeps the game/dashboard active
without also emitting an ordinary or global error. Unknown global integrity
remains fatal. This uses the same failed-checkpoint policy as other live work:
attempt persistence, then release the isolated safe boundary once and keep the
latest in-memory state dirty.

Puzzle/solution data from a successful trusted-wallet RPC is still protocol
evidence, not trusted structure. Malformed puzzle or solution bytes make the
Rust callback fail transactionally and remain a fatal/terminal request outcome;
ordinary readiness or height changes must not retry that deterministic failure.

No active-session adapter, reducer effect, or protocol callback may establish a
competing save, render, or send boundary. New event sources must enter the same
fixed-point drain.

Reliable transport persists unacknowledged frames and the cooperative terminal
handoff's exact command, frame bytes, message number, sent state, and ACK state.
Restore either reuses that exact frame or completes the still-pending Rust
handoff after an already-durable ACK; it never allocates a replacement frame.
The receive reorder buffer remains transient: a restored sender retransmits its
durable unacknowledged frames to reconstruct any gap without replaying an
authoritative move twice. Likewise, Rust persists outstanding coin
puzzle/solution requests and reissues them once after restore; chain
observations themselves are rebuilt from a fresh coherent poll.

The browser also separates three lifetimes that end at different moments.
Protocol lifetime ends after queued terminal reductions and terminal aggregate
capture. An ordinary terminal-record write failure reports the existing
one-per-episode durability warning but does not block the frozen presentation
or protocol teardown; the in-memory terminal root remains dirty for a later
aggregate checkpoint. Storage authority loss still fences the obsolete owner,
and unresolved protocol or wallet obligations still block terminal capture.
Visual lifetime can continue after finalization: the same React hand component
and `handKey` remain mounted, but receive the finalized model through the
`frozen: true` branch of the same mount contract, which structurally has no
intent port. The retained hand is restored from that finalized terminal model;
`frozen` means terminal, read-only, and no port, not stale pre-finalization game
state. Cold restoration
is separate again: `FinishedSessionGameView` always attempts a package's frozen
mount from valid persisted hand state when no live tree survived (for example,
after reload).

Submission promises cover persistence-gated launch, wallet delivery, and Rust
acknowledgement or rejection. Rust retirement separately moves the exact
provider reservation ID into durable best-effort fee cancellation; that cleanup
may outlive terminal capture. Terminal finalization repeatedly drains controller
events, persistence, submission promises, and reliable transport to quiescence
before atomically taking the terminal snapshot from the post-quiescence
authoritative runtime model and retiring protocol ownership in the same
synchronous controller continuation. Once sealed, the controller rejects and
retires every incoming runtime until cleanup, so a renderer remount cannot
resurrect protocol ownership during the terminal write. An authority error
publishes no terminal result, marker, or teardown; the old owner dies and a new
claimant restores the latest flushed durable live root before independently
finalizing.

These ownership and persistence boundaries change no peer wire schema.

### Handlers

| Handler                   | File                                         | Role                                                                                                                                                                                            |
| ------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HandshakeInitiatorPhase` | `session_phases/handshake_initiator.rs`      | Initiator side of the handshake (sends A and C). Transitions after local channel observation.                                                                                                   |
| `HandshakeReceiverPhase`  | `session_phases/handshake_receiver.rs`       | Receiver side (sends B and D and starts with the potato). Same local observation gate.                                                                                                          |
| `OffChainPhase`           | `session_phases/mod.rs`                      | Off-chain game play: batching actions, exchanging the potato, proposing/accepting/playing games.                                                                                                |
| `SpendChannelCoinPhase`   | `session_phases/spend_channel_coin_phase.rs` | Watches the channel coin spend and handles both clean shutdown (change coin observation) and unroll paths. Handles preemption, forward-aligns game state, always transitions to `OnChainPhase`. |
| `OnChainPhase`            | `session_phases/on_chain.rs`                 | On-chain dispute resolution: submits moves, claims timeouts, detects slashes. Driven entirely by coin-watching events, not peer messages.                                                       |

Shared utilities used by multiple handlers (e.g. `build_channel_to_unroll_bundle`,
`emit_failure_cleanup`) live in `src/session_phases/handler_base.rs`.

**Key code:** `src/game_session.rs` (`PeerLifecyclePhase` trait, `detect_phase_transition`)

---

## Code Organization

### Core layers (bottom to top)

| Layer                        | Directory / File                                                     | Responsibility                                                                            |
| ---------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| **Types & Utilities**        | `src/common/`                                                        | `CoinString`, `PuzzleHash`, `Amount`, `Hash`, `AllocEncoder`, etc.                        |
| **Referee**                  | `src/referee/`                                                       | Per-game state machine: moves, timeouts, slashes                                          |
| **Channel State**            | `src/channel_state/`                                                 | Channel/unroll/game coin management, balance tracking                                     |
| **Handshake Handlers**       | `src/session_phases/handshake_initiator.rs`, `handshake_receiver.rs` | Four-message handshake state machines, one per side                                       |
| **Off-Chain Phase**          | `src/session_phases/mod.rs`                                          | Off-chain game play: batching, potato exchange, proposals, moves                          |
| **Spend Channel Coin Phase** | `src/session_phases/spend_channel_coin_phase.rs`                     | Watches channel coin spend; handles clean shutdown and unroll paths, creates OnChainPhase |
| **On-Chain Phase**           | `src/session_phases/on_chain.rs`                                     | Post-unroll dispute resolution: coin watching, timeouts, slashes (no potato)              |
| **Handler Base**             | `src/session_phases/handler_base.rs`                                 | Shared utilities: `build_channel_to_unroll_bundle`, `emit_failure_cleanup`                |
| **Game Session**             | `src/game_session.rs`                                                | `PeerLifecyclePhase` trait, `GameSession` struct                                          |
| **Simulator**                | `src/simulator/`                                                     | Block-level simulation for integration tests                                              |

### Puzzles

The puzzles are written in Rue. The Rue project is configured by `Rue.toml`,
and its sources are in `puzzles/`. `build.rs` compiles them to the paths under
`clsp/` and `games/<key>/clsp/` that the runtime loads.

| File                                                | Purpose                                                        |
| --------------------------------------------------- | -------------------------------------------------------------- |
| `puzzles/unroll.rue`                                | Unroll coin: timeout vs challenge with sequence numbers        |
| `puzzles/referee/referee.rue`                       | Game coin: move / timeout / slash enforcement                  |
| `puzzles/referee/types.rue`                         | Layouts the referee shares with validators and Rust            |
| `puzzles/games/types.rue`                           | Factory, handler, and validator types shared by the games      |
| `puzzles/games/calpoker/onchain/{a,b,c,d,e}.rue`    | Calpoker validation programs (one per protocol step)           |
| `puzzles/games/calpoker/handlers.rue`               | Off-chain calpoker handlers (Alice & Bob sides)                |
| `puzzles/games/spacepoker/onchain/*.rue`            | Space Poker validation programs                                |
| `puzzles/games/spacepoker/handlers.rue`             | Off-chain Space Poker handlers                                 |
| `puzzles/games/krunk/onchain/*.rue`                 | Krunk validation programs (commit, guess, clue)                |
| `puzzles/games/krunk/handlers.rue`                  | Off-chain Krunk handlers (Alice & Bob sides)                   |
| `puzzles/games/krunk/factory.rue`                   | Krunk factory, which creates the two games of a hand           |
| `games/krunk/clsp/factory_args.clvm.bin`            | Generated factory curry arguments: `(pubkey signed_dict_tree)` |
| `puzzles/games/debug/factory.rue`                   | Debug game: validator, my-turn, their-turn, and factory        |
| `puzzles/games/handler_api.md`                      | Handler calling conventions (see also `HANDLER_GUIDE.md`)      |

### Test infrastructure

| File                                        | Purpose                                                          |
| ------------------------------------------- | ---------------------------------------------------------------- |
| `games/calpoker/rust/tests/sim.rs`          | Calpoker test registration and helpers                           |
| `games/spacepoker/rust/tests/sim.rs`        | Space Poker test registration and helpers                        |
| `games/krunk/rust/tests/sim.rs`             | Krunk test registration and helpers                              |
| `games/debug/rust/mod.rs`                   | Debug game: minimal game with controllable `mover_share`         |
| `src/simulator/tests/session_phases_sim.rs` | Integration tests including notification suite                   |
| `src/test_support/peer/peer_harness.rs`     | Test peer helper                                                 |
| `src/test_support/sim_script.rs`            | `SimScriptAction` enum and simulation loop driver                |
| `ct-automation.sh`                          | Preferred quiet full-suite wrapper for automation and LLM agents |
| `tools/local-wasm-tests.sh`                 | Local JS/WASM integration test runner                            |

---

## Key Types

| Type                                 | Location                                     | Purpose                                                                                                                                                                                                             |
| ------------------------------------ | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CoinString`                         | `common/types/coin_string.rs`                | Serialized coin: `parent_id ‖ puzzle_hash ‖ amount`                                                                                                                                                                 |
| `PuzzleHash`                         | `common/types/puzzle_hash.rs`                | 32-byte hash identifying a puzzle                                                                                                                                                                                   |
| `GameID`                             | `common/types/game_id.rs`                    | A `u64` nonce that identifies a factory-created live game; see [Game IDs and Nonces](ON_CHAIN.md#game-ids-and-nonces)                                                                                               |
| `LocalProposalId` / `WireProposalId` | `common/types/proposal_id.rs`                | Endpoint-local pending handle and origin-assigned parity wire identifier; both retain compact integer encoding                                                                                                      |
| `SpendBundle`                        | (chia types)                                 | Collection of `CoinSpend`s forming an atomic transaction                                                                                                                                                            |
| `RefereePuzzleArgs`                  | `referee/types.rs`                           | All args curried into the referee puzzle                                                                                                                                                                            |
| `Referee`                            | `referee/mod.rs`                             | Enum: `MyTurn` / `TheirTurn`                                                                                                                                                                                        |
| `ChannelState`                       | `channel_state/mod.rs`                       | Manages channel state, unroll, live games                                                                                                                                                                           |
| `OffChainPhase`                      | `session_phases/mod.rs`                      | Turn-taking protocol over the wire                                                                                                                                                                                  |
| `OnChainPhase`                       | `session_phases/on_chain.rs`                 | Drives on-chain dispute flow                                                                                                                                                                                        |
| `LiveGame`                           | `channel_state/types/live_game.rs`           | Wraps referee for a single active game                                                                                                                                                                              |
| `ProposedGame`                       | `channel_state/types/proposed_game.rs`       | Lightweight pending terms plus local-handle/origin-wire-ID mapping; members are created at acceptance                                                                                                               |
| `UnrollCoin`                         | `channel_state/types/unroll_coin.rs`         | Unroll coin state and puzzle construction                                                                                                                                                                           |
| `GameSession`                        | `game_session.rs`                            | Production session host: owns current phase, queues, emits `GameSessionEvent`s                                                                                                                                      |
| `ValidationInfo`                     | `channel_state/types/validation_info.rs`     | Game validation program + state                                                                                                                                                                                     |
| `CachedRedoActions`                  | `channel_state/types/potato.rs`              | Internal protocol replay entries: `CachedSendMove`, `CachedAcceptSettlement`, and per-ID `ProposalAccepted` (not the UI `ProposalAcceptedGroup`)                                                                    |
| `BatchAction`                        | `session_phases/types.rs`                    | Peer-level actions: proposal `Propose`, `AcceptProposal`, `CancelProposal`, plus per-game `Move` and `AcceptSettlement`                                                                                             |
| `GameAction`                         | `session_phases/types.rs`                    | Local actions: game moves/settlements, scalar queued proposal intents, clean shutdown, and test-only cheat support                                                                                                  |
| `GameSessionState`                   | `game_session.rs`                            | Per-session mutable state: queues, flags, `peer_disconnected`                                                                                                                                                       |
| `OnChainGameState`                   | `channel_state/types/on_chain_game_state.rs` | Per-game-coin tracking: `our_turn`, `puzzle_hash`, `timeout_claim_armed`, `timeout_claim`, `pending_slash_amount`, `game_timeout`                                                                                   |
| `SettlementOutcome`                  | `session_phases/effects.rs`                  | Settlement glossary ids (snake_case wire): off-chain `accept_settlement` plus on-chain outcomes #1–#11; see [Game Outcome Notifications](UX_NOTIFICATIONS.md#game-outcome-notifications-terminal)                   |
| `GameNotification`                   | `session_phases/effects.rs`                  | Notifications to the UI: `ChannelStatus`, proposal variants, `InsufficientBalance`, gameplay `GameStatus { status: GameStatusKind, ... }`, and unified settlement `GameSettled { id, outcome, our_share, coin_id }` |
| `Effect`                             | `session_phases/effects.rs`                  | All side effects returned by handler methods (notifications, transactions, coin registrations)                                                                                                                      |
| `PeerLifecyclePhase`                 | `game_session.rs`                            | Trait implemented by all lifecycle phases — uniform interface for messages, coin events, game actions                                                                                                               |
| `HandshakeInitiatorPhase`            | `session_phases/handshake_initiator.rs`      | Initiator handshake state machine (A → C → coin_created)                                                                                                                                                            |
| `HandshakeReceiverPhase`             | `session_phases/handshake_receiver.rs`       | Receiver handshake state machine (B → D → coin_created)                                                                                                                                                             |
| `SpendChannelCoinPhase`              | `session_phases/spend_channel_coin_phase.rs` | Watches channel coin spend; clean shutdown detection + unroll handling, creates `OnChainPhase`                                                                                                                      |
| `ChannelCoinSpendInfo`               | `channel_state/types/`                       | Solution, conditions, and aggregate signature for spending the channel coin                                                                                                                                         |
| `PeerMessage`                        | `session_phases/types.rs`                    | Wire message enum: `HandshakeA`–`HandshakeD`, `Batch`, `RequestPotato`, `Message`, etc.                                                                                                                             |

---

## Further Reading

| Document                                               | Covers                                                                                                             |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| [`GAME_WRITING_GUIDE.md`](GAME_WRITING_GUIDE.md)       | How to write a game: package layout, registry hook, host and CLVM APIs                                             |
| [`GAME_LIFECYCLE.md`](GAME_LIFECYCLE.md)               | Game proposals, off-chain game flow, AcceptSettlement lifecycle                                                    |
| [`ON_CHAIN.md`](ON_CHAIN.md)                           | Dispute resolution, clean shutdown, preemption, stale unrolls, the referee, on-chain game state tracking           |
| [`UX_NOTIFICATIONS.md`](UX_NOTIFICATIONS.md)           | Notification types, lifecycle invariants, WASM event FIFO                                                          |
| [`INTERNALS.md`](INTERNALS.md)                         | Timeouts, peer disconnect, redo mechanism, cheat support, simulator strictness, `game_assert!`                     |
| [`SIMULATOR_TESTING.md`](SIMULATOR_TESTING.md)         | Simulator test harness, `SimScriptAction` reference, trigger semantics, test-writing conventions                   |
| [`HANDLER_GUIDE.md`](HANDLER_GUIDE.md)                 | Off-chain handler API, on-chain validator conventions                                                              |
| [`handler_api.md`](puzzles/games/handler_api.md)       | CLVM calling conventions for handler functions                                                                     |
| [`DEBUGGING_GUIDE.md`](DEBUGGING_GUIDE.md)             | Debugging, testing, `./cb.sh` / `./ct.sh` usage                                                                    |
| [`WEBSOCKET_PROTOCOL.md`](WEBSOCKET_PROTOCOL.md)       | Player-to-hub game relay carrier, messages, routing, and reconnect semantics                                       |
| [`PEER_PROTOCOL.md`](PEER_PROTOCOL.md)                 | Reliable peer framing and authoritative peer message semantics                                                     |
| [`FRONTEND_ARCHITECTURE.md`](FRONTEND_ARCHITECTURE.md) | React frontend, WASM bridge, hub relay, session persistence                                                        |
| [`CLVM_DOS.md`](CLVM_DOS.md)                           | CLVM denial-of-service vectors: ladder bombs, execution cost, trust categories per call site, solution constraints |
