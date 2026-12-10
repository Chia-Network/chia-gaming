#![allow(non_snake_case)]

use crate::common::load_clvm::read_hex_puzzle;
use crate::common::types::{chia_dialect, AllocEncoder, Sha256Input};
use crate::utils::{enlist, proper_list};

use clvm_traits::ToClvm;
use clvmr::allocator::{NodePtr, SExp};
use clvmr::run_program;
use clvmr::serde::node_to_bytes;

const BET_SIZE: i64 = 100;
const AMOUNT: i64 = 2 * BET_SIZE;
const BET_UNIT: i64 = BET_SIZE / 10;

fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    *Sha256Input::Bytes(data).hash().bytes()
}

fn run_clvm(allocator: &mut AllocEncoder, program: NodePtr, args: NodePtr) -> NodePtr {
    crate::clvm_execution::run_clvm(allocator.allocator(), program, args, 0)
        .expect("CLVM run failed")
        .1
}

fn atom_bytes(allocator: &mut AllocEncoder, node: NodePtr) -> Vec<u8> {
    match allocator.allocator().sexp(node) {
        SExp::Atom => allocator.allocator().atom(node).to_vec(),
        _ => panic!("expected atom"),
    }
}

fn int_from_node(allocator: &mut AllocEncoder, node: NodePtr) -> i64 {
    match allocator.allocator().sexp(node) {
        SExp::Atom => {
            let bytes = allocator.allocator().atom(node);
            if bytes.is_empty() {
                return 0;
            }
            let mut val: i64 = if bytes[0] & 0x80 != 0 { -1 } else { 0 };
            for &b in bytes.as_ref() {
                val = (val << 8) | b as i64;
            }
            val
        }
        _ => panic!("expected atom for int"),
    }
}

fn node_to_hex(allocator: &mut AllocEncoder, node: NodePtr) -> String {
    let bytes = node_to_bytes(allocator.allocator(), node).unwrap();
    hex::encode(bytes)
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum MoveCode {
    MakeMove = 0,
    Slash = 2,
}

struct ValidatorResult {
    code: MoveCode,
    next_validator_hash: NodePtr,
    new_state: NodePtr,
    next_max_move_size: i64,
}

fn parse_validator_output(allocator: &mut AllocEncoder, result: NodePtr) -> ValidatorResult {
    let items = crate::tests::validator_fields(allocator.allocator(), result).unwrap();
    if items.is_empty() {
        ValidatorResult {
            code: MoveCode::Slash,
            next_validator_hash: NodePtr::NIL,
            new_state: NodePtr::NIL,
            next_max_move_size: 0,
        }
    } else {
        ValidatorResult {
            code: MoveCode::MakeMove,
            next_validator_hash: items[0],
            new_state: items.get(1).copied().unwrap_or(NodePtr::NIL),
            next_max_move_size: items
                .get(2)
                .map(|node| int_from_node(allocator, *node))
                .unwrap_or(0),
        }
    }
}

fn run_validator(
    allocator: &mut AllocEncoder,
    validator_hash: NodePtr,
    move_bytes: NodePtr,
    mover_share: i64,
    max_move_size: i64,
    state: NodePtr,
    validator_program: NodePtr,
    evidence: NodePtr,
) -> ValidatorResult {
    let amount_node = AMOUNT.to_clvm(allocator).unwrap();
    let mms_node = max_move_size.to_clvm(allocator).unwrap();
    let ms_node = mover_share.to_clvm(allocator).unwrap();

    let curry_args = crate::referee::types::encode_referee_args(
        allocator,
        [
            NodePtr::NIL,
            NodePtr::NIL,
            NodePtr::NIL,
            amount_node,
            NodePtr::NIL,
            NodePtr::NIL,
            move_bytes,
            mms_node,
            NodePtr::NIL,
            ms_node,
            NodePtr::NIL,
        ],
    )
    .unwrap();
    let a = allocator.allocator();

    let tail = a.new_pair(validator_program, evidence).unwrap();
    let payload = a.new_pair(state, tail).unwrap();
    let tail = a.new_pair(payload, NodePtr::NIL).unwrap();
    let tail = a.new_pair(curry_args, tail).unwrap();
    let args = a.new_pair(validator_hash, tail).unwrap();

    let result = run_clvm(allocator, validator_program, args);
    parse_validator_output(allocator, result)
}

struct MyTurnResult {
    move_bytes_node: NodePtr,
    new_mover_share: i64,
    their_turn_handler: NodePtr,
    message_parser: NodePtr,
}

fn call_my_turn_handler(
    allocator: &mut AllocEncoder,
    handler: NodePtr,
    local_move: NodePtr,
    amount: i64,
    state: NodePtr,
    split: i64,
    entropy: NodePtr,
) -> MyTurnResult {
    let amount_node = amount.to_clvm(allocator).unwrap();
    let split_node = split.to_clvm(allocator).unwrap();
    let a = allocator.allocator();
    let tail = a.new_pair(entropy, NodePtr::NIL).unwrap();
    let tail = a.new_pair(split_node, tail).unwrap();
    let tail = a.new_pair(state, tail).unwrap();
    let tail = a.new_pair(amount_node, tail).unwrap();
    let args = a.new_pair(local_move, tail).unwrap();

    let result = run_clvm(allocator, handler, args);
    let items = proper_list(allocator.allocator(), result, true)
        .expect("my_turn handler should return a list");

    assert!(
        (4..=5).contains(&items.len()),
        "my_turn handler returned {} items, expected 4 or 5",
        items.len()
    );

    MyTurnResult {
        move_bytes_node: items[1],
        new_mover_share: int_from_node(allocator, items[2]),
        their_turn_handler: items[3],
        message_parser: if items.len() > 4 {
            items[4]
        } else {
            NodePtr::NIL
        },
    }
}

struct TheirTurnResult {
    readable_move: NodePtr,
    evidence_list: NodePtr,
    my_turn_handler: NodePtr,
    message: NodePtr,
}

fn call_their_turn_handler(
    allocator: &mut AllocEncoder,
    handler: NodePtr,
    amount: i64,
    pre_state: NodePtr,
    state: NodePtr,
    move_bytes: NodePtr,
    validation_program_hash: NodePtr,
    mover_share: i64,
) -> TheirTurnResult {
    let amount_node = amount.to_clvm(allocator).unwrap();
    let ms_node = mover_share.to_clvm(allocator).unwrap();
    let a = allocator.allocator();
    let tail = a.new_pair(ms_node, NodePtr::NIL).unwrap();
    let tail = a.new_pair(validation_program_hash, tail).unwrap();
    let tail = a.new_pair(move_bytes, tail).unwrap();
    let tail = a.new_pair(state, tail).unwrap();
    let tail = a.new_pair(pre_state, tail).unwrap();
    let args = a.new_pair(amount_node, tail).unwrap();

    let result = run_clvm(allocator, handler, args);

    let items = match proper_list(allocator.allocator(), result, true) {
        Some(items) => items,
        None => {
            let mut items = Vec::new();
            let mut cur = result;
            loop {
                match allocator.allocator().sexp(cur) {
                    SExp::Pair(a, b) => {
                        items.push(a);
                        cur = b;
                    }
                    SExp::Atom => break,
                }
            }
            items
        }
    };

    assert!(
        items.len() >= 2,
        "their_turn handler returned {} items, expected >= 2",
        items.len()
    );

    let first_is_movecode = match allocator.allocator().sexp(items[0]) {
        SExp::Atom => {
            let bytes = allocator.allocator().atom(items[0]);
            !bytes.is_empty() && int_from_node(allocator, items[0]) == 0
        }
        _ => false,
    };
    let offset = if first_is_movecode { 1 } else { 0 };

    TheirTurnResult {
        readable_move: items[offset],
        evidence_list: items[offset + 1],
        my_turn_handler: if items.len() > offset + 2 {
            items[offset + 2]
        } else {
            NodePtr::NIL
        },
        message: if items.len() > offset + 3 {
            items[offset + 3]
        } else {
            NodePtr::NIL
        },
    }
}

struct GameSetup {
    alice_handler: NodePtr,
    bob_handler: NodePtr,
    validators: Vec<NodePtr>,
    initial_validator_hash: NodePtr,
    initial_state: NodePtr,
    initial_max_move_size: i64,
    initial_mover_share: i64,
}

fn setup_game(allocator: &mut AllocEncoder) -> GameSetup {
    let factory =
        read_hex_puzzle(allocator, "games/spacepoker/clsp/factory.hex").expect("load factory");
    let factory_clvm = factory.to_clvm(allocator).unwrap();
    let parameters = (
        BET_SIZE,
        (BET_SIZE, (((BET_SIZE / BET_UNIT), (BET_UNIT, ())), ())),
    )
        .to_clvm(allocator)
        .unwrap();
    let result = run_clvm(allocator, factory_clvm, parameters);
    let envelope = proper_list(allocator.allocator(), result, true).unwrap();
    assert_eq!(int_from_node(allocator, envelope[0]), 1);
    let records = proper_list(allocator.allocator(), envelope[1], true).unwrap();
    assert_eq!(
        records.len(),
        1,
        "Space Poker factory must return one record"
    );
    let record = proper_list(allocator.allocator(), records[0], true).unwrap();
    assert_eq!(record.len(), 11, "factory record must have 11 fields");
    assert_eq!(int_from_node(allocator, record[0]), BET_SIZE);
    assert_eq!(int_from_node(allocator, record[1]), BET_SIZE);
    assert_eq!(
        int_from_node(allocator, record[0]) + int_from_node(allocator, record[1]),
        AMOUNT
    );
    assert_eq!(int_from_node(allocator, record[2]), 1);
    let validators = proper_list(allocator.allocator(), record[9], true)
        .expect("factory validators must be a proper list");
    assert!(
        !validators.is_empty(),
        "factory validators must be nonempty"
    );
    let initial_validator_hash_bytes =
        clvm_utils::tree_hash(allocator.allocator(), validators[0]).to_bytes();
    let initial_validator_hash = allocator
        .allocator()
        .new_atom(&initial_validator_hash_bytes)
        .unwrap();

    GameSetup {
        alice_handler: record[7],
        bob_handler: record[8],
        validators,
        initial_validator_hash,
        initial_state: record[5],
        initial_max_move_size: int_from_node(allocator, record[4]),
        initial_mover_share: int_from_node(allocator, record[6]),
    }
}

fn validator_for_hash(
    allocator: &mut AllocEncoder,
    validators: &[NodePtr],
    hash: NodePtr,
) -> NodePtr {
    let hash_bytes = atom_bytes(allocator, hash);
    validators
        .iter()
        .copied()
        .find(|program| {
            hash_bytes == clvm_utils::tree_hash(allocator.allocator(), *program).to_bytes()
        })
        .unwrap_or_else(|| {
            panic!(
                "validator hash {} missing from factory list",
                hex::encode(hash_bytes)
            )
        })
}

#[derive(Clone, Copy)]
struct ValidatorCursor {
    program: NodePtr,
    hash: NodePtr,
    max_move_size: i64,
}

fn initial_validator_cursor(allocator: &mut AllocEncoder, setup: &GameSetup) -> ValidatorCursor {
    ValidatorCursor {
        program: validator_for_hash(allocator, &setup.validators, setup.initial_validator_hash),
        hash: setup.initial_validator_hash,
        max_move_size: setup.initial_max_move_size,
    }
}

fn advance_validator_cursor(
    allocator: &mut AllocEncoder,
    setup: &GameSetup,
    cursor: &mut ValidatorCursor,
    result: &ValidatorResult,
) {
    assert_eq!(result.code, MoveCode::MakeMove);
    cursor.hash = result.next_validator_hash;
    cursor.max_move_size = result.next_max_move_size;
    if cursor.hash != NodePtr::NIL {
        cursor.program = validator_for_hash(allocator, &setup.validators, cursor.hash);
    }
}

#[derive(Clone, Copy)]
enum TestType {
    Normal,
    MutateMoverShare,
    CheckForSlashEvidence,
    TerminalShortMoveSlash,
}

struct HandlerMove {
    input_move: NodePtr,
    entropy: NodePtr,
    expected_mover_share: Option<i64>,
    test_type: TestType,
}

fn run_handler_game(allocator: &mut AllocEncoder, setup: &GameSetup, moves: &[HandlerMove]) {
    let mut alice_my_turn_handler = setup.alice_handler;
    let mut alice_their_turn_handler: NodePtr = NodePtr::NIL;
    let mut bob_my_turn_handler: NodePtr = NodePtr::NIL;
    let mut bob_their_turn_handler = setup.bob_handler;

    let mut alice_state = setup.initial_state;
    let mut bob_state = setup.initial_state;
    let mut alice_mover_share = setup.initial_mover_share;
    let mut bob_mover_share = setup.initial_mover_share;
    let mut alice_max_move_size = setup.initial_max_move_size;
    let mut bob_max_move_size = setup.initial_max_move_size;

    let mut alice_validator =
        validator_for_hash(allocator, &setup.validators, setup.initial_validator_hash);
    let mut bob_validator = alice_validator;
    let mut alice_vp_hash = setup.initial_validator_hash;
    let mut bob_vp_hash = setup.initial_validator_hash;

    let mut whose_move: usize = 0;

    for (step_idx, hm) in moves.iter().enumerate() {
        let is_alice = whose_move == 0;

        let (handler, state, mover_share, validator, validator_hash, max_move_size) = if is_alice {
            (
                alice_my_turn_handler,
                alice_state,
                alice_mover_share,
                alice_validator,
                alice_vp_hash,
                alice_max_move_size,
            )
        } else {
            (
                bob_my_turn_handler,
                bob_state,
                bob_mover_share,
                bob_validator,
                bob_vp_hash,
                bob_max_move_size,
            )
        };

        let mut my_turn = call_my_turn_handler(
            allocator,
            handler,
            hm.input_move,
            AMOUNT,
            state,
            mover_share,
            hm.entropy,
        );

        let original_mover_share = my_turn.new_mover_share;

        if matches!(hm.test_type, TestType::MutateMoverShare) {
            my_turn.new_mover_share = 0;
        }

        if let Some(expected_ms) = hm.expected_mover_share {
            assert_eq!(
                original_mover_share, expected_ms,
                "step {step_idx}: mover_share mismatch (got {}, expected {})",
                original_mover_share, expected_ms
            );
        }

        let validator_result = run_validator(
            allocator,
            validator_hash,
            my_turn.move_bytes_node,
            original_mover_share,
            max_move_size,
            state,
            validator,
            NodePtr::NIL,
        );
        assert_eq!(
            validator_result.code,
            MoveCode::MakeMove,
            "step {step_idx}: validator rejected our move (player={})",
            if is_alice { "alice" } else { "bob" }
        );
        let is_terminal = validator_result.next_validator_hash == NodePtr::NIL;
        assert_eq!(
            is_terminal,
            my_turn.their_turn_handler == NodePtr::NIL,
            "step {step_idx}: terminal validator hash and next handler disagree"
        );

        if is_alice {
            alice_state = validator_result.new_state;
            alice_mover_share = my_turn.new_mover_share;
            alice_max_move_size = validator_result.next_max_move_size;
            alice_vp_hash = validator_result.next_validator_hash;
            if !is_terminal {
                alice_validator = validator_for_hash(allocator, &setup.validators, alice_vp_hash);
            }
            alice_their_turn_handler = my_turn.their_turn_handler;
        } else {
            bob_state = validator_result.new_state;
            bob_mover_share = my_turn.new_mover_share;
            bob_max_move_size = validator_result.next_max_move_size;
            bob_vp_hash = validator_result.next_validator_hash;
            if !is_terminal {
                bob_validator = validator_for_hash(allocator, &setup.validators, bob_vp_hash);
            }
            bob_their_turn_handler = my_turn.their_turn_handler;
        }

        whose_move ^= 1;
        let is_alice_waiter = whose_move == 0;

        let (waiter_handler, waiter_state, waiter_vp_hash, waiter_max_move_size, waiter_validator) =
            if is_alice_waiter {
                (
                    alice_their_turn_handler,
                    alice_state,
                    alice_vp_hash,
                    alice_max_move_size,
                    alice_validator,
                )
            } else {
                (
                    bob_their_turn_handler,
                    bob_state,
                    bob_vp_hash,
                    bob_max_move_size,
                    bob_validator,
                )
            };

        let effective_mover_share = if matches!(hm.test_type, TestType::CheckForSlashEvidence) {
            0
        } else {
            my_turn.new_mover_share
        };

        if is_terminal {
            let move_bytes_node = if matches!(hm.test_type, TestType::TerminalShortMoveSlash) {
                let move_bytes = atom_bytes(allocator, my_turn.move_bytes_node);
                allocator
                    .allocator()
                    .new_atom(&move_bytes[..16])
                    .expect("short terminal move atom")
            } else {
                my_turn.move_bytes_node
            };

            if matches!(hm.test_type, TestType::TerminalShortMoveSlash) {
                let result = run_validator(
                    allocator,
                    waiter_vp_hash,
                    move_bytes_node,
                    effective_mover_share,
                    waiter_max_move_size,
                    waiter_state,
                    waiter_validator,
                    NodePtr::NIL,
                );
                assert_eq!(
                    result.code,
                    MoveCode::Slash,
                    "step {step_idx}: terminal validator should slash short final move"
                );
                return;
            }

            let waiter_validation = run_validator(
                allocator,
                waiter_vp_hash,
                move_bytes_node,
                effective_mover_share,
                waiter_max_move_size,
                waiter_state,
                waiter_validator,
                NodePtr::NIL,
            );
            assert_eq!(waiter_validation.code, MoveCode::MakeMove);
            assert_eq!(
                waiter_validation.next_validator_hash,
                NodePtr::NIL,
                "step {step_idx}: terminal move must return nil next validator hash"
            );
            let their_turn = call_their_turn_handler(
                allocator,
                waiter_handler,
                AMOUNT,
                waiter_state,
                NodePtr::NIL,
                move_bytes_node,
                waiter_vp_hash,
                effective_mover_share,
            );

            if matches!(hm.test_type, TestType::CheckForSlashEvidence) {
                let evidence_items =
                    proper_list(allocator.allocator(), their_turn.evidence_list, true);
                if let Some(items) = evidence_items {
                    let mut found_slash = false;
                    for ev in &items {
                        let result = run_validator(
                            allocator,
                            waiter_vp_hash,
                            my_turn.move_bytes_node,
                            effective_mover_share,
                            waiter_max_move_size,
                            waiter_state,
                            waiter_validator,
                            *ev,
                        );
                        if result.code == MoveCode::Slash {
                            found_slash = true;
                        }
                    }
                    assert!(found_slash, "step {step_idx}: expected slash evidence");
                }
            }

            if is_alice_waiter {
                alice_state = waiter_state;
                alice_mover_share = effective_mover_share;
            } else {
                bob_state = waiter_state;
                bob_mover_share = effective_mover_share;
            }
        } else {
            let waiter_validator_result = run_validator(
                allocator,
                waiter_vp_hash,
                my_turn.move_bytes_node,
                effective_mover_share,
                waiter_max_move_size,
                waiter_state,
                waiter_validator,
                NodePtr::NIL,
            );

            if matches!(hm.test_type, TestType::MutateMoverShare) {
                assert_eq!(
                    waiter_validator_result.code,
                    MoveCode::Slash,
                    "step {step_idx}: expected slash for mutated mover_share"
                );
                return;
            }

            assert_eq!(waiter_validator_result.code, MoveCode::MakeMove);
            let waiter_new_state = waiter_validator_result.new_state;

            let their_turn = call_their_turn_handler(
                allocator,
                waiter_handler,
                AMOUNT,
                waiter_state,
                waiter_new_state,
                my_turn.move_bytes_node,
                waiter_vp_hash,
                effective_mover_share,
            );

            if matches!(hm.test_type, TestType::CheckForSlashEvidence) {
                let evidence_items =
                    proper_list(allocator.allocator(), their_turn.evidence_list, true);
                if let Some(items) = evidence_items {
                    let mut found_slash = false;
                    for ev in &items {
                        let result = run_validator(
                            allocator,
                            waiter_vp_hash,
                            my_turn.move_bytes_node,
                            effective_mover_share,
                            waiter_max_move_size,
                            waiter_state,
                            waiter_validator,
                            *ev,
                        );
                        if result.code == MoveCode::Slash {
                            found_slash = true;
                        }
                    }
                    assert!(found_slash, "step {step_idx}: expected slash evidence");
                }
            }

            if is_alice_waiter {
                alice_state = waiter_new_state;
                alice_mover_share = effective_mover_share;
                alice_max_move_size = waiter_validator_result.next_max_move_size;
                alice_vp_hash = waiter_validator_result.next_validator_hash;
                alice_validator = validator_for_hash(allocator, &setup.validators, alice_vp_hash);
                alice_my_turn_handler = their_turn.my_turn_handler;
            } else {
                bob_state = waiter_new_state;
                bob_mover_share = effective_mover_share;
                bob_max_move_size = waiter_validator_result.next_max_move_size;
                bob_vp_hash = waiter_validator_result.next_validator_hash;
                bob_validator = validator_for_hash(allocator, &setup.validators, bob_vp_hash);
                bob_my_turn_handler = their_turn.my_turn_handler;
            }

            let alice_hex = node_to_hex(allocator, alice_state);
            let bob_hex = node_to_hex(allocator, bob_state);
            assert_eq!(
                alice_hex, bob_hex,
                "step {step_idx}: alice and bob states diverged"
            );
        }
    }
}

fn make_entropy(allocator: &mut AllocEncoder, seed: &str) -> NodePtr {
    let hash = sha256_bytes(seed.as_bytes());
    allocator.allocator().new_atom(&hash).unwrap()
}

fn compute_i4_from_entropy(entropy_bytes: &[u8]) -> [u8; 32] {
    let pre = &entropy_bytes[..16];
    let i1 = sha256_bytes(pre);
    let i2 = sha256_bytes(&i1);
    let i3 = sha256_bytes(&i2);
    sha256_bytes(&i3)
}

// Replicates begin_round's CLVM coin toss:
// (= (> mover_i4 waiter_i4) (logand (logxor mover_i4 waiter_i4) 1))
// CLVM `>` is signed two's-complement comparison.
fn compute_alice_opens(alice_i4: &[u8; 32], bob_i4: &[u8; 32]) -> bool {
    let m_neg = alice_i4[0] & 0x80 != 0;
    let w_neg = bob_i4[0] & 0x80 != 0;
    let greater = if m_neg != w_neg {
        !m_neg
    } else {
        alice_i4 > bob_i4
    };
    let xor_bit = (alice_i4[31] ^ bob_i4[31]) & 1 != 0;
    greater == xor_bit
}

// Find a Bob entropy string (using `prefix-<n>` as the seed source) such
// that the resulting Alice/Bob image_4 pair produces the desired coin
// toss outcome.
fn find_bob_seed_for_outcome(
    allocator: &mut AllocEncoder,
    alice_seed: &str,
    target_alice_opens: bool,
) -> (NodePtr, NodePtr) {
    let alice_hash = sha256_bytes(alice_seed.as_bytes());
    let alice_i4 = compute_i4_from_entropy(&alice_hash);
    for n in 0u64..100_000 {
        let bob_seed = format!("bob-{n}");
        let bob_hash = sha256_bytes(bob_seed.as_bytes());
        let bob_i4 = compute_i4_from_entropy(&bob_hash);
        if compute_alice_opens(&alice_i4, &bob_i4) == target_alice_opens {
            let alice_node = allocator.allocator().new_atom(&alice_hash).unwrap();
            let bob_node = allocator.allocator().new_atom(&bob_hash).unwrap();
            return (alice_node, bob_node);
        }
    }
    panic!("could not find seeds for coin toss outcome");
}

#[test]
fn test_spacepoker_setup_game() {
    let mut allocator = AllocEncoder::new();
    let setup = setup_game(&mut allocator);
    assert_eq!(setup.initial_max_move_size, 32);
    assert_eq!(setup.initial_mover_share, 0);
    let state_val = int_from_node(&mut allocator, setup.initial_state);
    assert_eq!(state_val, BET_UNIT, "initial state should be bet_unit");
}

fn factory_succeeds(allocator: &mut AllocEncoder, args: NodePtr) -> bool {
    let factory =
        read_hex_puzzle(allocator, "games/spacepoker/clsp/factory.hex").expect("load factory");
    let factory_clvm = factory.to_clvm(allocator).unwrap();
    run_program(
        allocator.allocator(),
        &chia_dialect(),
        factory_clvm,
        args,
        0,
    )
    .is_ok()
}

#[test]
fn test_spacepoker_factory_requires_canonical_parameters() {
    let mut allocator = AllocEncoder::new();

    let valid_args = (
        BET_SIZE,
        (BET_SIZE, (((BET_SIZE / BET_UNIT), (BET_UNIT, ())), ())),
    )
        .to_clvm(&mut allocator)
        .unwrap();
    assert!(
        factory_succeeds(&mut allocator, valid_args),
        "valid uniform arguments should be accepted"
    );

    let missing_bet_unit = (BET_SIZE, ()).to_clvm(&mut allocator).unwrap();
    assert!(
        !factory_succeeds(&mut allocator, missing_bet_unit),
        "bet_unit is required; no per_player_stake / 10 fallback should exist"
    );

    let zero_bet_unit = (BET_SIZE, (BET_SIZE, (((10i64, (0i64, ())), ()))))
        .to_clvm(&mut allocator)
        .unwrap();
    assert!(
        !factory_succeeds(&mut allocator, zero_bet_unit),
        "bet_unit must be positive"
    );

    let padded_bet_unit = allocator
        .allocator()
        .new_atom(&[0, BET_UNIT as u8])
        .unwrap();
    let stack = (BET_SIZE / BET_UNIT).to_clvm(&mut allocator).unwrap();
    let parameters = enlist(allocator.allocator(), &[stack, padded_bet_unit]).unwrap();
    let reserve = BET_SIZE.to_clvm(&mut allocator).unwrap();
    let padded_args = enlist(allocator.allocator(), &[reserve, reserve, parameters]).unwrap();
    assert!(
        !factory_succeeds(&mut allocator, padded_args),
        "positive but noncanonical bet_unit must not enter the initial state"
    );

    let raise = BET_UNIT.to_clvm(&mut allocator).unwrap();
    for encoding in [&[0][..], &[0, 10]] {
        let stack = allocator.allocator().new_atom(encoding).unwrap();
        let parameters = enlist(allocator.allocator(), &[stack, raise]).unwrap();
        let args = enlist(allocator.allocator(), &[reserve, reserve, parameters]).unwrap();
        assert!(
            !factory_succeeds(&mut allocator, args),
            "stack size must use canonical integer encoding"
        );
    }

    let negative_stack = (BET_SIZE, (BET_SIZE, (((-1i64, (BET_UNIT, ())), ()))))
        .to_clvm(&mut allocator)
        .unwrap();
    assert!(
        !factory_succeeds(&mut allocator, negative_stack),
        "stack size must be nonnegative"
    );

    let asymmetric_reserves = (
        BET_SIZE,
        (BET_SIZE + 1, (((BET_SIZE / BET_UNIT), (BET_UNIT, ())), ())),
    )
        .to_clvm(&mut allocator)
        .unwrap();
    assert!(
        factory_succeeds(&mut allocator, asymmetric_reserves),
        "reserves may be asymmetric"
    );

    let extra_parameter = (
        BET_SIZE,
        (BET_SIZE, (((10i64, (BET_UNIT, (7i64, ()))), ()))),
    )
        .to_clvm(&mut allocator)
        .unwrap();
    assert!(
        !factory_succeeds(&mut allocator, extra_parameter),
        "parameters must be a three-element proper list"
    );
}

#[test]
fn test_spacepoker_factory_caps_stacks_by_request_and_reserves() {
    let mut allocator = AllocEncoder::new();
    let factory =
        read_hex_puzzle(&mut allocator, "games/spacepoker/clsp/factory.hex").expect("load factory");
    let factory_clvm = factory.to_clvm(&mut allocator).unwrap();

    for (proposer, accepter, requested, actual) in [
        (105i64, 95i64, 0i64, 9i64),
        (12_005, 20_000, 0, 1_000),
        (12_005, 20_000, 1_000, 1_000),
        (99, 200, 10, 9),
        (99, 200, 5, 5),
    ] {
        let args = (proposer, (accepter, (((requested, (10i64, ())), ()))))
            .to_clvm(&mut allocator)
            .unwrap();
        let result = run_clvm(&mut allocator, factory_clvm, args);
        let envelope = proper_list(allocator.allocator(), result, true).unwrap();
        assert_eq!(int_from_node(&mut allocator, envelope[0]), 1);
        let records = proper_list(allocator.allocator(), envelope[1], true).unwrap();
        let member = proper_list(allocator.allocator(), records[0], true).unwrap();
        assert_eq!(int_from_node(&mut allocator, member[0]), actual * 10);
        assert_eq!(int_from_node(&mut allocator, member[1]), actual * 10);
        let readable = proper_list(allocator.allocator(), member[10], true).unwrap();
        assert_eq!(int_from_node(&mut allocator, readable[0]), actual);
        assert_eq!(int_from_node(&mut allocator, readable[1]), 10);
    }

    for (proposer, accepter, requested, expected_proposer_short, expected_accepter_short) in [
        (5i64, 20i64, 0i64, 1i64, 0i64),
        (20, 5, 10, 0, 1),
        (5, 7, 0, 1, 1),
    ] {
        let args = (proposer, (accepter, (((requested, (10i64, ())), ()))))
            .to_clvm(&mut allocator)
            .unwrap();
        let result = run_clvm(&mut allocator, factory_clvm, args);
        let shortage = proper_list(allocator.allocator(), result, true).unwrap();
        assert_eq!(int_from_node(&mut allocator, shortage[0]), 0);
        assert_eq!(
            int_from_node(&mut allocator, shortage[1]),
            expected_proposer_short
        );
        assert_eq!(
            int_from_node(&mut allocator, shortage[2]),
            expected_accepter_short
        );
    }

    let too_deep = (20_000i64, (20_000i64, (((1_001i64, (10i64, ())), ()))))
        .to_clvm(&mut allocator)
        .unwrap();
    assert!(!factory_succeeds(&mut allocator, too_deep));
}

#[test]
fn test_spacepoker_happy_path_all_calls() {
    let mut allocator = AllocEncoder::new();
    let setup = setup_game(&mut allocator);

    let entropy_alice = make_entropy(&mut allocator, "alice_entropy_1027");
    let entropy_bob = make_entropy(&mut allocator, "bob_entropy_1027");

    let bet_unit = BET_UNIT;
    let half_pot = bet_unit;
    let mover_share_betting = AMOUNT / 2 - half_pot;
    let zero_raise = 0i64.to_clvm(&mut allocator).unwrap();

    let mut moves = vec![
        // 0: Alice commitA (automatic)
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_alice,
            expected_mover_share: Some(AMOUNT / 2),
            test_type: TestType::Normal,
        },
        // 1: Bob commitB (automatic)
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(AMOUNT / 2 - bet_unit),
            test_type: TestType::Normal,
        },
    ];

    for _street in 0..4 {
        moves.push(HandlerMove {
            input_move: zero_raise,
            entropy: entropy_alice,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        });
        moves.push(HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        });
    }

    // End: Alice reveals preimage, auto-selects best hand
    // For these deterministic preimages, Alice wins; after the terminal move
    // Bob is the new mover and receives the losing share.
    moves.push(HandlerMove {
        input_move: NodePtr::NIL,
        entropy: entropy_alice,
        expected_mover_share: Some(AMOUNT / 2 - bet_unit),
        test_type: TestType::Normal,
    });

    run_handler_game(&mut allocator, &setup, &moves);
}

// Coin toss says Alice opens: 2 nil moves (commitA, commitB), then Alice
// opens directly. Standard alternation, Alice ends. Uses seeds picked so
// that mover_opens is true for Alice.
#[test]
fn test_spacepoker_happy_path_alice_opens() {
    let mut allocator = AllocEncoder::new();
    let setup = setup_game(&mut allocator);
    let (entropy_alice, entropy_bob) =
        find_bob_seed_for_outcome(&mut allocator, "alice_opens_seed", true);

    let bet_unit = BET_UNIT;
    let mover_share_betting = AMOUNT / 2 - bet_unit;
    let zero_raise = 0i64.to_clvm(&mut allocator).unwrap();

    let mut moves = vec![
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_alice,
            expected_mover_share: Some(AMOUNT / 2),
            test_type: TestType::Normal,
        },
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(AMOUNT / 2 - bet_unit),
            test_type: TestType::Normal,
        },
    ];
    for _street in 0..4 {
        moves.push(HandlerMove {
            input_move: zero_raise,
            entropy: entropy_alice,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        });
        moves.push(HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        });
    }
    moves.push(HandlerMove {
        input_move: NodePtr::NIL,
        entropy: entropy_alice,
        expected_mover_share: None,
        test_type: TestType::Normal,
    });

    run_handler_game(&mut allocator, &setup, &moves);
}

// Coin toss says Alice must pong: 3 nil-style moves (commitA, commitB,
// Alice pong), then Bob opens. Bob and Alice's roles in the betting
// alternation are swapped from the alice-opens case, and Bob ends.
#[test]
fn test_spacepoker_happy_path_alice_pongs() {
    let mut allocator = AllocEncoder::new();
    let setup = setup_game(&mut allocator);
    let (entropy_alice, entropy_bob) =
        find_bob_seed_for_outcome(&mut allocator, "alice_pongs_bob_wins_seed_2", false);

    let bet_unit = BET_UNIT;
    let mover_share_betting = AMOUNT / 2 - bet_unit;
    let zero_raise = 0i64.to_clvm(&mut allocator).unwrap();

    let mut moves = vec![
        // 0: Alice commitA
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_alice,
            expected_mover_share: Some(AMOUNT / 2),
            test_type: TestType::Normal,
        },
        // 1: Bob commitB
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(AMOUNT / 2 - bet_unit),
            test_type: TestType::Normal,
        },
        // 2: Alice pong (handler ignores local_move, emits 32-byte pong)
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_alice,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        },
    ];
    // After pong, Bob opens first, then they alternate through 4 streets.
    for _street in 0..4 {
        moves.push(HandlerMove {
            input_move: zero_raise,
            entropy: entropy_bob,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        });
        moves.push(HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_alice,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        });
    }
    // End: Bob makes the terminal move. For these deterministic preimages,
    // Bob wins, so the role-swapped coin gives Alice the losing share.
    moves.push(HandlerMove {
        input_move: NodePtr::NIL,
        entropy: entropy_bob,
        expected_mover_share: Some(AMOUNT / 2 - bet_unit),
        test_type: TestType::Normal,
    });

    run_handler_game(&mut allocator, &setup, &moves);
}

#[test]
fn test_spacepoker_bob_terminal_nil_evidence_precheck_slashes_short_final_move() {
    let mut allocator = AllocEncoder::new();
    let setup = setup_game(&mut allocator);

    let entropy_alice = make_entropy(&mut allocator, "alice_entropy_1027");
    let entropy_bob = make_entropy(&mut allocator, "bob_entropy_1027");

    let bet_unit = BET_UNIT;
    let mover_share_betting = AMOUNT / 2 - bet_unit;
    let zero_raise = 0i64.to_clvm(&mut allocator).unwrap();

    let mut moves = vec![
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_alice,
            expected_mover_share: Some(AMOUNT / 2),
            test_type: TestType::Normal,
        },
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        },
    ];

    for _street in 0..4 {
        moves.push(HandlerMove {
            input_move: zero_raise,
            entropy: entropy_alice,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        });
        moves.push(HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        });
    }

    moves.push(HandlerMove {
        input_move: NodePtr::NIL,
        entropy: entropy_alice,
        expected_mover_share: None,
        test_type: TestType::TerminalShortMoveSlash,
    });

    run_handler_game(&mut allocator, &setup, &moves);
}

#[test]
fn test_spacepoker_alice_terminal_nil_evidence_precheck_slashes_short_final_move() {
    let mut allocator = AllocEncoder::new();
    let setup = setup_game(&mut allocator);
    let (entropy_alice, entropy_bob) =
        find_bob_seed_for_outcome(&mut allocator, "alice_pongs_terminal_short_seed", false);

    let bet_unit = BET_UNIT;
    let mover_share_betting = AMOUNT / 2 - bet_unit;
    let zero_raise = 0i64.to_clvm(&mut allocator).unwrap();

    let mut moves = vec![
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_alice,
            expected_mover_share: Some(AMOUNT / 2),
            test_type: TestType::Normal,
        },
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        },
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_alice,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        },
    ];

    for _street in 0..4 {
        moves.push(HandlerMove {
            input_move: zero_raise,
            entropy: entropy_bob,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        });
        moves.push(HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_alice,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        });
    }

    moves.push(HandlerMove {
        input_move: NodePtr::NIL,
        entropy: entropy_bob,
        expected_mover_share: None,
        test_type: TestType::TerminalShortMoveSlash,
    });

    run_handler_game(&mut allocator, &setup, &moves);
}

fn run_hand_eval(allocator: &mut AllocEncoder, cards: &[i64], boost: i64) -> Vec<i64> {
    let program = read_hex_puzzle(
        allocator,
        "clsp/test/test_space_hand_eval_space_hand_eval.hex",
    )
    .expect("load space_hand_eval");
    let program_clvm = program.to_clvm(allocator).unwrap();
    let cards_node = cards.to_clvm(allocator).unwrap();
    let boost_node = boost.to_clvm(allocator).unwrap();
    let a = allocator.allocator();
    let args = a.new_pair(boost_node, NodePtr::NIL).unwrap();
    let args = a.new_pair(cards_node, args).unwrap();
    let result = run_clvm(allocator, program_clvm, args);
    let items = proper_list(allocator.allocator(), result, true).unwrap();
    items.iter().map(|n| int_from_node(allocator, *n)).collect()
}

#[test]
fn test_hand_eval_high_card() {
    let mut a = AllocEncoder::new();
    let result = run_hand_eval(&mut a, &[14, 10, 7, 5, 3], 0);
    assert_eq!(result[0], 1, "high card should have type prefix 1");
    assert!(
        result.len() >= 6,
        "high card should have 5 count elements + boost + ranks"
    );
}

#[test]
fn test_hand_eval_pair() {
    let mut a = AllocEncoder::new();
    let result = run_hand_eval(&mut a, &[10, 10, 7, 5, 3], 0);
    assert_eq!(result[0], 2, "pair should have leading count 2");
}

#[test]
fn test_hand_eval_two_pair() {
    let mut a = AllocEncoder::new();
    let result = run_hand_eval(&mut a, &[10, 10, 7, 7, 3], 0);
    assert_eq!(result[0], 2, "two pair first count = 2");
    assert_eq!(result[1], 2, "two pair second count = 2");
}

#[test]
fn test_hand_eval_set() {
    let mut a = AllocEncoder::new();
    let result = run_hand_eval(&mut a, &[10, 10, 10, 7, 3], 0);
    assert_eq!(result[0], 3, "set first count = 3");
    assert_eq!(result[1], 1, "set second count = 1");
    assert_eq!(result[2], 1, "set third count = 1");
}

#[test]
fn test_hand_eval_straight() {
    let mut a = AllocEncoder::new();
    let result = run_hand_eval(&mut a, &[10, 9, 8, 7, 6], 0);
    assert_eq!(result[0], 3, "straight type prefix = 3");
    assert_eq!(result[1], 3, "straight second = 3");
}

#[test]
fn test_hand_eval_full_house() {
    let mut a = AllocEncoder::new();
    let result = run_hand_eval(&mut a, &[10, 10, 10, 7, 7], 0);
    assert_eq!(result[0], 3, "full house first count = 3");
    assert_eq!(result[1], 2, "full house second count = 2");
}

#[test]
fn test_hand_eval_four_of_a_kind() {
    let mut a = AllocEncoder::new();
    let result = run_hand_eval(&mut a, &[10, 10, 10, 10, 7], 0);
    assert_eq!(result[0], 4, "four of a kind first count = 4");
}

#[test]
fn test_hand_eval_five_of_a_kind() {
    let mut a = AllocEncoder::new();
    let result = run_hand_eval(&mut a, &[10, 10, 10, 10, 10], 0);
    assert_eq!(result[0], 5, "five of a kind first count = 5");
}

#[test]
fn test_straight_beats_full_house() {
    let mut a = AllocEncoder::new();
    let straight = run_hand_eval(&mut a, &[10, 9, 8, 7, 6], 0);
    let full_house = run_hand_eval(&mut a, &[14, 14, 14, 13, 13], 0);
    let _s_node = straight.to_clvm(&mut a).unwrap();
    let _f_node = full_house.to_clvm(&mut a).unwrap();
    // Load deep_compare — we can just compare the vectors lexicographically
    assert!(
        straight > full_house,
        "straight {:?} should beat full house {:?} in suitless poker",
        straight,
        full_house
    );
}

#[test]
fn test_boosted_set_does_not_beat_unboosted_full_house() {
    let mut a = AllocEncoder::new();
    let boosted_set = run_hand_eval(&mut a, &[10, 10, 10, 7, 3], 1);
    let unboosted_fh = run_hand_eval(&mut a, &[8, 8, 8, 5, 5], 0);
    assert!(
        unboosted_fh > boosted_set,
        "unboosted full house {:?} should beat boosted set {:?}",
        unboosted_fh,
        boosted_set
    );
}

#[test]
fn test_boost_wins_within_same_hand_type() {
    let mut a = AllocEncoder::new();
    let boosted_pair = run_hand_eval(&mut a, &[10, 10, 7, 5, 3], 1);
    let unboosted_pair = run_hand_eval(&mut a, &[10, 10, 7, 5, 3], 0);
    assert!(
        boosted_pair > unboosted_pair,
        "boosted pair {:?} should beat same unboosted pair {:?}",
        boosted_pair,
        unboosted_pair
    );
}

// A player's hole cards and boost, and the community cards, as Space Poker deals them.
#[derive(Debug, PartialEq, Eq)]
struct SpaceDeal {
    alice_hole: (i64, i64, bool),
    bob_hole: (i64, i64, bool),
    flop: [i64; 3],
    turn: i64,
    river: i64,
}

fn int_list(allocator: &mut AllocEncoder, node: NodePtr) -> Vec<i64> {
    let items = proper_list(allocator.allocator(), node, true).expect("card list");
    items.iter().map(|n| int_from_node(allocator, *n)).collect()
}

fn hole_cards(allocator: &mut AllocEncoder, node: NodePtr) -> (i64, i64, bool) {
    let fields = proper_list(allocator.allocator(), node, true).expect("hole cards");
    assert_eq!(fields.len(), 3, "hole cards are (first second boost)");
    (
        int_from_node(allocator, fields[0]),
        int_from_node(allocator, fields[1]),
        fields[2] != NodePtr::NIL,
    )
}

// The expected cards are from the Chialisp build before the Rue rewrite
// (`make_all_cards` in games/spacepoker/clsp/onchain/end.clsp and
// `community_cards_for_pos` in spacepoker_generate.clinc at 8b058e6e), so this
// pins that the rewrite deals the same cards.
#[test]
fn test_spacepoker_deal_fixed_cards() {
    let cases = [
        (
            [0x11; 16],
            [0x22; 16],
            SpaceDeal {
                alice_hole: (12, 11, false),
                bob_hole: (5, 12, true),
                flop: [3, 2, 6],
                turn: 8,
                river: 5,
            },
        ),
        (
            [0x00; 16],
            [0xff; 16],
            SpaceDeal {
                alice_hole: (13, 2, false),
                bob_hole: (10, 9, true),
                flop: [6, 8, 9],
                turn: 12,
                river: 5,
            },
        ),
        (
            [
                0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e,
                0x0f, 0x10,
            ],
            [
                0xf0, 0xe0, 0xd0, 0xc0, 0xb0, 0xa0, 0x90, 0x80, 0x70, 0x60, 0x50, 0x40, 0x30, 0x20,
                0x10, 0x00,
            ],
            SpaceDeal {
                alice_hole: (11, 2, false),
                bob_hole: (11, 5, false),
                flop: [6, 6, 6],
                turn: 14,
                river: 11,
            },
        ),
        (
            [0xee; 16],
            [0x01; 16],
            SpaceDeal {
                alice_hole: (3, 14, true),
                bob_hole: (9, 10, true),
                flop: [13, 4, 5],
                turn: 13,
                river: 3,
            },
        ),
    ];

    let mut a = AllocEncoder::new();
    let program =
        read_hex_puzzle(&mut a, "clsp/test/test_space_deal.hex").expect("load space_deal");
    let program_clvm = program.to_clvm(&mut a).unwrap();
    for (alice_pre, bob_pre, expected) in cases {
        let alice_pre_node = a.allocator().new_atom(&alice_pre).unwrap();
        let bob_pre_node = a.allocator().new_atom(&bob_pre).unwrap();
        let args = enlist(a.allocator(), &[alice_pre_node, bob_pre_node]).unwrap();
        let result = run_clvm(&mut a, program_clvm, args);
        let [deal, flop, turn, river] = proper_list(a.allocator(), result, true)
            .expect("dealt cards")
            .try_into()
            .expect("dealt cards are (deal flop turn river)");
        let [alice, bob] = proper_list(a.allocator(), deal, true)
            .expect("deal")
            .try_into()
            .expect("deal is (player opponent)");
        let [alice_hole, alice_cards] = proper_list(a.allocator(), alice, true)
            .expect("player cards")
            .try_into()
            .expect("player cards are (hole_cards cards)");
        let [bob_hole, bob_cards] = proper_list(a.allocator(), bob, true)
            .expect("opponent cards")
            .try_into()
            .expect("opponent cards are (hole_cards cards)");

        let flop = int_list(&mut a, flop);
        let turn = int_list(&mut a, turn);
        let river = int_list(&mut a, river);
        let actual = SpaceDeal {
            alice_hole: hole_cards(&mut a, alice_hole),
            bob_hole: hole_cards(&mut a, bob_hole),
            flop: flop.clone().try_into().expect("the flop is three cards"),
            turn: turn[0],
            river: river[0],
        };
        assert_eq!(
            actual, expected,
            "deal for {alice_pre:02x?} and {bob_pre:02x?}"
        );
        assert_eq!(turn.len(), 1, "the turn is one card");
        assert_eq!(river.len(), 1, "the river is one card");

        let board = [flop, turn, river].concat();
        let (a1, a2, _) = expected.alice_hole;
        let (b1, b2, _) = expected.bob_hole;
        assert_eq!(
            int_list(&mut a, alice_cards),
            [vec![a1, a2], board.clone()].concat()
        );
        assert_eq!(int_list(&mut a, bob_cards), [vec![b1, b2], board].concat());
    }
}

#[test]
fn test_evil_path_wrong_mover_share() {
    let mut allocator = AllocEncoder::new();
    let setup = setup_game(&mut allocator);

    let entropy_alice = make_entropy(&mut allocator, "alice_entropy_1027");
    let entropy_bob = make_entropy(&mut allocator, "bob_entropy_1027");

    let bet_unit = BET_UNIT;
    let half_pot = bet_unit;
    let mover_share_betting = AMOUNT / 2 - half_pot;
    let zero_raise = 0i64.to_clvm(&mut allocator).unwrap();

    let mut moves = vec![
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_alice,
            expected_mover_share: Some(AMOUNT / 2),
            test_type: TestType::Normal,
        },
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(AMOUNT / 2 - bet_unit),
            test_type: TestType::Normal,
        },
    ];

    // 4 streets — mutate mover_share on street 2 begin_round,
    // check for slash evidence on the following mid_round
    for street in 0..4 {
        let (test_type_begin, expect_begin) = if street == 2 {
            (TestType::MutateMoverShare, None)
        } else {
            (TestType::Normal, Some(mover_share_betting))
        };
        let (test_type_mid, expect_mid) = if street == 2 {
            (TestType::CheckForSlashEvidence, None)
        } else {
            (TestType::Normal, Some(mover_share_betting))
        };
        moves.push(HandlerMove {
            input_move: zero_raise,
            entropy: entropy_alice,
            expected_mover_share: expect_begin,
            test_type: test_type_begin,
        });
        moves.push(HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: expect_mid,
            test_type: test_type_mid,
        });
    }

    moves.push(HandlerMove {
        input_move: NodePtr::NIL,
        entropy: entropy_alice,
        expected_mover_share: None,
        test_type: TestType::Normal,
    });

    run_handler_game(&mut allocator, &setup, &moves);
}

fn run_end_validator_with_evidence(
    allocator: &mut AllocEncoder,
    move_bytes: &[u8],
    mover_share: i64,
    state: NodePtr,
    evidence: &[u8],
) -> MoveCode {
    use crate::common::types::Sha256tree;
    let end_puzzle = read_hex_puzzle(allocator, "games/spacepoker/clsp/onchain/end.hex")
        .expect("load end validator");
    let end_hash_bytes = *end_puzzle.sha256tree(allocator).hash().bytes();
    let end_hash_node = allocator.allocator().new_atom(&end_hash_bytes).unwrap();
    let move_node = allocator.allocator().new_atom(move_bytes).unwrap();
    let evidence_node = allocator.allocator().new_atom(evidence).unwrap();
    let program_node = end_puzzle.to_clvm(allocator).unwrap();
    let result = run_validator(
        allocator,
        end_hash_node,
        move_node,
        mover_share,
        17,
        state,
        program_node,
        evidence_node,
    );
    result.code
}

#[test]
fn test_end_validator_allows_extra_for_new_mover() {
    let mut allocator = AllocEncoder::new();

    let alice_pre = &sha256_bytes(b"alice_entropy_1027")[..16];
    let bob_pre = &sha256_bytes(b"bob_entropy_1027")[..16];
    let alice_image_1 = sha256_bytes(alice_pre);
    let half_pot: i64 = BET_UNIT;

    let state = {
        let hp = half_pot.to_clvm(&mut allocator).unwrap();
        let mi = allocator.allocator().new_atom(&alice_image_1).unwrap();
        let wp = allocator.allocator().new_atom(bob_pre).unwrap();
        let a = allocator.allocator();
        let tail = a.new_pair(mi, wp).unwrap();
        a.new_pair(hp, tail).unwrap()
    };

    let mut move_bytes = alice_pre.to_vec();
    move_bytes.push(0x1F); // select first 5 cards

    let evidence = [0x1F_u8]; // waiter also selects first 5

    // MOVER_SHARE belongs to the role-swapped coin's new mover (the previous
    // waiter). Allocating that player the entire amount is always permissible.
    let extra_code =
        run_end_validator_with_evidence(&mut allocator, &move_bytes, AMOUNT, state, &evidence);
    assert_eq!(
        extra_code,
        MoveCode::MakeMove,
        "giving the new mover the entire amount should be accepted"
    );
}

#[test]
fn test_end_validator_slashes_underpayment_to_new_mover() {
    let mut allocator = AllocEncoder::new();

    let alice_pre = &sha256_bytes(b"alice_entropy_1027")[..16];
    let bob_pre = &sha256_bytes(b"bob_entropy_1027")[..16];
    let alice_image_1 = sha256_bytes(alice_pre);
    let half_pot: i64 = BET_UNIT;

    let state = {
        let hp = half_pot.to_clvm(&mut allocator).unwrap();
        let mi = allocator.allocator().new_atom(&alice_image_1).unwrap();
        let wp = allocator.allocator().new_atom(bob_pre).unwrap();
        let a = allocator.allocator();
        let tail = a.new_pair(mi, wp).unwrap();
        a.new_pair(hp, tail).unwrap()
    };

    let mut move_bytes = alice_pre.to_vec();
    move_bytes.push(0x1F);

    let evidence = [0x1F_u8];

    // With a nonzero losing share, allocating the new mover nothing is always
    // an underpayment, regardless of which selected hand wins.
    let underpaid_code =
        run_end_validator_with_evidence(&mut allocator, &move_bytes, 0, state, &evidence);
    assert_eq!(
        underpaid_code,
        MoveCode::Slash,
        "underpaying the role-swapped coin's new mover should be slashed"
    );
}

fn call_message_parser(
    allocator: &mut AllocEncoder,
    parser: NodePtr,
    message: NodePtr,
    state: NodePtr,
    amount: i64,
) -> NodePtr {
    let amount_node = amount.to_clvm(allocator).unwrap();
    let a = allocator.allocator();
    let tail = a.new_pair(amount_node, NodePtr::NIL).unwrap();
    let tail = a.new_pair(state, tail).unwrap();
    let args = a.new_pair(message, tail).unwrap();
    run_clvm(allocator, parser, args)
}

fn message_parser_succeeds(
    allocator: &mut AllocEncoder,
    parser: NodePtr,
    message: NodePtr,
    state: NodePtr,
    amount: i64,
) -> bool {
    let amount_node = amount.to_clvm(allocator).unwrap();
    let a = allocator.allocator();
    let tail = a.new_pair(amount_node, NodePtr::NIL).unwrap();
    let tail = a.new_pair(state, tail).unwrap();
    let args = a.new_pair(message, tail).unwrap();
    run_program(allocator.allocator(), &chia_dialect(), parser, args, 0).is_ok()
}

fn readable_tag(allocator: &mut AllocEncoder, readable: NodePtr) -> String {
    let items = proper_list(allocator.allocator(), readable, true).unwrap();
    let tag_bytes = allocator.allocator().atom(items[0]).to_vec();
    String::from_utf8(tag_bytes).unwrap()
}

// Walks through a full game to the first call, verifying:
// 1. begin_round_their at N<4 returns community cards in the 'open' readable
// 2. mid_round_their at N>1 sends a message (waiter's preimage)
// 3. mid_round call at N>1 returns a message_parser
// 4. The message_parser correctly produces a 'cards' readable
//
// Uses run_handler_game for the setup phase, then manually inspects the
// key steps.
#[test]
fn test_spacepoker_open_readable_has_cards_and_message_parser() {
    let mut allocator = AllocEncoder::new();
    let setup = setup_game(&mut allocator);

    let (entropy_alice, entropy_bob) =
        find_bob_seed_for_outcome(&mut allocator, "alice_opens_cards_test", true);

    let bet_unit = BET_UNIT;
    let half_pot = bet_unit;
    let mover_share_betting = AMOUNT / 2 - half_pot;
    let zero_raise = 0i64.to_clvm(&mut allocator).unwrap();

    // --- Step through commitA, commitB, open, call, open street 2 ---
    // Track per-player state, validators, and their-turn handlers.

    let mut alice_state = setup.initial_state;
    let mut bob_state = setup.initial_state;
    let mut alice_validator = initial_validator_cursor(&mut allocator, &setup);
    let mut bob_validator = alice_validator;

    // Step 0: Alice commitA
    let a_commit = call_my_turn_handler(
        &mut allocator,
        setup.alice_handler,
        NodePtr::NIL,
        AMOUNT,
        alice_state,
        AMOUNT / 2,
        entropy_alice,
    );
    let val = run_validator(
        &mut allocator,
        alice_validator.hash,
        a_commit.move_bytes_node,
        a_commit.new_mover_share,
        alice_validator.max_move_size,
        alice_state,
        alice_validator.program,
        NodePtr::NIL,
    );
    alice_state = val.new_state;
    advance_validator_cursor(&mut allocator, &setup, &mut alice_validator, &val);
    let bob_pre_state = bob_state;
    let val = run_validator(
        &mut allocator,
        bob_validator.hash,
        a_commit.move_bytes_node,
        a_commit.new_mover_share,
        bob_validator.max_move_size,
        bob_state,
        bob_validator.program,
        NodePtr::NIL,
    );
    bob_state = val.new_state;
    let bob_their = call_their_turn_handler(
        &mut allocator,
        setup.bob_handler,
        AMOUNT,
        bob_pre_state,
        bob_state,
        a_commit.move_bytes_node,
        bob_validator.hash,
        a_commit.new_mover_share,
    );
    advance_validator_cursor(&mut allocator, &setup, &mut bob_validator, &val);

    // Step 1: Bob commitB
    let b_commit = call_my_turn_handler(
        &mut allocator,
        bob_their.my_turn_handler,
        NodePtr::NIL,
        AMOUNT,
        bob_state,
        AMOUNT / 2 - bet_unit,
        entropy_bob,
    );
    let val = run_validator(
        &mut allocator,
        bob_validator.hash,
        b_commit.move_bytes_node,
        b_commit.new_mover_share,
        bob_validator.max_move_size,
        bob_state,
        bob_validator.program,
        NodePtr::NIL,
    );
    bob_state = val.new_state;
    advance_validator_cursor(&mut allocator, &setup, &mut bob_validator, &val);
    let alice_pre_state = alice_state;
    let val = run_validator(
        &mut allocator,
        alice_validator.hash,
        b_commit.move_bytes_node,
        b_commit.new_mover_share,
        alice_validator.max_move_size,
        alice_state,
        alice_validator.program,
        NodePtr::NIL,
    );
    alice_state = val.new_state;
    let alice_their = call_their_turn_handler(
        &mut allocator,
        a_commit.their_turn_handler,
        AMOUNT,
        alice_pre_state,
        alice_state,
        b_commit.move_bytes_node,
        alice_validator.hash,
        b_commit.new_mover_share,
    );
    advance_validator_cursor(&mut allocator, &setup, &mut alice_validator, &val);
    assert_eq!(
        readable_tag(&mut allocator, alice_their.readable_move),
        "deal"
    );
    // Step 2: Alice opens (check, raise=0)
    let a_open = call_my_turn_handler(
        &mut allocator,
        alice_their.my_turn_handler,
        zero_raise,
        AMOUNT,
        alice_state,
        mover_share_betting,
        entropy_alice,
    );
    let val = run_validator(
        &mut allocator,
        alice_validator.hash,
        a_open.move_bytes_node,
        a_open.new_mover_share,
        alice_validator.max_move_size,
        alice_state,
        alice_validator.program,
        NodePtr::NIL,
    );
    alice_state = val.new_state;
    advance_validator_cursor(&mut allocator, &setup, &mut alice_validator, &val);
    let bob_pre_state = bob_state;
    let val = run_validator(
        &mut allocator,
        bob_validator.hash,
        a_open.move_bytes_node,
        a_open.new_mover_share,
        bob_validator.max_move_size,
        bob_state,
        bob_validator.program,
        NodePtr::NIL,
    );
    bob_state = val.new_state;
    let bob_their_open = call_their_turn_handler(
        &mut allocator,
        b_commit.their_turn_handler,
        AMOUNT,
        bob_pre_state,
        bob_state,
        a_open.move_bytes_node,
        bob_validator.hash,
        a_open.new_mover_share,
    );
    advance_validator_cursor(&mut allocator, &setup, &mut bob_validator, &val);
    assert_eq!(
        readable_tag(&mut allocator, bob_their_open.readable_move),
        "open"
    );
    // Step 3: Bob calls (nil = call in mid_round)
    let b_call = call_my_turn_handler(
        &mut allocator,
        bob_their_open.my_turn_handler,
        NodePtr::NIL,
        AMOUNT,
        bob_state,
        mover_share_betting,
        entropy_bob,
    );

    // Key assertion 1: message_parser present
    assert_ne!(
        b_call.message_parser,
        NodePtr::NIL,
        "mid_round call at N>1 should return a message_parser"
    );

    let val = run_validator(
        &mut allocator,
        bob_validator.hash,
        b_call.move_bytes_node,
        b_call.new_mover_share,
        bob_validator.max_move_size,
        bob_state,
        bob_validator.program,
        NodePtr::NIL,
    );
    bob_state = val.new_state;
    advance_validator_cursor(&mut allocator, &setup, &mut bob_validator, &val);
    let alice_pre_state = alice_state;
    let val = run_validator(
        &mut allocator,
        alice_validator.hash,
        b_call.move_bytes_node,
        b_call.new_mover_share,
        alice_validator.max_move_size,
        alice_state,
        alice_validator.program,
        NodePtr::NIL,
    );
    alice_state = val.new_state;
    let alice_their_call = call_their_turn_handler(
        &mut allocator,
        a_open.their_turn_handler,
        AMOUNT,
        alice_pre_state,
        alice_state,
        b_call.move_bytes_node,
        alice_validator.hash,
        b_call.new_mover_share,
    );
    advance_validator_cursor(&mut allocator, &setup, &mut alice_validator, &val);

    // Key assertion 2: 'call' readable has community cards
    assert_eq!(
        readable_tag(&mut allocator, alice_their_call.readable_move),
        "call"
    );
    let call_items =
        proper_list(allocator.allocator(), alice_their_call.readable_move, true).unwrap();
    assert!(
        call_items.len() > 3,
        "'call' readable should have cards (got {})",
        call_items.len()
    );

    // Key assertion 3: message sent on call at N>1
    let msg_bytes = allocator
        .allocator()
        .atom(alice_their_call.message)
        .to_vec();
    assert!(
        !msg_bytes.is_empty(),
        "mid_round_their should send message on call at N>1"
    );

    // Key assertion 4: message_parser decodes to 'cards'
    let parsed = call_message_parser(
        &mut allocator,
        b_call.message_parser,
        alice_their_call.message,
        bob_state,
        AMOUNT,
    );
    let parsed_items = proper_list(allocator.allocator(), parsed, true).unwrap();
    let tag_bytes = allocator.allocator().atom(parsed_items[0]).to_vec();
    assert_eq!(String::from_utf8(tag_bytes).unwrap(), "cards");
    assert!(parsed_items.len() > 1, "'cards' should have values");

    let short_message = allocator.allocator().new_atom(&[1, 2, 3]).unwrap();
    assert!(
        !message_parser_succeeds(
            &mut allocator,
            b_call.message_parser,
            short_message,
            bob_state,
            AMOUNT,
        ),
        "open advisory parser should reject non-32-byte messages"
    );

    let wrong_preimage = allocator.allocator().new_atom(&[0x55; 32]).unwrap();
    assert!(
        !message_parser_succeeds(
            &mut allocator,
            b_call.message_parser,
            wrong_preimage,
            bob_state,
            AMOUNT,
        ),
        "open advisory parser should reject preimages that do not hash to committed image"
    );

    // Step 4: Alice opens next street (N<4)
    let a_open2 = call_my_turn_handler(
        &mut allocator,
        alice_their_call.my_turn_handler,
        zero_raise,
        AMOUNT,
        alice_state,
        mover_share_betting,
        entropy_alice,
    );
    let val = run_validator(
        &mut allocator,
        alice_validator.hash,
        a_open2.move_bytes_node,
        a_open2.new_mover_share,
        alice_validator.max_move_size,
        alice_state,
        alice_validator.program,
        NodePtr::NIL,
    );
    let _alice_state2 = val.new_state;
    let bob_pre_state = bob_state;
    let val = run_validator(
        &mut allocator,
        bob_validator.hash,
        a_open2.move_bytes_node,
        a_open2.new_mover_share,
        bob_validator.max_move_size,
        bob_state,
        bob_validator.program,
        NodePtr::NIL,
    );
    let bob_state2 = val.new_state;
    let bob_their_open2 = call_their_turn_handler(
        &mut allocator,
        b_call.their_turn_handler,
        AMOUNT,
        bob_pre_state,
        bob_state2,
        a_open2.move_bytes_node,
        bob_validator.hash,
        a_open2.new_mover_share,
    );

    // Key assertion 5: 'open' at N<4 includes community cards
    assert_eq!(
        readable_tag(&mut allocator, bob_their_open2.readable_move),
        "open"
    );
    let open2_items =
        proper_list(allocator.allocator(), bob_their_open2.readable_move, true).unwrap();
    assert!(
        open2_items.len() > 2,
        "'open' at N<4 should have cards (got {})",
        open2_items.len()
    );
}

// Alice opens with a raise, Bob calls. Exercises the raise path which
// requires mover_share to remain unchanged on the initial open (the bet
// only commits once the opponent responds).
#[test]
fn test_spacepoker_raise_and_call() {
    let mut allocator = AllocEncoder::new();
    let setup = setup_game(&mut allocator);
    let (entropy_alice, entropy_bob) =
        find_bob_seed_for_outcome(&mut allocator, "alice_opens_seed", true);

    let bet_unit = BET_UNIT;
    let mover_share_betting = AMOUNT / 2 - bet_unit;
    let raise_1 = bet_unit.to_clvm(&mut allocator).unwrap();

    let mut moves = vec![
        // 0: Alice commitA
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_alice,
            expected_mover_share: Some(AMOUNT / 2),
            test_type: TestType::Normal,
        },
        // 1: Bob commitB
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(AMOUNT / 2 - bet_unit),
            test_type: TestType::Normal,
        },
        // 2: Alice opens with a raise of 1 unit
        HandlerMove {
            input_move: raise_1,
            entropy: entropy_alice,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        },
        // 3: Bob calls (nil = call in mid_round)
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(mover_share_betting - bet_unit),
            test_type: TestType::Normal,
        },
    ];
    // Remaining streets: open with check, call
    for _street in 1..4 {
        let zero_raise = 0i64.to_clvm(&mut allocator).unwrap();
        moves.push(HandlerMove {
            input_move: zero_raise,
            entropy: entropy_alice,
            expected_mover_share: Some(mover_share_betting - bet_unit),
            test_type: TestType::Normal,
        });
        moves.push(HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(mover_share_betting - bet_unit),
            test_type: TestType::Normal,
        });
    }
    // Final reveal
    moves.push(HandlerMove {
        input_move: NodePtr::NIL,
        entropy: entropy_alice,
        expected_mover_share: None,
        test_type: TestType::Normal,
    });

    run_handler_game(&mut allocator, &setup, &moves);
}

// Alice raises, Bob re-raises, Alice calls. Exercises the mid_round
// re-raise path and subsequent call. On re-raise the prior raise commits
// to the pot for both players (half_pot += last_raise).
#[test]
fn test_spacepoker_reraise_and_call() {
    let mut allocator = AllocEncoder::new();
    let setup = setup_game(&mut allocator);
    let (entropy_alice, entropy_bob) =
        find_bob_seed_for_outcome(&mut allocator, "alice_opens_seed", true);

    let bet_unit = BET_UNIT;
    let mover_share_betting = AMOUNT / 2 - bet_unit;
    let raise_1 = bet_unit.to_clvm(&mut allocator).unwrap();

    // After Alice opens with raise: mid_round state half_pot=10, last_raise=10
    // Bob re-raises: validator check = 100 - (10+10) = 80; new state half_pot=20, last_raise=10
    // Alice calls: validator check = 100 - (20+10) = 70; new half_pot = 30
    let mover_share_bob_reraise = AMOUNT / 2 - (bet_unit + bet_unit); // 80
    let mover_share_alice_calls = AMOUNT / 2 - (2 * bet_unit + bet_unit); // 70
    let mover_share_after_street1 = AMOUNT / 2 - 3 * bet_unit; // 70

    let mut moves = vec![
        // 0: Alice commitA
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_alice,
            expected_mover_share: Some(AMOUNT / 2),
            test_type: TestType::Normal,
        },
        // 1: Bob commitB
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        },
        // 2: Alice opens with raise of 1 unit (mover_share unchanged per poker rules)
        HandlerMove {
            input_move: raise_1,
            entropy: entropy_alice,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        },
        // 3: Bob re-raises 1 unit — prior raise commits to pot
        HandlerMove {
            input_move: raise_1,
            entropy: entropy_bob,
            expected_mover_share: Some(mover_share_bob_reraise),
            test_type: TestType::Normal,
        },
        // 4: Alice calls — prior raise commits to pot
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_alice,
            expected_mover_share: Some(mover_share_alice_calls),
            test_type: TestType::Normal,
        },
    ];
    // Remaining streets: check/check (half_pot is now 3*bet_unit = 30)
    for _street in 1..4 {
        let zero_raise = 0i64.to_clvm(&mut allocator).unwrap();
        moves.push(HandlerMove {
            input_move: zero_raise,
            entropy: entropy_alice,
            expected_mover_share: Some(mover_share_after_street1),
            test_type: TestType::Normal,
        });
        moves.push(HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(mover_share_after_street1),
            test_type: TestType::Normal,
        });
    }
    // Final reveal
    moves.push(HandlerMove {
        input_move: NodePtr::NIL,
        entropy: entropy_alice,
        expected_mover_share: None,
        test_type: TestType::Normal,
    });

    run_handler_game(&mut allocator, &setup, &moves);
}

// Alice raises, Bob calls on street 1. Then Alice raises again on street 2,
// Bob calls again. Exercises repeated raise+call across multiple streets.
#[test]
fn test_spacepoker_raise_call_multiple_streets() {
    let mut allocator = AllocEncoder::new();
    let setup = setup_game(&mut allocator);
    let (entropy_alice, entropy_bob) =
        find_bob_seed_for_outcome(&mut allocator, "alice_opens_seed", true);

    let bet_unit = BET_UNIT;
    let mover_share_betting = AMOUNT / 2 - bet_unit;
    let raise_1 = bet_unit.to_clvm(&mut allocator).unwrap();

    let mut moves = vec![
        // 0: Alice commitA
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_alice,
            expected_mover_share: Some(AMOUNT / 2),
            test_type: TestType::Normal,
        },
        // 1: Bob commitB
        HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(mover_share_betting),
            test_type: TestType::Normal,
        },
    ];
    // Each street: Alice raises 1, Bob calls
    let mut current_share = mover_share_betting;
    for _street in 0..4 {
        moves.push(HandlerMove {
            input_move: raise_1,
            entropy: entropy_alice,
            expected_mover_share: Some(current_share),
            test_type: TestType::Normal,
        });
        // After call, half_pot increases by bet_unit
        current_share -= bet_unit;
        moves.push(HandlerMove {
            input_move: NodePtr::NIL,
            entropy: entropy_bob,
            expected_mover_share: Some(current_share),
            test_type: TestType::Normal,
        });
    }
    // Final reveal
    moves.push(HandlerMove {
        input_move: NodePtr::NIL,
        entropy: entropy_alice,
        expected_mover_share: None,
        test_type: TestType::Normal,
    });

    run_handler_game(&mut allocator, &setup, &moves);
}

pub fn test_funs() -> Vec<(&'static str, &'static (dyn Fn() + Send + Sync))> {
    vec![
        ("test_spacepoker_setup_game", &test_spacepoker_setup_game),
        (
            "test_spacepoker_happy_path_all_calls",
            &test_spacepoker_happy_path_all_calls,
        ),
        (
            "test_spacepoker_factory_requires_canonical_parameters",
            &test_spacepoker_factory_requires_canonical_parameters,
        ),
        (
            "test_spacepoker_factory_caps_stacks_by_request_and_reserves",
            &test_spacepoker_factory_caps_stacks_by_request_and_reserves,
        ),
        (
            "test_spacepoker_happy_path_alice_opens",
            &test_spacepoker_happy_path_alice_opens,
        ),
        (
            "test_spacepoker_happy_path_alice_pongs",
            &test_spacepoker_happy_path_alice_pongs,
        ),
        (
            "test_spacepoker_bob_terminal_nil_evidence_precheck_slashes_short_final_move",
            &test_spacepoker_bob_terminal_nil_evidence_precheck_slashes_short_final_move,
        ),
        (
            "test_spacepoker_alice_terminal_nil_evidence_precheck_slashes_short_final_move",
            &test_spacepoker_alice_terminal_nil_evidence_precheck_slashes_short_final_move,
        ),
        (
            "test_spacepoker_raise_and_call",
            &test_spacepoker_raise_and_call,
        ),
        (
            "test_spacepoker_reraise_and_call",
            &test_spacepoker_reraise_and_call,
        ),
        (
            "test_spacepoker_raise_call_multiple_streets",
            &test_spacepoker_raise_call_multiple_streets,
        ),
        ("test_hand_eval_high_card", &test_hand_eval_high_card),
        ("test_hand_eval_pair", &test_hand_eval_pair),
        ("test_hand_eval_two_pair", &test_hand_eval_two_pair),
        ("test_hand_eval_set", &test_hand_eval_set),
        ("test_hand_eval_straight", &test_hand_eval_straight),
        ("test_hand_eval_full_house", &test_hand_eval_full_house),
        (
            "test_hand_eval_four_of_a_kind",
            &test_hand_eval_four_of_a_kind,
        ),
        (
            "test_hand_eval_five_of_a_kind",
            &test_hand_eval_five_of_a_kind,
        ),
        (
            "test_straight_beats_full_house",
            &test_straight_beats_full_house,
        ),
        (
            "test_boosted_set_does_not_beat_unboosted_full_house",
            &test_boosted_set_does_not_beat_unboosted_full_house,
        ),
        (
            "test_boost_wins_within_same_hand_type",
            &test_boost_wins_within_same_hand_type,
        ),
        (
            "test_spacepoker_deal_fixed_cards",
            &test_spacepoker_deal_fixed_cards,
        ),
        (
            "test_evil_path_wrong_mover_share",
            &test_evil_path_wrong_mover_share,
        ),
        (
            "test_end_validator_allows_extra_for_new_mover",
            &test_end_validator_allows_extra_for_new_mover,
        ),
        (
            "test_end_validator_slashes_underpayment_to_new_mover",
            &test_end_validator_slashes_underpayment_to_new_mover,
        ),
        (
            "test_spacepoker_open_readable_has_cards_and_message_parser",
            &test_spacepoker_open_readable_has_cards_and_message_parser,
        ),
    ]
}
